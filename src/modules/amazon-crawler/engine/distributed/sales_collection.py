"""A single operator-assigned Chrome session per machine. No CLI/API credentials in these frames."""

from datetime import datetime, timedelta, timezone
from math import isfinite
import re
from typing import Literal
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from .amazon_sales_models import EtsySalesRow, SalesAnalysis, SalesCollection, SalesMetric, SalesRanking
from .helium_report import merge_metric
from .sales_ranking import rank_rows
from .seo_cli_models import SeoCliGrant
from .xray_downloads import DOWNLOAD_PAUSES


class SalesScope(BaseModel):
    mode: Literal["filtered", "selection"] = "selection"
    since: str = Field(default="", max_length=10)
    until: str = Field(default="", max_length=10)
    status: str = Field(default="draft", max_length=30)
    search: str = Field(default="", max_length=250)


class SalesRequest(BaseModel):
    gids: list[str] = Field(min_length=1, max_length=5000)
    scope: SalesScope = Field(default_factory=SalesScope)
    reuse: str | None = Field(default=None, min_length=1, max_length=36)


class CollectionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["start", "pause", "resume", "retry"]
    agent: str = Field(default="", max_length=64)
    profile: str = Field(default="", max_length=40)
    mode: Literal["auto", "guided"] = "auto"
    cache: bool = True


def profiles(values):
    if not isinstance(values, list):
        return []
    return [{"id": v["id"], "name": str(v.get("name") or v["id"])[:60]} for v in values[:32]
            if isinstance(v, dict) and isinstance(v.get("id"), str)
            and re.fullmatch(r"Default|Profile [0-9]{1,6}", v["id"])]


def machines(service, db, etsy=False):
    key_profiles = "etsyChrome" if etsy else "chrome"
    key_ready = "etsyReady" if etsy else "chromeReady"
    grants = dict(db.execute(select(SeoCliGrant.agent, SeoCliGrant.public_key)).all())
    busy = set(db.scalars(select(SalesCollection.active_agent).where(SalesCollection.active_agent.is_not(None))))
    return [{"agent": key, "name": m["name"], "profiles": profiles(m.get(key_profiles)), "busy": key in busy,
             "ready": bool(m.get(key_ready, not etsy))}
            for key, m in list(service.online.items())
            if key in grants and grants[key] == m["key"] and profiles(m.get(key_profiles))]


def progress(job):
    if not job:
        return None
    state = job.state
    groups = state["groups"]
    index = state["index"]
    return {**{k: state[k] for k in ("agent", "profile", "name", "status", "mode", "reason", "cached", "errors")},
            "completed": index, "total": len(groups), "waitingCaptcha": state.get("waitingCaptcha", False),
            "current": groups[index][0] if index < len(groups) else None}


def _eligible(rows):
    return {asin: row.parent_asin or asin for row in rows
            if row.reason not in ("incomplete", "ambiguous", "unlinked") for asin in row.asins}


def _recent(db, run, ids, now):
    # Reuse only original measurements in the same US reporting window.
    if not ids:
        return {}
    records = db.execute(select(SalesMetric.asin, SalesMetric.values, SalesAnalysis.measured)
        .join(SalesAnalysis, SalesAnalysis.id == SalesMetric.analysis_id)
        .where(SalesAnalysis.store == run.store, SalesAnalysis.marketplace == "US",
               SalesAnalysis.id != run.id, SalesAnalysis.source == "xray",
               SalesAnalysis.as_of == now.date().isoformat(), SalesAnalysis.measured <= now.isoformat(),
               SalesAnalysis.measured >= (now - timedelta(hours=24)).isoformat(),
               SalesMetric.asin.in_(ids)).order_by(SalesAnalysis.measured.desc()))
    recent = {}
    for asin, values, at in records:
        if values.get("units") is not None:
            recent.setdefault(asin, (values, at))
    return recent


ETSY_WEIGHTS = {"daily": 40, "views24h": 25, "conversionRate": 20, "totalOrders": 10, "favorites": 5}


def etsy_rankable(metrics):
    return "orders24h" in metrics or not ETSY_WEIGHTS.keys().isdisjoint(metrics)


def _recent_etsy(db, run, ids, now):
    # A cached row keeps the original measurement timestamp across subsequent runs.
    recent = {}
    if ids:
        query = select(EtsySalesRow.listing_id, EtsySalesRow.metrics, EtsySalesRow.measured).join(SalesAnalysis).where(
            SalesAnalysis.store == run.store, SalesAnalysis.id != run.id, EtsySalesRow.listing_id.in_(ids),
            EtsySalesRow.measured.between((now - timedelta(hours=1)).isoformat(), now.isoformat())
        ).order_by(EtsySalesRow.measured.desc())
        for key, metrics, measured in db.execute(query):
            if etsy_rankable(metrics):
                recent.setdefault(key, (metrics, measured))
    return recent


def _pause(job, reason=""):
    job.active_agent = None
    job.state = {**job.state, "status": "paused", "reason": reason, "ticket": "", "waitingCaptcha": False}


def configure(service, db, run, rows, values, body):
    job = db.get(SalesCollection, run.id, with_for_update=True)
    if body.action == "pause":
        if not job or not job.active_agent:
            raise HTTPException(409, "Lô này đã dừng.")
        stop = {"type": "sales_stop", "id": run.id, "ticket": job.state["ticket"]}
        _pause(job)
        return job, stop
    if job and job.active_agent:
        raise HTTPException(409, "Lô này đã được giao cho máy xử lý.")
    etsy = run.marketplace == "ETSY"
    machine = next((m for m in machines(service, db, etsy) if m["agent"] == body.agent), None)
    if not machine or not any(p["id"] == body.profile for p in machine["profiles"]):
        raise HTTPException(409, "Kiểm tra quyền SEO của máy và profile Chrome đã chọn.")
    if machine["busy"] or not machine["ready"]:
        raise HTTPException(409, "Máy đang bận hoặc đã tạm dừng nhận việc.")
    now = datetime.now(timezone.utc)
    day = now.date().isoformat()
    if not etsy and run.imported and (run.source != "xray" or run.as_of != day):
        raise HTTPException(409, "Khác nguồn hoặc ngày chốt dữ liệu. Hãy tạo lô mới.")
    if body.action == "resume" and (not job or job.state["status"] != "paused"):
        raise HTTPException(409, "Không có phiên đang tạm dừng.")
    if etsy:
        eligible = {row.listing_id: row.listing_id for row in rows if row.listing_id}
        values = {r.listing_id: r.metrics for r in rows if etsy_rankable(r.metrics)}
        recent = {}
        if body.cache and body.action == "start":
            recent = _recent_etsy(db, run, eligible.keys() - values.keys(), now)
            for row in rows:
                if row.listing_id in recent:
                    row.metrics, row.measured = recent[row.listing_id]
                    values[row.listing_id] = row.metrics
        run.covered = sum(etsy_rankable(row.metrics) for row in rows)
    else:
        eligible = _eligible(rows)
        if len(eligible) > 20000:
            raise HTTPException(422, "Mỗi phiên Chrome hỗ trợ tối đa 20.000 ASIN. Hãy chia nhỏ lô.")
        recent = _recent(db, run, eligible.keys() - values.keys(), now) if body.cache and body.action != "resume" else {}
    if not etsy and recent:
        for asin, (metric, at) in recent.items():
            db.add(SalesMetric(analysis_id=run.id, asin=asin, values=metric))
            values[asin] = metric
        run.source, run.as_of, run.imported = "xray", day, now.isoformat()
        run.measured = min([run.measured or run.imported, *(at for _, at in recent.values())])
        run.covered = rank_rows(rows, values)
    previous = job.state if job and body.action == "resume" else {}
    if previous:
        groups, index = previous["groups"], previous["index"]
    else:
        families = {}
        for product_id, parent in sorted(eligible.items()):
            measured = values.get(product_id, {})
            if not (etsy_rankable(measured) if etsy else measured.get("units") is not None):
                families.setdefault(parent, []).append(product_id)
        groups, index = list(families.values()), 0
    ticket = str(uuid4())
    state = {"agent": body.agent, "name": machine["name"], "profile": body.profile,
             "mode": body.mode, "ticket": ticket, "status": "running" if groups else "done",
             "index": index, "groups": groups, "reason": "", "errors": previous.get("errors", {}),
             "cached": previous.get("cached", 0) + len(recent)}
    if not job:
        job = SalesCollection(analysis_id=run.id)
        db.add(job)
    job.active_agent = body.agent if groups else None
    job.state = state
    db.flush()
    if not groups:
        return job, None
    return job, {"type": "sales_assignment", **({"provider": "heyetsy", "sidebarMetrics": True} if etsy else {"splitMissing": True}),
                 "id": run.id, "ticket": ticket,
                 "profile": body.profile, "mode": body.mode, "groups": groups[index:], "index": index}


def disconnect(service, agent=None):
    with service.sessions.begin() as db:
        query = select(SalesCollection).where(SalesCollection.active_agent.is_not(None))
        if agent is not None:
            query = query.where(SalesCollection.active_agent == agent)
        for job in db.scalars(query.with_for_update()):
            _pause(job, "DISCONNECTED")


PAUSE_REASONS = {"HEYETSY_LIMIT", "HEYETSY_MISSING","CHROME_ACCESS", "AGENT_BUSY", "CHROME_PROFILE", "AUTH_REQUIRED", "USER_CHECK",
                 "XRAY_LIMIT", "DOWNLOAD_PERMISSION", "WINDOW_NOT_ACTIVE", "PIN_HELIUM", "XRAY_NOT_READY",
                 "CHECK_SAVE_DIALOG", "NO_NEW_EXPORT", "XRAY_ENTRY_MISSING", "POWERSHELL_7_REQUIRED",
                 "DISCONNECTED", "AGENT_PAUSED", "CHROME_CLOSED", "WORKER_ERROR", "DAY_CHANGED"} | DOWNLOAD_PAUSES
GROUP_REASONS = {"NO_DATA", "OTHER_ASIN", "NO_COLUMNS", "TIMEOUT", "NO_EXTENSION", "NO_CHILD_SALES", "CONFLICT"}


def _valid_metrics(metrics, group):
    if not isinstance(metrics, dict) or metrics.keys() - set(group):
        return False
    for entry in metrics.values():
        if not isinstance(entry, dict) or not entry:
            return False
        for key, val in entry.items():
            if key == "customers" and isinstance(val, str) and re.fullmatch(r"[\d,.]{1,16}[kKmM]?\+?", val):
                continue
            if (key not in ("units", "revenue", "summaryUnits", "summaryRevenue", "parentUnits", "rating", "trend")
                    or type(val) not in (int, float) or abs(val) > 1e13 or not isfinite(val)
                    or (val < 0 and key != "trend") or (key == "rating" and val > 5)):
                return False
    return True


def _receive_etsy(db, run, job, incoming, listing, reason):
    if not isinstance(incoming, dict) or incoming.keys() - {listing} or (reason and reason not in GROUP_REASONS):
        return False
    metrics = incoming.get(listing, {})
    if not isinstance(metrics, dict) or metrics.keys() - ETSY_WEIGHTS.keys() - {"orders24h", "totalViews", "revenueUsd", "createdOn"}:
        return False
    for key, value in metrics.items():
        if key == "createdOn":
            if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
                return False
            try:
                datetime.fromisoformat(value)
            except ValueError:
                return False
            continue
        if type(value) not in (int, float) or not 0 <= value <= (100 if key == "conversionRate" else 1e13):
            return False
        if key not in ("daily", "conversionRate", "revenueUsd") and type(value) != int:
            return False
    state = job.state
    errors = dict(state["errors"])
    now = datetime.now(timezone.utc).isoformat()
    for row in db.scalars(select(EtsySalesRow).where(
            EtsySalesRow.analysis_id == run.id, EtsySalesRow.listing_id == listing)):
        run.covered += int(etsy_rankable(metrics)) - int(etsy_rankable(row.metrics))
        row.metrics, row.measured = metrics, now
    if etsy_rankable(metrics):
        errors.pop(listing, None)
    else:
        errors[listing] = reason or "NO_DATA"
    run.measured = now
    index = state["index"] + 1
    done = index == len(state["groups"])
    job.state = {**state, "index": index, "errors": errors, "waitingCaptcha": False,
                 "status": "done" if done else "running"}
    if done:
        job.active_agent = None
    return True


def receive_results(service, agent, payload):
    run_id = payload.get("id")
    if not isinstance(run_id, str) or len(run_id) > 36:
        return False
    with service.sessions.begin() as db:
        run = db.get(SalesAnalysis, run_id, with_for_update=True)
        job = db.get(SalesCollection, run_id, with_for_update=True)
        if not run or not job or job.active_agent != agent or job.state["ticket"] != payload.get("ticket"):
            return False
        state = job.state
        index = state["index"]
        # A lost acknowledgement can leave the server exactly one group ahead.
        if payload.get("reason") == "ACK_TIMEOUT" and payload.get("index") in (index, index - 1):
            _pause(job, "DISCONNECTED")
            return True
        if index != payload.get("index"):
            return False
        grant = db.get(SeoCliGrant, agent)
        if not grant or grant.public_key != service.online.get(agent, {}).get("key"):
            _pause(job, "AUTH_REQUIRED")
            return False
        if payload.get("type") == "sales_captcha":
            if not isinstance(payload.get("waiting"), bool):
                return False
            job.state = {**state, "waitingCaptcha": payload["waiting"]}
            return True
        reason = payload.get("reason") or ""
        if not isinstance(reason, str):
            return False
        if reason in PAUSE_REASONS:
            _pause(job, reason)
            return True
        group = state["groups"][index]
        incoming = payload.get("metrics")
        if run.marketplace == "ETSY":
            return _receive_etsy(db, run, job, incoming, group[0], reason)
        if not _valid_metrics(incoming, group) or (reason and reason not in GROUP_REASONS):
            return False
        missing = payload.get("missingAsins", [])
        if (not isinstance(missing, list) or not all(isinstance(asin, str) for asin in missing)
                or len(set(missing)) != len(missing) or set(missing) - (set(group[1:]) - incoming.keys())
                or (missing and reason != "NO_CHILD_SALES")):
            return False
        now = datetime.now(timezone.utc)
        if run.imported and (run.as_of != now.date().isoformat() or run.source != "xray"):
            _pause(job, "DAY_CHANGED")
            return False
        saved = {m.asin: m for m in db.scalars(select(SalesMetric).where(SalesMetric.analysis_id == run.id))}
        for asin, entry in incoming.items():
            if asin in saved:
                try:
                    saved[asin].values = merge_metric(saved[asin].values, entry)
                except ValueError:
                    reason = "CONFLICT"
            else:
                saved[asin] = SalesMetric(analysis_id=run.id, asin=asin, values=entry)
                db.add(saved[asin])
        if incoming:
            run.source, run.as_of, run.imported = "xray", now.date().isoformat(), now.isoformat()
            run.measured = run.measured or run.imported
            rows = db.scalars(select(SalesRanking).where(SalesRanking.analysis_id == run.id)).all()
            run.covered = rank_rows(rows, {key: metric.values for key, metric in saved.items()})
        errors = dict(state["errors"])
        # Persist the same tail the Agent will append after ACK. Singletons cannot split again.
        groups = state["groups"] + [[asin] for asin in missing]
        for asin in set(group) - set(missing):
            if asin not in saved or saved[asin].values.get("units") is None:
                errors[asin] = reason or ("NO_CHILD_SALES" if asin in saved else "NO_DATA")
            else:
                errors.pop(asin, None)
        done = index + 1 == len(groups)
        job.state = {**state, "groups": groups, "index": index + 1, "errors": errors, "waitingCaptcha": False,
                     "status": "done" if done else "running"}
        if done:
            job.active_agent = None
        return True

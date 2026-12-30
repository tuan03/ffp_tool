"""Durable operator-approved Shopify publication. Only an explicit retry may repeat a write."""
import asyncio
import hashlib
import json
import logging
import re
import time
import uuid
from collections import Counter

from fastapi import Depends, HTTPException
from sqlalchemy import BigInteger, Integer, String, case, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Mapped, load_only, mapped_column

from .coordinator_models import Base, JSON_VALUE
from .draft_audit import Draft, event, gateway_call
from .seo_cli_gateway import GatewayError
from .seo_cli_models import SeoCliReservation


class PublicationBatch(Base):
    __tablename__ = "ffp_publication_batches"
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    store: Mapped[str] = mapped_column(String(100), index=True)
    created: Mapped[int] = mapped_column(Integer)
    queued_at: Mapped[int] = mapped_column(BigInteger)
    status: Mapped[str] = mapped_column(String(20), index=True)
    actor: Mapped[str] = mapped_column(String)
    digest: Mapped[str] = mapped_column(String(64))
    channels: Mapped[list] = mapped_column(JSON_VALUE)


class PublicationItem(Base):
    __tablename__ = "ffp_publication_items"
    batch: Mapped[str] = mapped_column(String(36), primary_key=True)
    position: Mapped[int] = mapped_column(Integer, primary_key=True)
    gid: Mapped[str] = mapped_column(String(100))
    title: Mapped[str] = mapped_column(String)
    version: Mapped[str] = mapped_column(String)
    customize: Mapped[bool]
    revision: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(20), index=True)
    mode: Mapped[str] = mapped_column(String(12), default="publish")
    lease: Mapped[str] = mapped_column(String(36), default="")
    started: Mapped[int] = mapped_column(Integer, default=0)
    duration: Mapped[int] = mapped_column(Integer, default=0)
    detail: Mapped[dict] = mapped_column(JSON_VALUE, default=dict)


def channel_plan(service, store):
    plan = gateway_call(service.gateway, {"store": store, "salesPlan": True}).get("channels")
    if not plan:
        raise HTTPException(409, "Không đọc được kênh bán khả dụng của store.")
    return plan


def _reserve(row, batch, item):
    row.intent = {"action": "queued_publish", "batch": batch.id}
    row.revision += 1
    item.revision = row.revision
    item.status = "queued"


def _release(row):
    row.intent = {}
    row.revision += 1


def _same_request(batch, store, digest):
    if batch.store != store or batch.digest != digest:
        raise HTTPException(409, "Mã yêu cầu đã dùng cho một danh sách khác.")
    return {"id": batch.id}


def enqueue(service, store, body, actor):
    items = body.get("items")
    key = str(body.get("requestId", ""))
    if not re.fullmatch("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", key):
        raise HTTPException(422, "Thiếu mã xác nhận đăng bán.")
    if not isinstance(items, list) or not 1 <= len(items) <= 5000:
        raise HTTPException(422, "Chọn từ 1 đến 5.000 sản phẩm.")
    ids = set()
    for entry in items:
        if (not isinstance(entry, dict) or not re.fullmatch("gid://shopify/Product/[0-9]+", str(entry.get("gid")))
                or entry["gid"] in ids or type(entry.get("revision")) is not int
                or type(entry.get("hasCustomize")) is not bool
                or not isinstance(entry.get("updatedAt"), str) or not entry["updatedAt"].strip()):
            raise HTTPException(422, "Danh sách trùng mã hoặc thiếu phiên bản đã xác minh.")
        ids.add(entry["gid"])
    digest = hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()
    with service.sessions() as db:
        existing = db.get(PublicationBatch, key)
        if existing:
            return _same_request(existing, store, digest)
    channels = channel_plan(service, store)
    if channels != body.get("channels"):
        raise HTTPException(409, "Các kênh bán đã thay đổi. Hãy xem lại trước khi xác nhận.")
    if all(c["shop"] for c in channels) and any(e["hasCustomize"] for e in items):
        raise HTTPException(409, "Không có kênh bán phù hợp với sản phẩm có Customize.")
    try:
        with service.sessions.begin() as db:
            batch = PublicationBatch(id=key, store=store, created=int(time.time()), queued_at=time.time_ns(),
                                     actor=actor, channels=channels,
                                     digest=digest, status="running")
            db.add(batch)
            db.flush()
            rows = _drafts(db, store, ids)
            reserved = _reserved(db, store, ids)
            accepted = 0
            for index, entry in enumerate(items):
                gid = entry["gid"]
                row = rows.get(gid)
                item = PublicationItem(batch=key, position=index, gid=gid, title=row.title if row else gid,
                                       version=entry["updatedAt"], customize=entry["hasCustomize"], revision=entry["revision"])
                db.add(item)
                if not row or row.intent or gid in reserved or row.status in ("uncertain", "excluded") or row.revision != item.revision:
                    item.status = "skipped"
                    item.detail = {"reason": "Đang bận, đã thay đổi hoặc không còn là Draft."}
                    continue
                _reserve(row, batch, item)
                accepted += 1
            if not accepted:
                raise HTTPException(409, "Không còn Draft phù hợp. Hãy tải lại hoặc kiểm tra lô đang đăng.")
    except IntegrityError:
        with service.sessions() as db:
            existing = db.get(PublicationBatch, key)
            if existing:
                return _same_request(existing, store, digest)
        raise
    return {"id": key}


def _drafts(db, store, ids):
    return {row.gid: row for row in db.scalars(select(Draft).options(load_only(
        Draft.store, Draft.gid, Draft.intent, Draft.revision, Draft.title, Draft.status)).where(
        Draft.store == store, Draft.gid.in_(ids)).order_by(Draft.gid).with_for_update())}


def _reserved(db, store, ids):
    return set(db.scalars(select(SeoCliReservation.job_id).where(
        SeoCliReservation.store == store, SeoCliReservation.job_id.in_(ids))))


def _batch(db, store, key):
    batch = db.get(PublicationBatch, key, with_for_update=True)
    if not batch or batch.store != store:
        raise HTTPException(404, "Không tìm thấy lô đăng bán.")
    return batch


def _finish_if_idle(db, batch):
    db.flush()
    if not db.scalar(select(func.count()).select_from(PublicationItem).where(
            PublicationItem.batch == batch.id, PublicationItem.status.in_(("queued", "running")))):
        batch.status = "stopped" if batch.status == "stopping" else "done"


def control(service, store, key, action, actor):
    targets = {"retry": "failed", "repair": "partial", "check": "uncertain"}
    with service.sessions.begin() as db:
        batch = _batch(db, store, key)
        if action == "pause" and batch.status == "running":
            batch.status = "paused"
        elif action == "resume" and batch.status == "paused":
            batch.status = "running"
        elif action == "stop" and batch.status in ("running", "paused"):
            batch.status = "stopping"
            items = list(db.scalars(select(PublicationItem).where(
                PublicationItem.batch == key, PublicationItem.status == "queued")))
            rows = _drafts(db, store, [item.gid for item in items])
            for item in items:
                row = rows.get(item.gid)
                if row and row.intent.get("batch") == key and item.mode != "check":
                    _release(row)
                    item.revision = row.revision
                item.status = {"check": "uncertain", "repair": "partial"}.get(item.mode, "cancelled")
            _finish_if_idle(db, batch)
        elif action in targets and batch.status in ("done", "stopped"):
            items = list(db.scalars(select(PublicationItem).where(
                PublicationItem.batch == key, PublicationItem.status == targets[action])))
            ids = [item.gid for item in items]
            rows, reserved = _drafts(db, store, ids), _reserved(db, store, ids)
            count = 0
            for item in items:
                row = rows.get(item.gid)
                if not row or row.revision != item.revision or item.gid in reserved:
                    continue
                if action == "check":
                    if row.intent.get("batch") != key:
                        continue
                    item.status = "queued"
                elif row.intent:
                    continue
                else:
                    _reserve(row, batch, item)
                item.mode = "publish" if action == "retry" else action
                event(db, row, "publication_" + action, batch=key, actor=actor)
                count += 1
            if not count:
                raise HTTPException(409, "Không còn sản phẩm phù hợp. Kiểm tra lại phiên bản và trạng thái.")
            batch.queued_at = time.time_ns()
            batch.status = "running"
        else:
            raise HTTPException(409, "Trạng thái lô đã thay đổi. Vui lòng tải lại.")
    return {"id": key}


def claim(service, store):
    now = int(time.time())
    with service.sessions.begin() as db:
        # Lock the oldest runnable batch, then allocate at most two slots for its store.
        batch = db.scalar(select(PublicationBatch).where(
            PublicationBatch.store == store, PublicationBatch.status.in_(("running", "paused", "stopping"))
        ).order_by(PublicationBatch.queued_at, PublicationBatch.id).limit(1).with_for_update())
        if not batch:
            return None
        query = select(PublicationItem).where(PublicationItem.batch == batch.id)
        active = list(db.scalars(query.where(PublicationItem.status == "running")))
        item = next((r for r in active if r.started < now - 240), None)
        if item:
            # A dead worker could have reached Shopify. Never repeat activation on lease expiry.
            item.mode = "check"
        elif batch.status != "running" or len(active) >= 2:
            return None
        else:
            item = db.scalar(query.where(PublicationItem.status == "queued").order_by(PublicationItem.position).limit(1))
        if not item:
            return None
        item.status, item.started, item.lease = "running", now, str(uuid.uuid4())
        row = db.get(Draft, (store, item.gid), with_for_update=True)
        if not row or row.intent.get("batch") != batch.id or row.revision != item.revision:
            item.status, item.detail = "skipped", {"reason": "Phiên bản đã thay đổi."}
            if row and row.intent.get("batch") == batch.id:
                _release(row)
            _finish_if_idle(db, batch)
            return None
        event(db, row, "publish_requested" if item.mode == "publish" else "channel_" + item.mode,
              requestId=item.lease, actor=batch.actor, batch=batch.id)
        return dict(store=store, id=item.gid, batch=batch.id, position=item.position, mode=item.mode, lease=item.lease,
                    channels=batch.channels, hasCustomize=item.customize, updatedAt=item.version)


def _execute(service, work):
    base = {"store": work["store"], "id": work["id"]}
    guard = {k: work[k] for k in ("channels", "hasCustomize", "updatedAt")}
    mode = work["mode"]
    changed = ("skipped", {"reason": "Shopify đã thay đổi. Hãy kiểm tra lại."})
    if mode == "publish":
        try:
            live = gateway_call(service.gateway, base)
        except GatewayError:
            return "failed", {"reason": "Chưa đọc được Draft. Có thể thử lại."}
        if live.get("status") != "DRAFT" or live.get("updatedAt") != work["updatedAt"] or not live.get("hash"):
            return changed
        request = {**base, "publish": {**guard, "hash": live["hash"], "requestId": work["lease"]}}
    else:
        request = {**base, **guard, "channelAction": mode}
    try:
        response = gateway_call(service.gateway, request)
    except GatewayError as error:
        if str(error) in ("DRAFT_CHANGED", "CHANNELS_CHANGED"):
            return changed
        return "uncertain", {"reason": "Chưa xác nhận được Shopify. Cần đối chiếu trước khi ghi lại."}
    if response.get("status") == "DRAFT" and mode == "check":
        return ("failed", {"reason": "Đã đối chiếu, sản phẩm vẫn là Draft."}) if response.get("updatedAt") == work["updatedAt"] else changed
    if response.get("status") != "ACTIVE":
        return changed
    published = response.get("publishedChannels", [])
    detail = {k: response.get(k, []) for k in ("publishedChannels", "failedChannels", "excludedChannels")}
    expected = Counter(c["name"] for c in work["channels"] if not (c["shop"] and work["hasCustomize"]))
    excluded = Counter(c["name"] for c in work["channels"] if c["shop"] and work["hasCustomize"])
    if (response.get("publicationStatus") == "completed" and expected and not detail["failedChannels"]
            and Counter(published) == expected and Counter(detail["excludedChannels"]) == excluded):
        return "completed", detail
    if not response.get("updatedAt"):
        return "uncertain", {"reason": "Chưa xác nhận đủ kênh."}
    return "partial", {**detail, "updatedAt": response["updatedAt"], "reason": "Đã Active, chưa đúng kênh bán."}


def step(service, store):
    work = claim(service, store)
    if not work:
        return False
    try:
        outcome, detail = _execute(service, work)
    except Exception:
        logging.exception("Unexpected publication response")
        outcome, detail = "uncertain", {"reason": "Chưa xác nhận được kết quả."}
    with service.sessions.begin() as db:
        batch = _batch(db, store, work["batch"])
        item = db.get(PublicationItem, (batch.id, work["position"]))
        if item.lease != work["lease"] or item.status != "running":
            return False
        row = db.get(Draft, (store, item.gid), with_for_update=True)
        item.duration = max(1, int(time.time()) - item.started)
        item.status, item.detail = outcome, detail
        if row and row.intent.get("batch") == batch.id:
            if outcome != "uncertain":
                _release(row)
            if outcome in ("completed", "partial"):
                row.status = "excluded"
                row.report = {**row.report, "summary": "Đã đăng đủ kênh." if outcome == "completed" else detail["reason"]}
                item.version = detail.get("updatedAt", item.version)
            item.revision = row.revision
            event(db, row, "published" if outcome == "completed" else "publication_" + outcome,
                  actor=batch.actor, batch=batch.id, requestId=item.lease, hasCustomize=item.customize,
                  publicationStatus=outcome, **detail)
        _finish_if_idle(db, batch)
    return True


def summary(service, store, offset=0):
    with service.sessions() as db:
        active = PublicationBatch.status.in_(("running", "paused", "stopping"))
        ordered = select(PublicationBatch).where(PublicationBatch.store == store).order_by(
            active.desc(), case((active, PublicationBatch.queued_at), else_=-PublicationBatch.queued_at),
            PublicationBatch.id)
        batches = list(db.scalars(ordered.offset(offset).limit(10)))
        head = db.scalar(ordered.where(active).limit(1)) if offset else (batches[0] if batches else None)
        stats = {b.id: {} for b in batches}
        durations = Counter()
        for bid, status, count, seconds in db.execute(select(
            PublicationItem.batch, PublicationItem.status, func.count(), func.sum(PublicationItem.duration)
        ).where(PublicationItem.batch.in_(stats.keys())).group_by(PublicationItem.batch, PublicationItem.status)):
            stats[bid][status] = count
            if status == "completed":
                durations[bid] = seconds
        return [dict(id=b.id, created=b.created, status=b.status, counts=stats[b.id],
                     waitingFor=head.id if head and b.id != head.id and b.status in ("paused", "running") else None,
                     seconds=durations[b.id]) for b in batches]


def install_publications(router, service, operator):
    path = "/{store}/publications"

    @router.get(path + "/channels")
    def channels(store: str):
        return channel_plan(service, store)

    @router.get(path)
    def batches(store: str, offset: int = 0):
        return summary(service, store, max(0, offset))

    @router.post(path)
    def start(store: str, body: dict, actor=Depends(operator)):
        return enqueue(service, store, body, actor)

    @router.post(path + "/{key}/{action}")
    def manage(store: str, key: str, action: str, actor=Depends(operator)):
        return control(service, store, key, action, actor)

    @router.get(path + "/{key}")
    def results(store: str, key: str, status: str = "", offset: int = 0):
        with service.sessions() as db:
            batch = db.get(PublicationBatch, key)
            if not batch or batch.store != store:
                raise HTTPException(404, "Không tìm thấy lô đăng bán.")
            query = select(PublicationItem).where(PublicationItem.batch == key)
            if status:
                query = query.where(PublicationItem.status == status)
            rows = db.scalars(query.order_by(PublicationItem.position).offset(max(0, offset)).limit(51))
            return [dict(gid=r.gid, title=r.title, status=r.status, position=r.position, detail=r.detail) for r in rows]


def _stores(service):
    with service.sessions() as db:
        return list(db.scalars(select(PublicationBatch.store).where(
            PublicationBatch.status.in_(("running", "paused", "stopping"))).distinct()))


async def run_publications(service, stop):
    tasks = {}

    async def worker(store):
        while not stop.is_set():
            try:
                if not await asyncio.to_thread(step, service, store):
                    return
            except Exception:
                logging.exception("Publication worker could not finish a step")
                return

    try:
        while not stop.is_set():
            try:
                for store in await asyncio.to_thread(_stores, service):
                    for slot in range(2):
                        key = (store, slot)
                        if key not in tasks or tasks[key].done():
                            tasks[key] = asyncio.create_task(worker(store))
            except Exception:
                logging.exception("Could not poll publication batches")
            try:
                await asyncio.wait_for(stop.wait(), timeout=2)
            except asyncio.TimeoutError:
                pass
    finally:
        await asyncio.gather(*tasks.values(), return_exceptions=True)

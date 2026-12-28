"""Etsy Draft snapshots. Share the browser lease, never Amazon identifiers or scores."""
import re
from datetime import datetime, timezone
from uuid import uuid4

from fastapi import Depends, HTTPException, Query
from sqlalchemy import select

from .amazon_sales_models import EtsySalesRow, SalesAnalysis, SalesCollection
from .draft_audit import Draft, legacy_etsy_id
from .sales_collection import CollectionRequest, SalesRequest, machines, progress


def etsy_candidates(db, store, gids):
    candidates = {}
    for start in range(0, len(gids), 500):
        query = select(Draft.gid, Draft.source, Draft.title, Draft.snapshot["variants"]).where(
            Draft.store == store, Draft.gid.in_(gids[start:start + 500]))
        for gid, source, title, variants in db.execute(query):
            if source.lower().startswith("amazon:"):
                continue
            match = re.fullmatch(r"etsy:([0-9]{6,20})", source.strip(), re.I)
            listing = match[1] if match else None
            if not listing:
                listing = legacy_etsy_id(variants)
                if not listing and not source.lower().startswith("etsy:"):
                    continue
            candidates[gid] = dict(gid=gid, title=title[:500], listing_id=listing)
    return candidates


def etsy_details(db, store, run_id, lock=False):
    query = select(SalesAnalysis).where(SalesAnalysis.store == store, SalesAnalysis.marketplace == "ETSY",
                                        SalesAnalysis.id == run_id)
    run = db.scalar(query.with_for_update(read=not lock))
    if not run:
        raise HTTPException(404, "Không tìm thấy lô Etsy của store này.")
    return run, db.scalars(select(EtsySalesRow).where(EtsySalesRow.analysis_id == run.id)).all()


def _summary(run):
    return dict(id=run.id, created=run.created, total=run.total, covered=run.covered, scope=run.scope,
                marketplace=run.marketplace)


def render_etsy(run, rows, job):
    def order(row):
        m = row.metrics
        return (-m.get("orders24h", -1), -m.get("daily", -1), -m.get("totalOrders", -1),
                row.listing_id or "", row.gid)

    ranked = [dict(gid=row.gid, title=row.title, listingId=row.listing_id, measured=row.measured,
                   rank=i if "orders24h" in row.metrics else None, **row.metrics)
              for i, row in enumerate(sorted(rows, key=order), 1)]
    return {**_summary(run), "rows": ranked, "collection": progress(job)}


def install_etsy_sales(router, service, operator, dispatch, draft_sources):
    path = "/{store}/drafts/etsy-sales"

    @router.get(path + "/chrome/machines")
    def chrome_machines(store: str, actor=Depends(operator)):
        with service.sessions() as db:
            return {"machines": machines(service, db, etsy=True)}

    @router.post(path)
    def create(store: str, body: SalesRequest, actor=Depends(operator)):
        gids = list(dict.fromkeys(body.gids))
        current = draft_sources(service, store, gids, "ETSY")
        with service.sessions.begin() as db:
            run = SalesAnalysis(id=str(uuid4()), store=store, created=datetime.now(timezone.utc).isoformat(),
                                marketplace="ETSY", source="heyetsy", total=len(current), scope=body.scope.model_dump())
            db.add(run)
            db.flush()
            rows = [EtsySalesRow(analysis_id=run.id, metrics={}, **row) for row in current]
            db.add_all(rows)
            return {**render_etsy(run, rows, None), "excluded": len(gids) - len(rows)}

    @router.post(path + "/{run_id}/collect")
    async def collect(store: str, run_id: str, body: CollectionRequest, actor=Depends(operator)):
        return await dispatch(store, run_id, body, True)

    @router.get(path)
    def history(store: str, offset: int = Query(default=0, ge=0), actor=Depends(operator)):
        with service.sessions() as db:
            runs = db.scalars(select(SalesAnalysis).where(
                SalesAnalysis.store == store, SalesAnalysis.marketplace == "ETSY")
                .order_by(SalesAnalysis.created.desc()).offset(offset).limit(51)).all()
            return {"runs": [_summary(run) for run in runs[:50]], "more": len(runs) > 50}

    @router.get(path + "/{run_id}/progress")
    def poll(store: str, run_id: str, actor=Depends(operator)):
        with service.sessions() as db:
            job = db.scalar(select(SalesCollection).join(SalesAnalysis).where(
                SalesAnalysis.store == store, SalesAnalysis.marketplace == "ETSY", SalesAnalysis.id == run_id))
            if not job:
                raise HTTPException(404, "Không tìm thấy phiên HeyEtsy.")
            return progress(job)

    @router.get(path + "/{run_id}")
    def details(store: str, run_id: str, actor=Depends(operator)):
        with service.sessions() as db:
            run, rows = etsy_details(db, store, run_id)
            return render_etsy(run, rows, db.get(SalesCollection, run.id))

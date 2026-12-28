"""Operator-only, read-only towards Shopify. SEO audit and publishing stay independent."""

import asyncio
from base64 import b64decode
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from io import BytesIO
from typing import Literal
from uuid import uuid4
from zipfile import ZIP_STORED, ZipFile

from fastapi import Depends, HTTPException, Query, Response
from openpyxl import Workbook
from openpyxl.cell import WriteOnlyCell
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from .amazon_sales_models import SalesAnalysis, SalesCollection, SalesMetric, SalesRanking
from .amazon_sales_sources import candidates_for, mark_sources
from .draft_audit import Draft, gateway_call
from .etsy_sales import etsy_candidates, etsy_details, install_etsy_sales, render_etsy
from .helium_report import MAX_ROWS, merge_metric, parse_report
from .sales_collection import CollectionRequest, SalesRequest, configure, disconnect, machines, progress
from .sales_ranking import present, rank_rows
from .seo_cli_gateway import GatewayError


class ReportFile(BaseModel):
    name: str = Field(max_length=255)
    content: str = Field(min_length=1, max_length=16 * 1024 * 1024)


class ReportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: Literal["black_box", "xray"]
    asOf: date
    marketplace: Literal["US"]
    days: Literal[30]
    allowGeneric: bool = False
    files: list[ReportFile] = Field(min_length=1, max_length=30)


def _now():
    return datetime.now(timezone.utc).isoformat()


def _reusable(run):
    if not run.measured or not run.as_of or not run.covered or run.marketplace != "US":
        return False
    now = datetime.fromisoformat(_now())
    elapsed = now - datetime.fromisoformat(run.measured)
    return timedelta() <= elapsed <= timedelta(hours=24) and abs((now.date() - date.fromisoformat(run.as_of)).days) <= 1


def _list_row(run):
    return dict(id=run.id, created=run.created, total=run.total, covered=run.covered, scope=run.scope,
                source=run.source, asOf=run.as_of, imported=run.imported, marketplace=run.marketplace,
                reusable=_reusable(run))


def _draft_sources(service, store, gids, marketplace="US"):
    with service.sessions() as db:
        candidates = etsy_candidates(db, store, gids) if marketplace == "ETSY" else candidates_for(db, Draft, store, gids)

    # Recheck the current Shopify cards in batches. Don't make network calls while holding DB locks.
    current = []
    ids = list(candidates)
    for offset in range(0, len(ids), 100):
        page = ids[offset:offset + 100]
        try:
            cards = gateway_call(service.gateway, {"store": store, "ids": page}).get("products", [])
        except GatewayError as exc:
            raise HTTPException(503, "Không đọc được Draft trên Shopify. Kiểm tra kết nối store và thử lại.") from exc
        if len(cards) != len(page) or {card.get("id") for card in cards} != set(page):
            raise HTTPException(409, "Không xác minh được toàn bộ sản phẩm trên Shopify. Hãy thử lại.")
        for card in cards:
            if card.get("status") == "DRAFT":
                snapshot = candidates[card["id"]]
                snapshot["title"] = (card.get("title") or snapshot["title"])[:500]
                current.append(snapshot)
    if not current:
        label = "Etsy" if marketplace == "ETSY" else "Amazon"
        raise HTTPException(422, f"Không có Draft {label} hợp lệ trong lựa chọn.")
    if marketplace == "US":
        mark_sources(current)
    return current


def _relink(db, run, rows, values):
    missing = [row.gid for row in rows if row.reason == "unlinked"]
    if not missing:
        return 0
    candidates = candidates_for(db, Draft, run.store, missing)
    linked = 0
    for row in rows:
        match = candidates.get(row.gid)
        if (not match or not match["asins"] or row.item != match["item"]
                or row.source != match["source"]):
            continue
        row.asins, row.parent_asin = match["asins"], match["parent_asin"]
        row.reason = "incomplete" if match["incomplete"] else "missing"
        linked += 1
    if linked:
        counts = Counter(asin for row in rows for asin in row.asins)
        for row in rows:
            if row.reason != "incomplete" and any(counts[asin] > 1 for asin in row.asins):
                row.reason = "ambiguous"
        run.covered = rank_rows(rows, values)
    return linked


def _details(run, rows, metrics):
    return {**_list_row(run), "rows": [present(row, metrics) for row in sorted(
        rows, key=lambda row: (row.rank or run.total + 1, row.gid)
    )]}


def _load(db, store, run_id, *, lock=False):
    query = select(SalesAnalysis).where(SalesAnalysis.store == store, SalesAnalysis.marketplace == "US", SalesAnalysis.id == run_id)
    run = db.scalar(query.with_for_update(read=not lock))
    if run is None:
        raise HTTPException(404, "Không tìm thấy lô phân tích của store này.")
    rows = db.scalars(select(SalesRanking).where(SalesRanking.analysis_id == run.id)).all()
    metrics = db.scalars(select(SalesMetric).where(SalesMetric.analysis_id == run.id)).all()
    return run, rows, {metric.asin: metric for metric in metrics}


def _read_files(body):
    if sum(len(file.content) for file in body.files) > 16 * 1024 * 1024:
        raise HTTPException(413, "Tổng dung lượng báo cáo tối đa 12 MB mỗi lần nhập.")
    incoming = {}
    for index, file in enumerate(body.files, 1):
        try:
            content = b64decode(file.content, validate=True)
            for asin, values in parse_report(content, file.name.rsplit(".", 1)[-1].lower(),
                                             allow_generic=body.allowGeneric).items():
                incoming[asin] = merge_metric(incoming.get(asin), values)
            if len(incoming) > MAX_ROWS:
                raise ValueError("Chỉ nhập tối đa 20.000 ASIN một lần.")
        except ValueError as exc:
            raise HTTPException(422, f"File {index}. {exc}") from exc
    return incoming


def install_amazon_sales(router, service, operator, notify=None):
    path = "/{store}/drafts/amazon-sales"

    @router.get(path + "/chrome/machines")
    def chrome_machines(store: str, actor=Depends(operator)):
        with service.sessions() as db:
            return {"machines": machines(service, db)}

    def prepare(store, run_id, body, etsy=False):
        with service.sessions.begin() as db:
            if etsy:
                run, rows = etsy_details(db, store, run_id, lock=True)
                job, message = configure(service, db, run, rows, {}, body)
                return render_etsy(run, rows, job), job.state["agent"], message
            run, rows, saved = _load(db, store, run_id, lock=True)
            values = {asin: metric.values for asin, metric in saved.items()}
            if body.action in ("start", "retry"):
                _relink(db, run, rows, values)
            job, message = configure(service, db, run, rows, values, body)
            snapshot = {**_details(run, rows, values), "collection": progress(job)}
            return snapshot, job.state["agent"], message

    @router.post(path + "/{run_id}/collect")
    async def collect(store: str, run_id: str, body: CollectionRequest, actor=Depends(operator)):
        return await dispatch(store, run_id, body, False)

    async def dispatch(store, run_id, body, etsy):
        try:
            result, agent, message = await asyncio.to_thread(prepare, store, run_id, body, etsy)
        except IntegrityError as exc:
            raise HTTPException(409, "Máy đã nhận lô khác. Hãy chọn lại máy.") from exc
        if message and (not notify or not await notify(agent, message)) and body.action != "pause":
            await asyncio.to_thread(disconnect, service, agent)
            raise HTTPException(409, "Máy vừa mất kết nối. Mở lại lô trong Lịch sử để tiếp tục.")
        return result

    install_etsy_sales(router, service, operator, dispatch, _draft_sources)

    @router.post(path)
    def create(store: str, body: SalesRequest, actor=Depends(operator)):
        gids = list(dict.fromkeys(body.gids))
        current = _draft_sources(service, store, gids)
        with service.sessions.begin() as db:
            run = SalesAnalysis(id=str(uuid4()), store=store, created=_now(), scope=body.scope.model_dump(),
                                total=len(current))
            db.add(run)
            db.flush()
            rows = [SalesRanking(analysis_id=run.id, **values) for values in current]
            db.add_all(rows)
            values = {}
            if body.reuse:
                prior, _, saved = _load(db, store, body.reuse)
                if not _reusable(prior):
                    raise HTTPException(409, "Báo cáo đã quá 24 giờ hoặc chưa có số bán riêng. Hãy nhập file mới.")
                values = {asin: saved[asin].values for row in rows for asin in row.asins if asin in saved}
                if not values:
                    raise HTTPException(422, "Báo cáo đã chọn không có ASIN nào trùng với lô này.")
                run.source, run.as_of = prior.source, prior.as_of
                run.measured, run.imported = prior.measured, prior.imported
                db.add_all([SalesMetric(analysis_id=run.id, asin=key, values=value) for key, value in values.items()])
                run.covered = rank_rows(rows, values)
            return {**_details(run, rows, values), "excluded": len(gids) - len(rows)}

    @router.get(path)
    def history(store: str, offset: int = Query(default=0, ge=0), actor=Depends(operator)):
        with service.sessions() as db:
            runs = db.execute(select(SalesAnalysis, SalesCollection.state["status"].as_string())
                              .outerjoin(SalesCollection, SalesAnalysis.id == SalesCollection.analysis_id)
                              .where(SalesAnalysis.store == store, SalesAnalysis.marketplace == "US")
                              .order_by(SalesAnalysis.created.desc()).offset(offset).limit(51)).all()
            return {"runs": [{**_list_row(run), "collectionStatus": status} for run, status in runs[:50]],
                    "more": len(runs) > 50}

    @router.get(path + "/{run_id}/progress")
    def poll_progress(store: str, run_id: str, actor=Depends(operator)):
        # Avoid reading and serializing thousands of rankings while Chrome is busy with the same group.
        with service.sessions() as db:
            state = SalesCollection.state
            row = db.execute(select(state["status"].as_string(), state["index"].as_integer(),
                                    state["waitingCaptcha"].as_boolean())
                .join(SalesAnalysis, SalesAnalysis.id == SalesCollection.analysis_id)
                .where(SalesAnalysis.store == store, SalesAnalysis.marketplace == "US", SalesAnalysis.id == run_id)).first()
            if row is None:
                raise HTTPException(404, "Không tìm thấy phiên Xray của store này.")
            return {"status": row[0], "completed": row[1], **({"waitingCaptcha": True} if row[2] else {})}

    @router.get(path + "/{run_id}")
    def details(store: str, run_id: str, actor=Depends(operator)):
        with service.sessions() as db:
            run, rows, saved = _load(db, store, run_id)
            return {**_details(run, rows, {asin: metric.values for asin, metric in saved.items()}),
                    "collection": progress(db.get(SalesCollection, run.id))}

    @router.post(path + "/{run_id}/relink")
    def relink(store: str, run_id: str, actor=Depends(operator)):
        with service.sessions.begin() as db:
            run, rows, saved = _load(db, store, run_id, lock=True)
            collection = db.get(SalesCollection, run.id)
            if collection and collection.active_agent:
                raise HTTPException(409, "Tạm dừng phân tích trước khi tìm lại ASIN.")
            values = {asin: metric.values for asin, metric in saved.items()}
            count = _relink(db, run, rows, values)
            return {**_details(run, rows, values), "linked": count}

    @router.get(path + "/{run_id}/export")
    def export(store: str, run_id: str, missing: bool = False, actor=Depends(operator)):
        with service.sessions() as db:
            run, rows, saved = _load(db, store, run_id)
            asins = sorted({asin for row in rows for asin in row.asins
                            if not missing or asin not in saved or saved[asin].values.get("units") is None})
        if not asins:
            raise HTTPException(422, "Không có ASIN để xuất.")

        def workbook(part):
            output = BytesIO()
            book = Workbook(write_only=True)
            sheet = book.create_sheet("Amazon US")
            sheet.append(["ASIN"])
            for asin in part:
                sheet.append([asin])
            book.save(output)
            return output.getvalue()

        if len(asins) <= 500:
            content = workbook(asins)
            extension = "xlsx"
            mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        else:
            archive = BytesIO()
            with ZipFile(archive, "w", compression=ZIP_STORED) as bundle:
                for offset in range(0, len(asins), 500):
                    bundle.writestr(f"amazon-us-{1 + offset // 500:03}.xlsx", workbook(asins[offset:offset + 500]))
            content = archive.getvalue()
            extension, mime = "zip", "application/zip"
        return Response(content, media_type=mime, headers={
            "Content-Disposition": f'attachment; filename="amazon-us-{run_id[:8]}.{extension}"',
            "Cache-Control": "no-store",
        })

    @router.get(path + "/{run_id}/ranking.xlsx")
    def ranking(store: str, run_id: str, percent: int = Query(default=25, ge=1, le=100), actor=Depends(operator)):
        with service.sessions() as db:
            run, rows, saved = _load(db, store, run_id)
            snapshot = _details(run, rows, {asin: metric.values for asin, metric in saved.items()})
        top = min(snapshot["covered"], (snapshot["total"] * percent + 99) // 100)
        book = Workbook(write_only=True)
        sheet = book.create_sheet("Top " + str(percent) + "%")
        sheet.append(["Hạng", "Nhóm", "Shopify ID", "Tên khi phân tích", "ASIN nguồn", "Số bán 30 ngày",
                      "Doanh thu USD", "Thay đổi %", "Tình trạng", "Store", "Nguồn", "Ngày chốt", "Thị trường"])
        for row in snapshot["rows"]:
            rank = row["rank"]
            group = "Thiếu dữ liệu" if rank is None else "Top" if rank <= top else "Ngoài Top"
            title = WriteOnlyCell(sheet, value=row["title"])
            title.data_type = "s"
            store_cell = WriteOnlyCell(sheet, value=store)
            store_cell.data_type = "s"
            sheet.append([rank, group, row["gid"], title, " ".join(e["asin"] for e in row["entries"]),
                          row["units"], row["revenue"], row["trend"], row["reason"], store_cell,
                          snapshot["source"], snapshot["asOf"], snapshot["marketplace"]])
        output = BytesIO()
        book.save(output)
        return Response(output.getvalue(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        headers={"Content-Disposition": f'attachment; filename="ranking-{run_id[:8]}.xlsx"',
                                 "Cache-Control": "no-store"})

    @router.post(path + "/{run_id}/reports")
    def add_reports(store: str, run_id: str, body: ReportRequest, actor=Depends(operator)):
        incoming = _read_files(body)
        day = body.asOf.isoformat()
        with service.sessions.begin() as db:
            run, rows, saved = _load(db, store, run_id, lock=True)
            job = db.get(SalesCollection, run.id)
            if job and job.active_agent:
                raise HTTPException(409, "Tạm dừng máy trước khi nhập báo cáo thủ công.")
            if run.imported and (run.source != body.source or run.as_of != day):
                raise HTTPException(409, "Khác ngày hoặc nguồn báo cáo. Hãy tạo lô phân tích mới.")
            allowed = {asin for row in rows for asin in row.asins}
            matched = allowed.intersection(incoming)
            if not matched:
                raise HTTPException(422, "Báo cáo không có ASIN con nào thuộc lô này.")
            if not any(incoming[key].get(field) is not None for key in matched for field in ("units", "parentUnits", "customers")):
                raise HTTPException(422, "Các ASIN khớp đều thiếu số bán. Hãy kiểm tra các cột trong báo cáo.")
            values = {asin: metric.values for asin, metric in saved.items()}
            changed = 0
            for asin in matched:
                try:
                    merged = merge_metric(values.get(asin), incoming[asin])
                except ValueError as exc:
                    raise HTTPException(409, f"ASIN {asin}. {exc}") from exc
                if merged == values.get(asin):
                    continue
                changed += 1
                values[asin] = merged
                if asin in saved:
                    saved[asin].values = merged
                else:
                    db.add(SalesMetric(analysis_id=run.id, asin=asin, values=merged))
            if changed:
                run.source, run.as_of, run.imported = body.source, day, _now()
                run.measured = run.measured or run.imported
                run.covered = rank_rows(rows, values)
            return {**_details(run, rows, values), "matched": len(matched), "changed": changed,
                    "ignored": len(incoming) - len(matched)}

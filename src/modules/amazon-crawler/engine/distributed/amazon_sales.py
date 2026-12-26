"""Operator-only, read-only towards Shopify. SEO audit and publishing stay independent."""

from base64 import b64decode
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from io import BytesIO
from typing import Literal
from uuid import uuid4
from zipfile import ZIP_STORED, ZipFile

from fastapi import Depends, HTTPException, Query, Response
from openpyxl import Workbook
from openpyxl.cell import WriteOnlyCell
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from .amazon_sales_models import SalesAnalysis, SalesMetric, SalesRanking
from .coordinator_models import CrawlProductItem
from .draft_audit import Draft, gateway_call
from .helium_report import ASIN, MAX_ROWS, merge_metric, parse_report
from .seo_cli_gateway import GatewayError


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


def _source_asins(split, representative, parent, source):
    # Never infer a design's sales from the first variant, preset SKUs, or the family ID.
    values = split.get("sourceAsins") if isinstance(split, dict) else None
    if not isinstance(values, list) or not values:
        if not source.lower().endswith(":none:none") or not representative or parent != representative:
            return []
        values = [representative]
    asins = list(dict.fromkeys(str(value).strip().upper() for value in values))
    return asins if all(ASIN.fullmatch(value) for value in asins) else []


def _draft_sources(service, store, gids):
    candidates = {}
    raw = CrawlProductItem.raw_payload
    with service.sessions() as db:
        for offset in range(0, len(gids), 400):
            legacy = {}
            rows = db.execute(
                select(Draft.gid, Draft.item, Draft.title, Draft.source, CrawlProductItem.source_key,
                       raw["splitContext"], raw["asin"].as_string(), raw["parentAsin"].as_string(),
                       raw["product"]["splitContext"], raw["product"]["asin"].as_string(),
                       raw["product"]["parentAsin"].as_string(), raw["variantMatrix"]["complete"].as_boolean(),
                       raw["product"]["variantMatrix"]["complete"].as_boolean(), CrawlProductItem.job_id)
                .outerjoin(CrawlProductItem, CrawlProductItem.id == Draft.item)
                .where(Draft.store == store, Draft.source.like("amazon:%"), Draft.gid.in_(gids[offset:offset + 400]))
            )
            for gid, item, title, source, original, split, asin, parent, inner, child, family, complete, nested, job_id in rows:
                aliases = _source_asins(split or inner, asin or child, parent or family, source) if original == source else []
                parent_id = str(parent or family or source.split(":")[1]).upper()
                candidates[gid] = dict(gid=gid, item=item, title=title, source=source, asins=aliases,
                                       job_id=job_id, parent_asin=parent_id if ASIN.fullmatch(parent_id) else None,
                                       incomplete=complete is False or nested is False)
                if original == source and not (split or inner):
                    legacy[item] = gid
            # Only read potentially large variant/media payloads for legacy products without split metadata.
            if legacy:
                for item, direct, nested in db.execute(
                    select(CrawlProductItem.id, raw["sourceVariants"], raw["product"]["sourceVariants"])
                    .where(CrawlProductItem.id.in_(legacy))
                ):
                    variants = direct or nested
                    if isinstance(variants, list) and variants:
                        children = [v.get("asin") if isinstance(v, dict) else None for v in variants]
                        candidates[legacy[item]]["asins"] = _source_asins({"sourceAsins": children}, None, None, "")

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
        raise HTTPException(422, "Không có Draft Amazon hợp lệ trong lựa chọn.")
    counts = Counter(asin for row in current for asin in row["asins"])
    for row in current:
        aliases = row["asins"]
        incomplete = row.pop("incomplete")
        row["reason"] = "unlinked" if not aliases else "incomplete" if incomplete else (
            "ambiguous" if any(counts[asin] > 1 for asin in aliases) else "missing"
        )
    return current


def _sum(values):
    return float(sum(Decimal(str(value)) for value in values)) if values and None not in values else None


def _present(row, metrics):
    entries = [{"asin": asin, **metrics.get(asin, {})} for asin in row.asins]
    available = [entry for entry in entries if entry.get("units") is not None]
    reason = row.reason
    if reason not in {"ambiguous", "unlinked", "incomplete"}:
        if len(available) == len(entries):
            reason = "complete"
        elif available:
            reason = "partial"
        elif any(entry.get("parentUnits") is not None for entry in entries):
            reason = "parent"
        elif any(entry.get("customers") is not None for entry in entries):
            reason = "customers"
        else:
            reason = "missing"
    complete = reason == "complete"
    return dict(gid=row.gid, title=row.title, source=row.source, rank=row.rank, reason=reason, entries=entries,
                jobId=row.job_id, parentAsin=row.parent_asin, itemId=row.item,
                units=_sum([e["units"] for e in available]) if complete else None,
                revenue=_sum([e.get("revenue") for e in available]) if complete else None,
                trend=available[0].get("trend") if complete and len(available) == 1 else None)


def _order(rows, metrics):
    groups = defaultdict(list)
    for row in rows:
        result = _present(row, metrics)
        row.reason = result["reason"]
        row.rank = None
        if result["units"] is not None:
            groups[result["units"]].append((row, result["revenue"]))
    rank = 0
    for units in sorted(groups, reverse=True):
        tied = groups[units]
        use_revenue = all(revenue is not None for _, revenue in tied)
        tied.sort(key=lambda pair: (-pair[1] if use_revenue else 0, pair[0].gid))
        for row, _ in tied:
            rank += 1
            row.rank = rank
    return rank


def _details(run, rows, metrics):
    return {**_list_row(run), "rows": [_present(row, metrics) for row in sorted(
        rows, key=lambda row: (row.rank or run.total + 1, row.gid)
    )]}


def _load(db, store, run_id, *, lock=False):
    query = select(SalesAnalysis).where(SalesAnalysis.store == store, SalesAnalysis.id == run_id)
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


def install_amazon_sales(router, service, operator):
    path = "/{store}/drafts/amazon-sales"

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
                run.covered = _order(rows, values)
            return {**_details(run, rows, values), "excluded": len(gids) - len(rows)}

    @router.get(path)
    def history(store: str, offset: int = Query(default=0, ge=0), actor=Depends(operator)):
        with service.sessions() as db:
            runs = db.scalars(select(SalesAnalysis).where(SalesAnalysis.store == store)
                              .order_by(SalesAnalysis.created.desc()).offset(offset).limit(51)).all()
            return {"runs": [_list_row(run) for run in runs[:50]], "more": len(runs) > 50}

    @router.get(path + "/{run_id}")
    def details(store: str, run_id: str, actor=Depends(operator)):
        with service.sessions() as db:
            run, rows, saved = _load(db, store, run_id)
            return _details(run, rows, {asin: metric.values for asin, metric in saved.items()})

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
                run.covered = _order(rows, values)
            return {**_details(run, rows, values), "matched": len(matched), "changed": changed,
                    "ignored": len(incoming) - len(matched)}

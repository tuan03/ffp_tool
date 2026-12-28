"""Read-only pilot diagnostics. Never feed an export directly into a sales run."""

import re
from collections import defaultdict
from contextlib import closing

from .helium_report import ASIN, FIELDS, GENERIC, MAX_COLUMNS, MAX_ROWS, MISSING, _heading, _number, _rows
from .sales_chrome import batch_ids, sales_estimate


def _columns(header):
    names = [_heading(value) for value in header]
    if not set(names).intersection(FIELDS["asin"]):
        return {}
    aliases = {
        **{key: FIELDS[key] for key in ("units", "parentUnits", "revenue", "customers", "currency", "days")},
        "market": (*FIELDS["market"], "country"),
        "asin": ("child asin",) if "child asin" in names else FIELDS["asin"],
        "parent": ("parent asin",),
        "sponsored": ("sponsored",),
        "order": ("display order",),
        "generic": GENERIC["units"],
        "strength": ("variation sales strength",),
    }
    columns = {}
    for field, labels in aliases.items():
        matches = [i for i, name in enumerate(names) if name in labels]
        if len(matches) > 1 and field not in ("generic", "customers", "strength"):
            raise ValueError("Nhiều cột cùng chỉ một số liệu. Hãy kiểm tra tiêu đề báo cáo.")
        if matches:
            columns[field] = matches[0]
    if not columns.keys() & {"units", "parentUnits", "customers", "strength", "generic"}:
        return {}
    return columns


def _evidence(values):
    if values.get("days") not in (None, "", "30"):
        return {"status": "WRONG_PERIOD"}
    if values.get("market", "").lower() not in {
        "", "us", "usa", "amazon us", "amazon.com", "www.amazon.com", "united states",
        "atvpdkikx0der", "us - amazon.com", "amazon-us",
    } or values.get("currency", "").upper() not in ("", "USD", "$", "US$"):
        return {"status": "WRONG_MARKET"}
    evidence = {}
    parent = values.get("parent", "").upper()
    if ASIN.fullmatch(parent):
        evidence["parent"] = parent
    parent_units = sales_estimate(values.get("parentUnits"))
    if parent_units is not None:
        evidence["parentUnits"] = parent_units
    if "units" not in values:
        return {**evidence, "status": "NO_CHILD_COLUMN"}
    if values["units"].lower() in MISSING:
        return {**evidence, "status": "MISSING"}
    units = sales_estimate(values["units"])
    if units is None:
        return {**evidence, "status": "INVALID"}
    try:
        revenue = _number(values.get("revenue"), currency=True)
    except ValueError:
        return {**evidence, "status": "INVALID"}
    if revenue is not None:
        evidence["revenue"] = revenue
    return {**evidence, "status": "EXPLICIT", "units": units}


def _inspect(rows, samples, summaries, expand):
    columns = {}
    groups = defaultdict(dict)
    excluded_ads = 0
    for number, row in enumerate(rows, 1):
        if number > MAX_ROWS + 15 or len(row) > MAX_COLUMNS:
            raise ValueError("Báo cáo quá lớn. Hãy chia nhỏ file.")
        if not columns:
            if number > 15:
                break
            columns = _columns(row)
            continue
        values = {key: str(row[i]).strip() if i < len(row) and row[i] is not None else ""
                  for key, i in columns.items()}
        if values.get("sponsored", "").lower() not in MISSING | {"no", "false", "0", "organic"}:
            excluded_ads += 1
            continue
        asin = values["asin"].upper()
        group = ""
        if expand:
            order = re.fullmatch(r"([1-9]\d*)(?:\.\d+)*\.?", values.get("order", ""))
            if not order or not ASIN.fullmatch(asin):
                continue
            group = order[1]
        elif asin not in samples:
            continue
        matches = groups[group]
        evidence = _evidence(values)
        if asin in matches and matches[asin] != evidence:
            evidence = {"status": "CONFLICT"}
        matches[asin] = evidence
    if not columns:
        raise ValueError("Không tìm thấy bảng ASIN và số liệu bán hàng trong 15 dòng đầu.")
    if expand:
        # Display Order is local to one export. It never establishes parentage across files.
        candidates = [group for group in groups.values() if samples[0] in group]
        if len(candidates) != 1:
            raise ValueError("Không xác định được một nhóm Display Order duy nhất cho ASIN đã chọn.")
        matches = candidates[0]
        samples = list(matches)
    else:
        matches = groups[""]

    repeated = defaultdict(list)
    for row in matches.values():
        if (expand or row.get("parent")) and row.get("units") and row["units"] == row.get("parentUnits"):
            repeated[row.get("parent"), row["units"]].append(row)
    for group in repeated.values():
        if len(group) > 1:
            for row in group:
                row["status"] = "REPEATED_PARENT"
                row["reportedUnits"] = row.pop("units")

    output = [{"asin": asin, **matches.get(asin, {"status": "ABSENT"}),
               "summaryUnits": summaries.get(asin)} for asin in samples]
    return {"columns": sorted(columns), "matched": len(matches), "excludedAds": excluded_ads,
            "withUnits": sum(row["status"] == "EXPLICIT" for row in output), "rows": output}


def audit_export(raw, kind, samples, summaries=None, *, expand=False):
    ids = batch_ids(samples)
    if expand and len(ids) != 1:
        raise ValueError("Hãy chọn một ASIN cho nhóm cần kiểm tra.")
    if not 0 < len(raw) <= 12 * 1024 * 1024:
        raise ValueError("Báo cáo phải có dữ liệu và tối đa 12 MB.")
    try:
        with closing(_rows(raw, kind)) as rows:
            return _inspect(rows, ids, summaries or {}, expand)
    except UnicodeError as exc:
        raise ValueError("Hãy lưu CSV dưới dạng UTF-8 hoặc xuất XLSX.") from exc
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError("Không thể đọc file báo cáo. Hãy xuất lại CSV hoặc XLSX.") from exc

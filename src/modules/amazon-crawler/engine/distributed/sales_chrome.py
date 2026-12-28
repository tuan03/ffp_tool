"""Validate visible Amazon US sales evidence for the Chrome pilot, offline."""

import re
from math import isfinite

from .helium_report import ASIN, FIELDS, _number, merge_metric, parse_report


def batch_ids(samples):
    if not isinstance(samples, list) or not 1 <= len(samples) <= 10:
        raise ValueError("Expected 1–10 ASINs")
    if any(not isinstance(code, str) or not ASIN.fullmatch(code) for code in samples):
        raise ValueError("Invalid ASIN")
    return list(dict.fromkeys(samples))


def parse_amount(value, *, integer=False):
    """The same US widget uses 1,234.56 or 1.234,56 depending on Chrome locale."""
    text = str(value).strip()
    if not integer:
        text = text.removeprefix("US$").removeprefix("$").strip()
    if not re.fullmatch(r"[0-9.,]{1,24}", text):
        return None
    if not integer and re.search(r"[,.]\d{1,2}$", text):
        parts = re.fullmatch(r"(\d+|\d{1,3}(?:,\d{3})+|\d{1,3}(?:\.\d{3})+)([,.])(\d{1,2})", text)
        if not parts or parts[2] in parts[1]:
            return None
        amount = float(re.sub(r"[,.]", "", parts[1]) + "." + parts[3])
    elif re.fullmatch(r"\d+|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d{0,2}(?:\.\d{3})+", text):
        amount = int(re.sub(r"[,.]", "", text))
    else:
        return None
    return amount if isfinite(amount) and amount <= 1e13 else None


def sales_estimate(raw):
    # US Xray can allocate a fraction of a sale to each child, even below one unit.
    try:
        return _number(raw)
    except ValueError:
        return None


def read_metrics(sample, ids):
    selected = sample.get("asin")
    if selected not in ids:
        return {}
    metrics, conflicts = {}, set()
    summary = str(sample.get("summary", ""))[:1600]
    # Product Summary repeats values on siblings even when its heading names a child.
    if re.match(r'^\s*Product Summary for\s+["\u201c]?' + re.escape(selected) + r'\b', summary):
        match = re.search(r"30-Day Revenue\s+([^\n]+?)\s+Unit Sales:?\s+(\S+)", summary)
        if match:
            values = {"summaryRevenue": parse_amount(match[1]), "summaryUnits": parse_amount(match[2], integer=True)}
            if any(v is not None for v in values.values()):
                metrics[selected] = {k: v for k, v in values.items() if v is not None}
    rows = sample.get("rows")
    for row in rows[:100] if isinstance(rows, list) else []:
        if not isinstance(row, dict) or row.get("asin") not in ids:
            continue
        asin = row["asin"]
        values = {}
        for key, raw in row.items():
            label = re.sub(r"[^a-z0-9]+", " ", key.lower()).strip()
            field = next((f for f in ("units", "revenue", "parentUnits") if label in FIELDS[f]), None)
            if not field:
                continue
            amount = parse_amount(raw) if field == "revenue" else sales_estimate(raw)
            if amount is None:
                continue
            if field in values and values[field] != amount:
                conflicts.add(asin)
            values[field] = amount
        if values:
            try:
                metrics[asin] = merge_metric(metrics.get(asin), values)
            except ValueError:
                conflicts.add(asin)
    return {key: value for key, value in metrics.items() if key not in conflicts}


def evaluate_sample(asin, sample):
    if sample.get("error") in ("TIMEOUT", "USER_CHECK", "NO_EXTENSION", "CHROME_CLOSED", "AUTH_REQUIRED"):
        return {"status": sample["error"], "metrics": {}}
    if sample.get("asin") != asin:
        return {"status": "OTHER_ASIN", "metrics": {}}
    metrics = read_metrics(sample, [asin]).get(asin, {})
    return {"status": "OK" if "units" in metrics else "NO_CHILD_SALES", "metrics": metrics}


def report_files(folder):
    return {p: (p.stat().st_mtime_ns, p.stat().st_size) for p in folder.iterdir()
            if not p.is_symlink() and p.is_file() and p.suffix.lower() in (".csv", ".xlsx")}


def read_exports(folder, seen, ids):
    result = {}
    for path, stamp in report_files(folder).items():
        if seen.get(path) == stamp or not 0 < stamp[1] <= 12 * 1024 * 1024:
            continue
        parsed = parse_report(path.read_bytes(), path.suffix[1:].lower())
        for key in ids:
            if key in parsed and parsed[key].get("units") is not None:
                result[key] = merge_metric(result.get(key), parsed[key])
    return result

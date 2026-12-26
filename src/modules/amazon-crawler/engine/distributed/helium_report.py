"""Read US Helium 10 exports. A generic Sales column needs operator confirmation."""

import csv
from io import BytesIO, StringIO
from math import isfinite
import re
from zipfile import ZipFile

from openpyxl import load_workbook

ASIN = re.compile("[A-Z0-9]{10}")
MAX_ROWS = 20000
MAX_COLUMNS = 250
MISSING = {"", "-", "--", "–", "—", "n/a", "na", "null", "not available"}
FIELDS = {
    "asin": ("child asin", "asin", "product asin", "asin id"),
    "units": ("asin sales", "child asin sales", "asin level sales", "asin sales units", "asin sales 30 days",
              "asin sales last 30 days", "asin monthly sales", "monthly asin sales", "asin units sold",
              "asin sales 30d", "asin sales 30 day", "asin sales units 30 days"),
    "parentUnits": ("parent level sales", "parent sales", "parent asin sales", "parent level sales 30 days",
                    "parent level sales units", "parent sales 30d"),
    "customers": ("recent purchases", "recent purchases 30 days", "recent purchases last 30 days"),
    "revenue": ("asin revenue", "asin level revenue", "child asin revenue", "asin revenue usd",
                "asin revenue 30 days", "asin monthly revenue"),
    "trend": ("asin sales change", "asin sales change 30 days", "asin sales trend 30 days"),
    "rating": ("asin rating", "rating", "ratings", "star rating", "review rating"),
    "market": ("marketplace", "amazon marketplace", "market", "country code"),
    "currency": ("currency", "currency code"),
    "days": ("period days", "window days", "days in period"),
}
GENERIC = {
    "units": ("sales", "monthly sales", "monthly sales units", "estimated sales", "estimated monthly sales",
              "sales 30 days", "sales last 30 days", "units sold", "30 day sales", "sales 30d", "sales monthly"),
    "revenue": ("revenue", "monthly revenue", "estimated revenue", "estimated monthly revenue", "revenue usd"),
    "trend": ("sales change", "sales change 30 days"),
}


def _heading(value):
    return re.sub(r"[^a-z0-9]+", " ", str(value).lower()).strip()


def _rows(raw, kind):
    if kind == "csv":
        encoding = "utf-16" if raw.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
        text = raw.decode(encoding)
        # A localized CSV can have more commas in titles and prices than separators.
        first = text.split("\n", 15)[:15]
        delimiter = next((sep for line in first for sep in ",;\t"
                          if sep in line and any(_heading(value) in FIELDS["asin"]
                                                for value in next(csv.reader([line], delimiter=sep)))), ",")
        yield from csv.reader(StringIO(text, newline=""), delimiter=delimiter, strict=True)
        return
    if kind != "xlsx":
        raise ValueError("Chỉ nhận báo cáo CSV hoặc XLSX.")
    with ZipFile(BytesIO(raw)) as archive:
        if len(archive.filelist) > 1000 or sum(f.file_size for f in archive.filelist) > 48 * 1024 * 1024:
            raise ValueError("Bảng tính quá lớn. Hãy chia nhỏ báo cáo.")
    book = load_workbook(BytesIO(raw), read_only=True, data_only=True, keep_links=False)
    try:
        sheet = book.worksheets[0]
        if (sheet.max_column or 0) > MAX_COLUMNS or (sheet.max_row or 0) > MAX_ROWS + 15:
            raise ValueError("Bảng tính quá lớn. Hãy chia nhỏ báo cáo.")
        for cells in sheet.iter_rows():
            # Excel stores a displayed +14% as 0.14. Preserve the percent sign
            # so a percentage column cannot accidentally become a unit count.
            yield tuple(f"{cell.value * 100:.10f}%" if isinstance(cell.value, (int, float))
                        and "%" in (cell.number_format or "") else cell.value for cell in cells)
    finally:
        book.close()


def _number(value, *, currency=False, trend=False):
    text = str(value if value is not None else "").strip().lower()
    if text in MISSING:
        return None
    if currency:
        text = text.removeprefix("us$").removeprefix("$").strip()
    if trend:
        text = text.removesuffix("%").strip()
    if not re.fullmatch(r"[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?", text):
        raise ValueError("Cột số liệu không đúng định dạng Mỹ.")
    amount = float(text.replace(",", ""))
    if not isfinite(amount) or abs(amount) > 1e13 or (amount < 0 and not trend):
        raise ValueError("Giá trị số liệu nằm ngoài phạm vi hợp lệ.")
    return amount


def merge_metric(previous, incoming):
    combined = dict(previous or {})
    for key, value in incoming.items():
        if value is not None and combined.get(key) is not None and combined[key] != value:
            raise ValueError("Có số liệu khác nhau cho cùng một ASIN. Hãy kiểm tra lại báo cáo hoặc tạo lô mới.")
        if key not in combined or value is not None:
            combined[key] = value
    return combined


def _read(rows, allow_generic):
    fields = {key: names + (GENERIC.get(key, ()) if allow_generic else ()) for key, names in FIELDS.items()}
    indices = {}
    metrics = {}
    for number, row in enumerate(rows, 1):
        if number > MAX_ROWS + 15 or len(row) > MAX_COLUMNS:
            raise ValueError("Báo cáo quá lớn. Hãy chia nhỏ file.")
        if not indices:
            if number > 15:
                break
            header = [_heading(cell) for cell in row]
            if not set(header).intersection(fields["asin"]):
                continue
            indices = {key: next((header.index(name) for name in names if name in header), -1)
                       for key, names in fields.items()}
            if all(indices[key] < 0 for key in ("units", "parentUnits", "customers")):
                raise ValueError("Thiếu ASIN Sales. Chỉ dùng Sales hoặc Monthly Sales khi đã xác nhận là số bán riêng từng ASIN.")
            if any(header.count(header[index]) > 1 for index in indices.values() if index >= 0):
                raise ValueError("Tiêu đề cột bị trùng. Hãy kiểm tra lại file.")
            continue

        def cell(name):
            index = indices[name]
            return row[index] if 0 <= index < len(row) else None

        asin = str(cell("asin") or "").strip().upper()
        if not asin or asin == "ASIN":
            continue
        if not ASIN.fullmatch(asin):
            raise ValueError(f"Dòng {number} có ASIN không hợp lệ.")
        market = str(cell("market") or "").strip().lower()
        if market not in {"", "us", "usa", "amazon us", "amazon.com", "www.amazon.com", "united states",
                          "atvpdkikx0der", "us - amazon.com", "amazon-us"}:
            raise ValueError(f"Dòng {number} thuộc thị trường khác Amazon US.")
        if str(cell("currency") or "USD").strip().upper() not in {"USD", "$", "US$"}:
            raise ValueError(f"Dòng {number} sử dụng đơn vị tiền tệ khác USD.")
        if cell("days") not in (None, "", 30, "30"):
            raise ValueError(f"Dòng {number} không thuộc kỳ 30 ngày.")
        try:
            entry = {key: _number(cell(key), currency=key == "revenue", trend=key == "trend")
                     for key in ("units", "parentUnits", "revenue", "trend")}
            rating = str(cell("rating") or "").strip()
            if re.fullmatch(r"[0-5](?:\.\d+)?", rating) and float(rating) <= 5:
                entry["rating"] = float(rating)
            customers = str(cell("customers") if cell("customers") is not None else "").strip()
            if re.fullmatch(r"[\d,.]{1,16}[kKmM]?\+?", customers):
                entry["customers"] = customers
            metrics[asin] = merge_metric(metrics.get(asin), entry)
        except ValueError as exc:
            raise ValueError(f"Dòng {number}, ASIN {asin}. {exc}") from exc
    if not metrics:
        raise ValueError("Không tìm thấy cột ASIN và dòng dữ liệu trong trang tính đầu tiên.")
    return metrics


def parse_report(raw, kind, *, allow_generic=False):
    rows = _rows(raw, kind)
    try:
        return _read(rows, allow_generic)
    except UnicodeError as exc:
        raise ValueError("Hãy lưu file CSV ở định dạng UTF-8 hoặc dùng XLSX.") from exc
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError("Không thể đọc báo cáo. Hãy xuất lại file CSV hoặc XLSX.") from exc
    finally:
        rows.close()

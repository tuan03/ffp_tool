"""One Xray export per group, with verified tab, extension, ASIN and new CSV."""
import ctypes as ct
from ctypes import wintypes as wt
import re
import time

from .chrome_uia import DriverError, one
from .xray_downloads import read_report, report_snapshot

HELIUM_ORIGIN = "chrome-extension://njmehopjdpcckochcggncklnlmikcbnb/"
MANUAL = r"^(Continue shopping|Verify you are human|Continue to shopping)$"


def amazon_target(url, asin):
    return bool(re.match(rf"^https://(?:www\.)?amazon\.com/(?:[^/?#]+/)?dp/{asin}(?:[/?#]|$)", url))


def _helium_button(chrome):
    return one([b for b in chrome.by_class("ToolbarActionView")
                if not b.CurrentIsOffscreen and re.match(r"^Helium 10(?: disabled)?(?:\r?\n|$)", b.CurrentName or "")],
               "PIN_HELIUM")


def helium_status(chrome):
    action = _helium_button(chrome)
    return "INACTIVE_TAB" if not action.CurrentIsEnabled or action.CurrentName.startswith("Helium 10 disabled") else "PINNED"


def _check_access(chrome, root):
    if chrome.visible(root, "Text", r"(daily|monthly|usage|search) limit (reached|exceeded)|no (more )?searches left|out of (Xray )?searches"):
        raise DriverError("XRAY_LIMIT")
    if chrome.visible(root, "Button", r"^(Sign in|Log in|Login)( to Helium 10)?$"):
        raise DriverError("AUTH_REQUIRED")


def _check_permission(chrome):
    if chrome.visible(chrome.window, "Window", "Tải xuống nhiều tệp|Download multiple files"):
        raise DriverError("DOWNLOAD_PERMISSION")


def _product(chrome, asin, captcha, *, loading=False):
    deadline = time.monotonic() + (20 if loading else 3)
    waiting = False
    while time.monotonic() < deadline:
        _check_permission(chrome)
        chrome.ensure_owned()
        doc = chrome.document()
        url = chrome.value(doc)
        if url.startswith("https://www.amazon.com/"):
            if url.startswith("https://www.amazon.com/ap/signin"):
                raise DriverError("AUTH_REQUIRED")
            if (re.match(r"https://www\.amazon\.com/(checkpoint\b|[^?]*captcha)", url, re.I)
                    or re.match(r"^(Robot Check|Amazon CAPTCHA|Amazon\.com Security Check)", doc.CurrentName or "", re.I)
                    or chrome.visible(doc, "Button", MANUAL)):
                if not waiting:
                    waiting = True
                    captcha(True)
                    deadline = time.monotonic() + 180
            elif amazon_target(url, asin):
                chrome.ensure_owned()
                if waiting:
                    captcha(False)
                return doc
            elif re.search(r"/dp/[A-Z0-9]{10}", url):
                raise DriverError("OTHER_ASIN")
        time.sleep(1 if waiting else 0.5)
    raise DriverError("USER_CHECK" if waiting else "TARGET_NOT_ACTIVE")


def _export_buttons(chrome, doc, asin):
    labels = chrome.visible(doc, "Text", "^Xray$")
    if not labels:
        return []
    header = chrome.parent(one(labels, "AMBIGUOUS_XRAY"))
    panel = chrome.parent(header)
    _check_access(chrome, panel)
    if not chrome.visible(header, "Text", f"^{asin}$"):
        raise DriverError("OTHER_ASIN")
    return chrome.visible(panel, "Button", "^Export$")


def _start_xray(chrome, product):
    chrome.activate(chrome.handle)
    time.sleep(0.5)
    product()
    action = _helium_button(chrome)
    if not action.CurrentIsEnabled or action.CurrentName.startswith("Helium 10 disabled"):
        raise DriverError("PIN_HELIUM")
    chrome.click(action)
    until = time.monotonic() + 8
    while time.monotonic() < until:
        time.sleep(0.35)
        product()
        for doc in chrome.controls(chrome.window, "Document"):
            if not chrome.value(doc).startswith(HELIUM_ORIGIN):
                continue
            _check_access(chrome, doc)
            entries = chrome.visible(doc, "Button", r"^Xray\s*[-–—:]\s*(Amazon )?Product Research\b")
            if entries:
                chrome.ensure_owned()
                chrome.invoke(one(entries, "AMBIGUOUS_XRAY"))
                return
    raise DriverError("XRAY_ENTRY_MISSING")


def _save_dialog(chrome, destination):
    get_owner = chrome.user.GetWindow
    get_owner.argtypes, get_owner.restype = [wt.HWND, wt.UINT], wt.HWND
    dialogs = [d for d in chrome.by_class("#32770")
               if re.fullmatch(r"Save As|Lưu (dưới dạng|thành)", d.CurrentName or "", re.I)
               and get_owner(d.CurrentNativeWindowHandle, 4) == chrome.handle]
    if not dialogs:
        return False
    dialog = one(dialogs, "CHECK_SAVE_DIALOG")
    edit = one([el for el in chrome.find(dialog, "AutomationId", "1001")
                if el.CurrentClassName == "Edit" and not el.CurrentIsOffscreen], "CHECK_SAVE_DIALOG")
    save = one([el for el in chrome.find(dialog, "AutomationId", "1")
                if el.CurrentClassName == "Button" and el.CurrentName in ("Save", "Lưu")
                and el.CurrentIsEnabled and not el.CurrentIsOffscreen], "CHECK_SAVE_DIALOG")
    value = chrome.value(edit) or edit.CurrentName or ""
    if not re.fullmatch(r"Helium_10_Xray_\d{4}-\d{2}-\d{2}( \(\d+\))?(\.csv)?", value, re.I) or destination.exists():
        raise DriverError("CHECK_SAVE_DIALOG")
    send = chrome.user.SendMessageTimeoutW
    send.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPCWSTR, wt.UINT, wt.UINT, ct.POINTER(ct.c_size_t)]
    send.restype = ct.c_ssize_t
    result = ct.c_size_t()
    if edit.GetCurrentPropertyValue(chrome.api.UIA_IsValuePatternAvailablePropertyId):
        chrome.pattern(edit, "Value").SetValue(str(destination))
    elif not send(edit.CurrentNativeWindowHandle, 0x000C, 0, str(destination), 2, 2000, ct.byref(result)) or not result.value:
        raise DriverError("CHECK_SAVE_DIALOG")
    if (chrome.value(edit) or edit.CurrentName) != str(destination) or destination.exists():
        raise DriverError("CHECK_SAVE_DIALOG")
    if not send(save.CurrentNativeWindowHandle, 0x00F5, 0, None, 2, 3000, ct.byref(result)):
        raise DriverError("CHECK_SAVE_DIALOG")
    return True


def _snapshot(destination, secondary):
    try:
        return report_snapshot((destination.parent, secondary) if secondary else (destination.parent,))
    except ValueError as exc:
        raise DriverError("CHECK_SAVE_DIALOG") from exc


def _download(chrome, destination, before, asin, *, secondary=None):
    start = time.monotonic()
    deadline = start + 25
    saved = False
    dialog_error = False
    pending = False
    fallback_after = start
    previous = {}
    verified = {}
    prior_downloads = {p.with_suffix("") for p in before if p.suffix.lower() == ".crdownload"}
    while (now := time.monotonic()) < deadline:
        time.sleep(0.5)
        if not dialog_error:
            try:
                _check_permission(chrome)
                if not saved and _save_dialog(chrome, destination):
                    saved = True
                    fallback_after = now + 2
            except DriverError as exc:
                if str(exc) != "CHECK_SAVE_DIALOG":
                    raise
                dialog_error = True
            except (OSError, getattr(ct, "COMError", OSError)):
                # The Save As window can disappear while UI Automation is reading it.
                dialog_error = True
        fresh = {p: stamp for p, stamp in _snapshot(destination, secondary).items()
                 if before.get(p) != stamp}
        partial = {p.with_suffix("") for p in fresh if p.suffix.lower() == ".crdownload"}
        current = {p: stamp for p, stamp in fresh.items()
                   if p.suffix.lower() == ".csv" and p not in prior_downloads and p not in partial}
        pending = bool(partial - prior_downloads)
        if pending or current:
            deadline = start + 60
        for report, stamp in current.items():
            if previous.get(report) != stamp:
                verified.pop(report, None)
                continue
            if report not in verified:
                try:
                    read_report(report, asin)
                    verified[report] = True
                except ValueError:
                    verified[report] = False
                except OSError:
                    # Chrome or antivirus may temporarily hold a completed download open.
                    continue
        # A successful click on Save does not guarantee that Chrome used our filename.
        matching = [path for path in current if verified.get(path)]
        if destination in matching:
            return destination.name
        if now >= fallback_after and destination not in partial and current.keys() <= verified.keys():
            if len(matching) > 1:
                raise DriverError("XRAY_AMBIGUOUS")
            if matching:
                report = matching[0]
                return report.name if report.parent == destination.parent else str(report)
        previous = current
    if pending:
        raise DriverError("XRAY_DOWNLOAD_PENDING")
    if previous:
        raise DriverError("XRAY_INVALID_REPORT")
    raise DriverError("XRAY_SAVE_INCOMPLETE" if saved or dialog_error else "NO_NEW_EXPORT")


def export_xray(chrome, asin, multiple, destination, captcha, *, secondary=None, step=None):
    def product():
        return _product(chrome, asin, captcha)

    _check_permission(chrome)
    chrome.open_tab(f"https://www.amazon.com/dp/{asin}?th=1&psc=1")
    _product(chrome, asin, captcha, loading=True)
    if step:
        step("PRODUCT")
    time.sleep(3)
    buttons = _export_buttons(chrome, product(), asin)
    if not buttons:
        _start_xray(chrome, product)
        until = time.monotonic() + 35
        while time.monotonic() < until:
            time.sleep(0.65)
            if _export_buttons(chrome, product(), asin):
                break
        else:
            raise DriverError("XRAY_NOT_READY")

    def matches(url):
        return amazon_target(url if url.startswith("https://") else "https://" + url, asin)

    until = time.monotonic() + (12 if multiple else 4)
    while time.monotonic() < until:
        time.sleep(0.5)
        if chrome.visible(product(), "Text", "^Variations$"):
            break
    else:
        if multiple:
            chrome.finish(matches)
            raise DriverError("NO_DATA")
    button = one(_export_buttons(chrome, product(), asin), "XRAY_NOT_READY")
    chrome.ensure_owned()
    chrome.invoke(button)
    until = time.monotonic() + 6
    while time.monotonic() < until:
        time.sleep(0.25)
        options = chrome.visible(product(), "Text", r"^\.{3}as a CSV file$")
        if options:
            chrome.ensure_owned()
            before = _snapshot(destination, secondary)
            option = chrome.parent(one(options, "XRAY_NOT_READY"))
            if step:
                step("CSV_REQUESTED")
            chrome.invoke(option)
            break
    else:
        raise DriverError("XRAY_NOT_READY")
    report = _download(chrome, destination, before, asin, secondary=secondary)
    chrome.finish(matches)
    return report

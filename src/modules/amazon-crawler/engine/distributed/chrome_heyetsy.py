"""Read the HeyEtsy statistics strip for the selected listing, never related cards."""
import re
import time

from .chrome_uia import DriverError

LISTING = re.compile(r"^https://(?:www\.)?etsy\.com/(?:[a-z-]{2,8}/)?listing/([0-9]{6,20})(?:[/?#]|$)")
CHALLENGE = re.compile(r"verify you are human|are you a human|confirm you are human|press and hold|"
                       r"access is temporarily restricted|captcha|xác minh bạn là người", re.I)


def read_strip(texts):
    if "HeyEtsy.com" not in texts:
        return None
    strip = texts[:texts.index("HeyEtsy.com")]
    stats = {}
    for name, key in (("Sold 24H", "sold"), ("Total Sold", "total"), ("Avg/day", "daily")):
        if name not in strip and key == "daily":
            continue
        if strip.count(name) != 1:
            return None
        index = strip.index(name) + 1
        if index >= len(strip) or "loading" in strip[index].lower():
            return None
        stats[key] = strip[index]
    return stats


def listing_stats(chrome, doc):
    strips = [chrome.parent(el) for el in chrome.find(doc, "Name", "Sold 24H")
              if chrome.parent(el).CurrentAutomationId == "content"]
    if len(strips) != 1:
        return None
    content = strips[0]
    stats = read_strip([el.CurrentName or "" for el in chrome.controls(content, "Text", children=True)])
    if not stats:
        return None
    dates = [el for el in chrome.find(content, "Name", "Created")
             if el.CurrentControlType == chrome.api.UIA_TextControlTypeId
             and chrome.parent(chrome.parent(chrome.parent(el))).CurrentAutomationId == "content"]
    if len(dates) == 1:
        sibling = chrome.walker.GetNextSiblingElement(chrome.parent(dates[0]))
        created = re.match(r"(\d{2}/\d{2}/\d{4})\b", sibling.CurrentName or "") if sibling else None
        if created:
            stats["created"] = created[1]
    return stats


def read_etsy(chrome, listing, captcha, step):
    if listing:
        chrome.open_tab(f"https://www.etsy.com/listing/{listing}")
    deadline = time.monotonic() + 100
    waiting = expanded = seen_listing = mounted = False
    try:
        while time.monotonic() < deadline:
            if listing:
                chrome.ensure_owned()
                time.sleep(0.8)
            doc = chrome.document()
            url = chrome.value(doc)
            if not re.match(r"^https://(?:www\.)?etsy\.com/", url):
                if not listing:
                    raise DriverError("OPEN_LISTING" if url else "DOCUMENT_UNAVAILABLE")
                continue
            labels = " ".join(el.CurrentName or "" for el in chrome.controls(doc, "Text", limit=35))
            if CHALLENGE.search(labels):
                if not listing:
                    raise DriverError("USER_CHECK")
                if not waiting:
                    waiting = True
                    captcha(True)
                    deadline = time.monotonic() + 180
                continue
            if re.search(r"(?:login|sign in|log in).{0,16}heyetsy|heyetsy.{0,16}(?:login|sign in|log in)", labels, re.I):
                raise DriverError("AUTH_REQUIRED")
            if re.search(r"daily limit reached|quota exceeded", labels, re.I):
                raise DriverError("HEYETSY_LIMIT")
            match = LISTING.match(url)
            if not match:
                if not listing:
                    raise DriverError("OPEN_LISTING")
                continue
            if listing and listing != match[1]:
                raise DriverError("NO_DATA")
            if waiting:
                waiting = False
                captcha(False)
                deadline = time.monotonic() + 100
            if not seen_listing:
                step("LISTING")
                seen_listing = True
            stats = listing_stats(chrome, doc)
            if stats and chrome.value(doc) == url:
                if listing:
                    chrome.ensure_owned()
                return {"id": match[1], **stats}
            if re.search(r"this (?:item|listing) is (?:currently )?(?:unavailable|no longer available)|listing has been removed", labels, re.I):
                raise DriverError("NO_DATA")
            mounted = bool(chrome.by_class("heyetsy-li2 li2-mount", doc))
            if not listing:
                raise DriverError("STATS_PENDING" if mounted else "HEYETSY_MISSING")
            if not expanded:
                buttons = [b for b in chrome.by_class("li2-btn is-primary", doc)
                           if b.CurrentName in ("Xem biểu đồ", "View chart", "Show chart")]
                if len(buttons) == 1:
                    chrome.ensure_owned()
                    chrome.pattern(buttons[0], "ExpandCollapse").Expand()
                    expanded = True
        if waiting:
            raise DriverError("USER_CHECK")
        raise DriverError("TIMEOUT" if mounted else "HEYETSY_MISSING")
    finally:
        if listing and not waiting:
            chrome.finish(lambda url: bool(re.match(
                rf"^(?:https://)?(?:www\.)?etsy\.com/(?:[a-z-]{{2,8}}/)?listing/{listing}(?:[/?#]|$)", url)))

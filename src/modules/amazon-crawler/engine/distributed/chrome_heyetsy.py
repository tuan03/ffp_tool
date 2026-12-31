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
    for name, key in (("Sold 24H", "sold"), ("Total Sold", "total"), ("Avg/day", "daily"),
                      ("Total Views", "views"), ("Views 24H", "views24h"),
                      ("Revenue", "revenue"), ("Favorites", "favorites")):
        if name not in strip and key not in ("sold", "total"):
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
    for label, key in (("Created", "created"), ("Conversion Rate", "conversion")):
        fields = [el for el in chrome.find(content, "Name", label)
                  if el.CurrentControlType == chrome.api.UIA_TextControlTypeId
                  and chrome.parent(chrome.parent(chrome.parent(el))).CurrentAutomationId == "content"]
        if len(fields) == 1:
            sibling = chrome.walker.GetNextSiblingElement(chrome.parent(fields[0]))
            if sibling:
                stats[key] = sibling.CurrentName or ""
    return stats


def _wait_for_listing_tab(chrome, deadline):
    # Never select a tab for the user. Recheck the original UIA identity before reading.
    until = min(deadline, time.monotonic() + 30)
    while True:
        try:
            chrome.ensure_owned()
            return
        except DriverError as error:
            if str(error) != "WINDOW_NOT_ACTIVE" or time.monotonic() >= until:
                raise
            time.sleep(0.5)


def read_etsy(chrome, listing, captcha, step):
    if listing:
        chrome.open_tab(f"https://www.etsy.com/listing/{listing}")
    deadline = time.monotonic() + 100
    waiting = seen_listing = mounted = False
    try:
        while time.monotonic() < deadline:
            if listing:
                time.sleep(0.8)
                _wait_for_listing_tab(chrome, deadline)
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
                    _wait_for_listing_tab(chrome, deadline)
                    if chrome.value(chrome.document()) != url:
                        continue
                return {"id": match[1], **stats}
            if re.search(r"this (?:item|listing) is (?:currently )?(?:unavailable|no longer available)|listing has been removed", labels, re.I):
                raise DriverError("NO_DATA")
            mounted = bool(chrome.by_class("heyetsy-li2 li2-mount", doc))
            if not listing:
                raise DriverError("STATS_PENDING" if mounted else "HEYETSY_MISSING")
        if waiting:
            raise DriverError("USER_CHECK")
        raise DriverError("TIMEOUT" if mounted else "HEYETSY_MISSING")
    finally:
        if listing and not waiting:
            chrome.finish(lambda url: bool(re.match(
                rf"^(?:https://)?(?:www\.)?etsy\.com/(?:[a-z-]{{2,8}}/)?listing/{listing}(?:[/?#]|$)", url)))

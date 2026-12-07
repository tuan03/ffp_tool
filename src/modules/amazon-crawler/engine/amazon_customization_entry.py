"""Identify Amazon Custom controls and form links belonging to a product offer."""

from __future__ import annotations

import asyncio
import html
import json
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING
from urllib.parse import parse_qs, urljoin, urlsplit

from bs4 import BeautifulSoup, Tag

if TYPE_CHECKING:
    from playwright.async_api import Locator, Page


BUY_BOX_IDS = ("desktop_buybox", "buybox", "buyBox", "buybox_feature_div", "mobile_buybox", "buyBoxAccordion", "apex_desktop")
BUY_BOX = ", ".join("#" + name for name in BUY_BOX_IDS)
ACTION_LABEL = re.compile(r"^(?:customi[sz]e|personali[sz]e)(?:\s+(?:now|(?:this|your) (?:item|product)))?$", re.I)
ACTION_IDS = {"customizenow", "customize-now-button", "customize-button", "customize-button-id", "gestalt-popover-button-announce"}
_RELATED = re.compile(r"(?:^sims(?:[-_]|$)|recommendation|similarities|productbundle|frequently[-_]?bought)", re.I)
_SCRIPT_LINK = re.compile(r'''["']customizationFormLink["']\s*:\s*["']([^"']+)''', re.I)


@dataclass(frozen=True)
class RenderedCustomizationEntry:
    product_html: str
    form_url: str | None
    asin_verified: bool = True


def customization_form_url(value: object, asin: str) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        url = urljoin("https://www.amazon.com", html.unescape(value).strip().replace(r"\/", "/"))
        parts = urlsplit(url)
        if parts.scheme != "https" or parts.netloc.lower() not in {"www.amazon.com", "amazon.com"}:
            return None
        supplied = parse_qs(parts.query, keep_blank_values=True).get("asin", [])
        if any(candidate.upper() != asin for candidate in supplied):
            return None
        if parts.path.rstrip("/") == "/customization/form" and supplied:
            return url
        if parts.path.rstrip("/").upper() == f"/CUSTOMIZE/{asin}":
            return url
    except ValueError:
        pass
    return None


def outside_offer(node: Tag) -> bool:
    return any(_RELATED.search(str(ancestor.get("id", ""))) for ancestor in node.parents)


async def open_customization_form(page: Page, button: Locator, asin: str, timeout_ms: int) -> str | None:
    """Observe only the form for this ASIN opened by the chosen offer's control."""
    from playwright.async_api import TimeoutError as PlaywrightTimeout

    form = asyncio.get_running_loop().create_future()

    def capture(request):
        matched = customization_form_url(request.url, asin)
        if matched and not form.done():
            form.set_result(matched)

    page.on("request", capture)
    try:
        await button.click(timeout=timeout_ms)
        return await asyncio.wait_for(form, timeout_ms / 1000)
    except (PlaywrightTimeout, asyncio.TimeoutError):
        return None
    finally:
        page.remove_listener("request", capture)
        if not form.done():
            form.cancel()


def is_actionable(node: Tag) -> bool:
    if node.name == "input" and str(node.get("type") or "").lower() not in {"button", "submit", "image"}:
        return False
    for ancestor in (node, *node.parents):
        if (ancestor.name == "template" or ancestor.has_attr("hidden") or ancestor.has_attr("disabled")
                or ancestor.get("aria-hidden") == "true" or ancestor.get("aria-disabled") == "true"
                or {"aok-hidden", "a-hidden"}.intersection(ancestor.get("class") or [])
                or re.search(r"(?:display:\s*none|visibility:\s*hidden)", str(ancestor.get("style", "")), re.I)
                or _RELATED.search(str(ancestor.get("id", "")))):
            return False
    return True


def has_standard_purchase(soup: BeautifulSoup) -> bool:
    return any(is_actionable(node) for node in soup.select("#add-to-cart-button, #buy-now-button"))


def offer_customization_entry(soup: BeautifulSoup, asin: str) -> tuple[dict, str | None, Tag | None]:
    state = {}
    form_url = None
    for script in soup.select('script[type="a-state"][data-a-state]'):
        if "gc:" not in str(script["data-a-state"]) or outside_offer(script):
            continue
        try:
            metadata = json.loads(html.unescape(str(script["data-a-state"])))
            key = metadata.get("key") if isinstance(metadata, dict) else None
            if not isinstance(key, str) or not key.startswith("gc:"):
                continue
        except (TypeError, ValueError):
            continue
        try:
            body = json.loads(script.string or "")
        except (TypeError, ValueError):
            body = None
        if isinstance(body, dict) and body.get("asin") and str(body["asin"]).upper() != asin:
            continue
        if key == "gc:productInfo" and isinstance(body, dict):
            link = body.get("customizationFormLink")
            if link:
                form = customization_form_url(link, asin)
                if not form:
                    continue
                form_url = form
        state[key] = body
    if form_url:
        return state, form_url, None

    # Some product pages embed the link outside a-state. Only accept this child's URL.
    for script in soup.find_all("script", string=_SCRIPT_LINK):
        if outside_offer(script):
            continue
        for match in _SCRIPT_LINK.finditer(str(script.string)):
            decoded = re.sub(r"\\u([0-9a-fA-F]{4})", lambda value: chr(int(value[1], 16)), match[1])
            form = customization_form_url(decoded, asin)
            if form:
                return state, form, None

    action = None
    for area in soup.select(BUY_BOX) or [soup]:
        for control in area.select('button, input, a[href], [role="button"]'):
            labels = (control.get("aria-label"), control.get("value"), control.get_text(" ", strip=True))
            named = any(ACTION_LABEL.fullmatch(" ".join(str(label or "").split())) for label in labels)
            href = str(control.get("href", ""))
            form = customization_form_url(href, asin) if href else None
            identified = any(str(control.get(attr, "")).lower() in ACTION_IDS for attr in ("id", "name"))
            if not (form or named or identified):
                continue
            if not is_actionable(control):
                continue
            if form:
                return state, form, control
            if action is None and (not href or href.startswith("#") or href.lower() in {"javascript:void(0)", "javascript:void(0);", "javascript:;"}):
                action = control
    return state, None, action

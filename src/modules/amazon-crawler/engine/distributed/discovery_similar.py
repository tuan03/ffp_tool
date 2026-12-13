"""Extract organic similar-item carousels from Amazon product detail pages (/dp/{ASIN})."""
from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import urlsplit

from bs4 import BeautifulSoup

ASIN_RE = re.compile(r"^[A-Z0-9]{10}$")
DP_ASIN_RE = re.compile(r"/(?:dp|gp/product)/([A-Z0-9]{10})(?:[/?#]|$)", re.I)
SPONSORED_LABEL_RE = re.compile(r"\bsponsored\b", re.I)
NOISE_TEXT_RE = re.compile(r"^(?:\$[\d,.]+(?:\s*-\s*\$[\d,.]+)?|\d+(?:\.\d+)?\s+out of\s+5\s+stars|[\d,]+)$", re.I)


def classify_carousel_heading(
    heading: str,
    *,
    element_id: str = "",
    is_sponsored: bool = False,
) -> str | None:
    """Classify an Amazon detail-page carousel heading into an organic similar source.

    Explicitly excludes Sponsored related widgets, Frequently Bought Together,
    and Browsing History widgets.
    """
    if is_sponsored:
        return None
    heading_low = re.sub(r"\s+", " ", heading or "").strip().lower()
    id_low = (element_id or "").strip().lower()
    if any(token in id_low for token in ("sp_detail", "sponsored", "sims-fbt", "fbt", "rhf", "history")):
        return None
    if any(
        blocked in heading_low
        for blocked in (
            "sponsored",
            "related to this item",
            "frequently bought together",
            "browsing history",
            "recently viewed",
            "inspired by your",
            "brands related",
            "similar brand",
            "from the brand",
            "videos",
        )
    ):
        return None
    if any(token in heading_low for token in ("also viewed", "viewed this item")):
        return "also_viewed"
    if any(token in heading_low for token in ("also bought", "bought this item")):
        return "also_bought"
    if "compare with similar" in heading_low or "hlcxcomparisontable" in id_low or "comparison_table" in id_low:
        return "compare"
    if any(
        token in heading_low
        for token in (
            "similar item",
            "similar product",
            "similar affordable option",
            "similar option",
            "4 stars and above",
            "also considered",
            "more items to explore",
        )
    ):
        return "similar"
    return None


def _is_sponsored_card(card: Any) -> bool:
    if card.select_one('[data-adfeedbackdetails], .sp_desktop_sponsored_label, .sponsored-info-icon'):
        return True
    for node in card.select("span, div, a"):
        text = node.get_text(" ", strip=True)
        if text and len(text) <= 32 and SPONSORED_LABEL_RE.search(text):
            return True
    links = [a.get("href", "") for a in card.select("a[href]")]
    if links and all("/sspa/click" in href.lower() for href in links if href):
        return True
    return False


def _extract_card_asin(card: Any) -> str | None:
    direct = str(card.get("data-asin") or "").strip().upper()
    if ASIN_RE.fullmatch(direct):
        return direct
    nested = card.select_one("[data-asin]")
    if nested is not None:
        candidate = str(nested.get("data-asin") or "").strip().upper()
        if ASIN_RE.fullmatch(candidate):
            return candidate
    meta_node = card.select_one("[data-p13n-asin-metadata]")
    if meta_node is not None:
        try:
            parsed = json.loads(str(meta_node.get("data-p13n-asin-metadata") or ""))
            if isinstance(parsed, dict):
                candidate = str(parsed.get("asin") or "").strip().upper()
                if ASIN_RE.fullmatch(candidate):
                    return candidate
        except ValueError:
            pass
    for link in card.select("a[href]"):
        href = str(link.get("href") or "")
        if "/sspa/click" in href.lower():
            continue
        match = DP_ASIN_RE.search(href)
        if match:
            candidate = match.group(1).upper()
            if ASIN_RE.fullmatch(candidate):
                return candidate
    return None


def _extract_card_title(card: Any, asin: str) -> str:
    candidates: list[str] = []
    for link in card.select("a[href]"):
        href = str(link.get("href") or "")
        if "/sspa/click" in href.lower():
            continue
        if not DP_ASIN_RE.search(href) or asin.lower() not in href.lower():
            continue
        for attr in ("title", "aria-label"):
            val = str(link.get(attr) or "").strip()
            if val and not NOISE_TEXT_RE.fullmatch(val):
                candidates.append(val)
        text = link.get_text(" ", strip=True)
        if text and not NOISE_TEXT_RE.fullmatch(text):
            candidates.append(text)
    for node in card.select(".p13n-sc-truncate, .p13n-sc-truncate-desktop-type2, [class*='p13n-sc-css-line-clamp'], h2, h3"):
        val = str(node.get("title") or "").strip() or node.get_text(" ", strip=True)
        if val and not NOISE_TEXT_RE.fullmatch(val):
            candidates.append(val)
    for img in card.select("img[alt]"):
        alt = str(img.get("alt") or "").strip()
        if alt and not NOISE_TEXT_RE.fullmatch(alt):
            candidates.append(alt)
    cleaned = [re.sub(r"\s+", " ", item).strip() for item in candidates if item.strip()]
    non_truncated = [item for item in cleaned if not item.endswith("...") and not item.endswith("…")]
    pool = non_truncated or cleaned
    best = max(pool, key=len, default="")
    return best[:600] if best else asin


def _extract_card_image(card: Any) -> str:
    for img in card.select("img"):
        src = str(img.get("src") or "").strip()
        if urlsplit(src).scheme == "https" and "transparent-pixel" not in src.lower() and "grey-pixel" not in src.lower():
            return src[:1500]
        dynamic = str(img.get("data-a-dynamic-image") or "").strip()
        if dynamic.startswith("{"):
            try:
                parsed = json.loads(dynamic)
                if isinstance(parsed, dict):
                    for key in parsed:
                        if isinstance(key, str) and urlsplit(key).scheme == "https":
                            return key[:1500]
            except ValueError:
                pass
    return ""


def parse_similar_cards(
    html_fragment: str,
    *,
    seed_asin: str,
    carousel: str,
) -> list[dict[str, str]]:
    """Parse organic similar-product cards from a single Amazon carousel or comparison table."""
    soup = BeautifulSoup(html_fragment or "", "html.parser")
    normalized_seed = (seed_asin or "").strip().upper()
    rows: dict[str, dict[str, str]] = {}

    cards = soup.select("li.a-carousel-card")
    if not cards and carousel == "compare":
        cards = soup.select("th.comparison_image_title_cell, td.comparison_baseitem_column, [data-asin]")
        if not cards:
            cards = soup.select("tr th, tr td")

    for card in cards:
        if _is_sponsored_card(card):
            continue
        asin = _extract_card_asin(card)
        if not asin or asin == normalized_seed or asin in rows:
            continue
        title = _extract_card_title(card, asin)
        image = _extract_card_image(card)
        rows[asin] = {
            "asin": asin,
            "title": title,
            "image": image,
            "carousel": carousel,
        }
    return list(rows.values())


def parse_product_detail_similar_html(
    html: str,
    *,
    seed_asin: str,
) -> tuple[str, list[dict[str, str]]]:
    """Extract seedTitle and all organic similar products present in a full /dp/ HTML document."""
    soup = BeautifulSoup(html or "", "html.parser")
    title_node = soup.select_one("#productTitle")
    seed_title = title_node.get_text(" ", strip=True)[:600] if title_node else ""
    merged: dict[str, dict[str, str]] = {}

    for container in soup.select(".a-carousel-container"):
        parent = container.find_parent(id=True)
        element_id = " ".join(
            part for part in (str(container.get("id") or ""), str(parent.get("id") or "") if parent else "") if part
        )
        heading_node = container.select_one("h2, h3, .a-carousel-heading")
        if heading_node is None and parent is not None:
            heading_node = parent.select_one("h2, h3, .a-carousel-heading")
        heading = heading_node.get_text(" ", strip=True) if heading_node else ""
        is_sponsored = bool(
            container.select_one(".sp_desktop_sponsored_label, [data-adfeedbackdetails]")
            or (parent is not None and parent.select_one(".sp_desktop_sponsored_label"))
        )
        kind = classify_carousel_heading(heading, element_id=element_id, is_sponsored=is_sponsored)
        if not kind:
            continue
        for item in parse_similar_cards(str(container), seed_asin=seed_asin, carousel=kind):
            merged.setdefault(item["asin"], item)

    for table in soup.select("#HLCXComparisonTable, #comparison_table"):
        for item in parse_similar_cards(str(table), seed_asin=seed_asin, carousel="compare"):
            merged.setdefault(item["asin"], item)

    return seed_title, list(merged.values())

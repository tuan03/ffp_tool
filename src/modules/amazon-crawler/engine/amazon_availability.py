"""Read availability only from the current product's buying area."""

import re

from bs4 import BeautifulSoup

from .amazon_customization_entry import BUY_BOX, is_actionable, outside_offer
from .retry_policy import FetchFailure, html_is_captcha


def has_buying_options(soup: BeautifulSoup) -> bool:
    button = soup.select_one("#buybox-see-all-buying-choices")
    if button and is_actionable(button):
        return True
    return any(is_actionable(action) and action.get_text(" ", strip=True).casefold() == "see all buying options"
               for area in soup.select(BUY_BOX) for action in area.select('a, button, [role="button"]'))


def delivery_zip(soup: BeautifulSoup) -> str | None:
    for node in soup.select("#glow-ingress-line2, #contextualIngressPtLabel"):
        match = re.search(r"\b(\d{5})(?:-\d{4})?\b", node.get_text(" ", strip=True))
        if match:
            return match[1]
    return None


def selling_price_text(soup: BeautifulSoup) -> str | None:
    for selector in (
        "#apex-pricetopay-accessibility-label", ".priceToPay .a-offscreen",
        "#corePriceDisplay_desktop_feature_div .aok-offscreen", "#corePrice_feature_div .a-offscreen",
        "#corePriceDisplay_desktop_feature_div .a-offscreen", "#corePrice_feature_div .aok-offscreen",
        ".apexPriceToPay .a-offscreen", ".reinventPricePriceToPayMargin .a-offscreen", "#priceblock_dealprice",
        "#priceblock_ourprice", "#price_inside_buybox", "#newBuyBoxPrice", "#tp_price_block_total_price_ww .a-offscreen",
    ):
        for node in soup.select(selector):
            if outside_offer(node) or any(re.search(r"twister|^variation_|^aod-", str(parent.get("id", "")), re.I)
                                          or "a-text-price" in (parent.get("class") or []) for parent in node.parents):
                continue
            text = node.get_text(" ", strip=True)
            if re.search(r"\$\s*\d", text) and not re.search(r"\b(?:from|list price|was price)\b", text, re.I):
                return text
    return None


def product_is_unavailable(soup: BeautifulSoup, html: str) -> bool:
    if not soup.select_one("#productTitle") or html_is_captcha(html):
        return False
    # Recommendation cards and review text must never determine availability.
    nodes = soup.select("#availability, #outOfStock, #availability_feature_div, #outOfStock_feature_div")
    messages = [node.get_text(" ", strip=True).casefold().replace("’", "'") for node in nodes
                if not node.find_parent(attrs={"aria-hidden": "true"}) and node.get("aria-hidden") != "true"]
    if not any(re.search(r"\bcurrently unavailable\s*(?:[.!]|$)", message) for message in messages):
        return False
    if any(re.search(r"your (?:location|address)|delivery location|cannot be shipped", message) for message in messages):
        return False
    if has_buying_options(soup):
        return False
    # Conflicting live purchase controls/prices mean the page needs normal verification.
    for node in soup.select("#add-to-cart-button, #buy-now-button, #customizeNow, #customize-now-button"):
        if not node.has_attr("disabled") and node.get("aria-disabled") != "true":
            return False
    for node in soup.select("#corePrice_feature_div, #corePriceDisplay_desktop_feature_div, #apex_desktop, #apex-pricetopay-accessibility-label, #priceblock_ourprice, #priceblock_dealprice, #price_inside_buybox, #newBuyBoxPrice"):
        if re.search(r"\$\s*\d", node.get_text(" ", strip=True)):
            return False
    return True


def unavailable_product_error(asin: str) -> FetchFailure:
    return FetchFailure(
        f"Bỏ qua {asin}: Amazon hiện không bán sản phẩm này (Currently unavailable).",
        status="product_unavailable", reason="product_unavailable", retryable=False,
        # A cached stock observation expires; it is not a permanent ASIN blacklist.
        delay=86400,
    )

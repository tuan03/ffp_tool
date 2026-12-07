"""Read a purchasable new offer from the selected variant's Amazon seller drawer."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import TYPE_CHECKING

from bs4 import BeautifulSoup

from .amazon_availability import delivery_zip, has_buying_options, selling_price_text
from .amazon_customization_entry import ACTION_LABEL, BUY_BOX, customization_form_url, offer_customization_entry, open_customization_form
from .retry_policy import FetchFailure

if TYPE_CHECKING:
    from playwright.async_api import Locator, Page


class OfferUnconfirmed(RuntimeError):
    """The selected ASIN, delivery location or offer could not be verified."""


@dataclass(frozen=True)
class SellerOffer:
    price: str
    shipping: str | None
    form_url: str | None


DRAWER = "#aod-container:visible"
CARDS = "#aod-offer:visible, #aod-pinned-offer:visible"
EMPTY = re.compile(r"\b(?:no (?:buying options|offers)(?: available)? (?:for this (?:item|product)|at this time)|"
                   r"(?:currently |there are )no offers available)\b|^no offers available[.!]?$", re.I)
AMOUNT = re.compile(r"(?:US\s*)?\$\s*\d[\d,]*(?:\.\d{2})?")


def no_eligible_offer(asin: str, zip_code: str) -> FetchFailure:
    return FetchFailure(f"Amazon không có lựa chọn mua phù hợp cho {asin} tại ZIP {zip_code}.",
                        status="product_unavailable", reason="product_unavailable", retryable=False, delay=86400)


async def _item_price(card: Locator) -> str | None:
    area = card.locator('#aod-offer-price, [id^="aod-price-"]').first
    for raw in await area.locator('.apex-pricetopay-accessibility-label, .a-price:not(.a-text-price) .a-offscreen').all_text_contents():
        if AMOUNT.fullmatch(raw.strip()):
            return raw.strip()
    # Some offers render only the split dollars and cents. Match both in the same price element.
    for span in await area.locator(".a-price:not(.a-text-price)").all():
        symbols = await span.locator(".a-price-symbol").all_text_contents()
        whole = await span.locator(".a-price-whole").all_text_contents()
        fraction = await span.locator(".a-price-fraction").all_text_contents()
        if symbols == ["$"] and len(whole) == len(fraction) == 1 and re.fullmatch(r"\d{2}", fraction[0].strip()):
            amount = "$" + whole[0].strip().rstrip(".") + "." + fraction[0].strip()
            if AMOUNT.fullmatch(amount):
                return amount
    return None


async def read_buying_options(page: Page, asin: str, zip_code: str, *, timeout_ms: int = 6000) -> SellerOffer | None:
    from playwright.async_api import TimeoutError as PlaywrightTimeout

    soup = BeautifulSoup(await page.content(), "html.parser")
    if not has_buying_options(soup) or selling_price_text(soup):
        return None  # The regular product-page parser handles a direct offer.
    selected = soup.select_one("input#ASIN")
    if not selected or str(selected.get("value", "")).upper() != asin:
        raise OfferUnconfirmed("Trang người bán không khớp ASIN.")
    if delivery_zip(soup) != zip_code:
        raise OfferUnconfirmed("Chưa xác minh được ZIP giao hàng trên trang người bán.")

    trigger = page.locator("#buybox-see-all-buying-choices:visible").first
    if not await trigger.count():
        trigger = page.locator(BUY_BOX).get_by_text("See All Buying Options", exact=True).first
    drawer = page.locator(DRAWER).first
    try:
        await trigger.click(timeout=timeout_ms)
        await drawer.locator('#aod-offer-heading:visible:not(:empty)').first.or_(
            drawer.get_by_text(EMPTY).first).first.wait_for(timeout=timeout_ms)
    except PlaywrightTimeout as error:
        raise OfferUnconfirmed("Danh sách người bán chưa tải đủ.") from error

    title = soup.select_one("#productTitle")
    state, form, action = offer_customization_entry(soup, asin)
    needs_custom = bool(state or form or action or (title and re.search(
        r"\b(?:personali[sz](?:ed|able)|customi[sz](?:ed|able)|custom (?:name|text|photo))\b", title.get_text(" ", strip=True), re.I)))
    cards = drawer.locator(CARDS)
    inspected = ineligible = 0
    standard = None
    for card in await cards.all():
        heading = card.locator("#aod-offer-heading:visible").first
        if not await heading.count():
            continue  # Amazon includes an empty pinned-offer container.
        condition = " ".join((await heading.inner_text()).lower().split())
        inspected += 1
        if condition != "new":
            if re.match(r"^(used|renewed|collectible|refurbished)\b", condition):
                ineligible += 1
            continue
        card_asins = await card.locator('input[name="ASIN" i], [data-asin]').evaluate_all(
            "els => els.map(e => e.value || e.dataset.asin).filter(Boolean)")
        if any(value.upper() != asin for value in card_asins):
            continue
        price = await _item_price(card)
        if not price:
            continue
        delivery = " ".join(await card.locator("#aod_ship_charge_row, #mir-layout-DELIVERY_BLOCK").all_inner_texts())
        shipping = re.search(r"(\$\s*\d[\d,]*(?:\.\d{2})?|FREE)\s+(?:delivery|shipping)\b", delivery, re.I)
        charge = shipping[1] if shipping else None
        custom = card.get_by_role("button", name=ACTION_LABEL).or_(card.get_by_role("link", name=ACTION_LABEL)).first
        if await custom.count() and await custom.is_enabled():
            href = await custom.get_attribute("href")
            if href and not href.startswith(("#", "javascript:")):
                form_url = customization_form_url(href, asin)
                if not form_url:
                    continue  # A later seller may have a form for the selected ASIN.
            else:
                form_url = await open_customization_form(page, custom, asin, timeout_ms)
            if not form_url:
                raise OfferUnconfirmed("Chưa xác minh được form Customize của lựa chọn mua.")
            return SellerOffer(price, charge, form_url)
        add = card.get_by_role("button", name=re.compile(r"^add to cart$", re.I)).first
        if await add.count() and await add.is_enabled():
            if not needs_custom and standard is None:
                standard = SellerOffer(price, charge, None)
            elif needs_custom and not await custom.count():
                ineligible += 1
    if standard:
        return standard
    if not inspected and await drawer.get_by_text(EMPTY).first.is_visible():
        raise no_eligible_offer(asin, zip_code)
    # A truncated, still-loading or unrecognized list must never mean out of stock.
    count_node = drawer.locator("#aod-total-offer-count").first
    if inspected and inspected == ineligible and await count_node.count():
        count = await count_node.get_attribute("value") or (await count_node.text_content() or "").strip()
        if count == str(inspected):
            raise no_eligible_offer(asin, zip_code)
    raise OfferUnconfirmed("Chưa xác minh được giá và thao tác mua của đúng biến thể.")

"""Public listing search runs only on the Coordinator. No credential is sent to an Agent."""
from html import unescape
from urllib.parse import urlencode, urlsplit

from fastapi import HTTPException

from ..etsy_crawler import is_digital_etsy_listing
from ..etsy_sources import normalize_etsy_input

PAGE_SIZE = 48


def parse_seeds(values):
    try:
        return list(dict.fromkeys(normalize_etsy_input(value).listing_id for value in values))
    except ValueError as exc:
        raise HTTPException(422, "Hãy nhập URL Etsy hoặc Listing ID hợp lệ.") from exc


def _available(item):
    return (isinstance(item, dict) and item.get("state", "active") == "active"
            and item.get("quantity") != 0 and not is_digital_etsy_listing(item))


def _row(item):
    listing_id = normalize_etsy_input(str(item["listing_id"])).listing_id
    images = item.get("images") or []
    image = min(images, key=lambda i: i.get("rank") or 9999) if images else {}
    url = image.get("url_570xN") or image.get("url_fullxfull") or ""
    parts = urlsplit(url)
    buyer = item.get("buyer_price") or {}
    money = buyer.get("discounted_price") or buyer.get("base_price") or item.get("price") or {}
    price = None
    if money.get("currency_code") == "USD" and money.get("divisor"):
        price = round(money["amount"] / money["divisor"], 2)
    return {
        "asin": listing_id, "listingId": listing_id,
        "title": unescape(item["title"])[:600],
        "image": url if parts.scheme == "https" and parts.netloc == "i.etsystatic.com" else "",
        "personalizable": bool(item.get("is_personalizable")),
        "materials": [unescape(str(x))[:80] for x in (item.get("materials") or [])[:10]],
        "tags": [unescape(str(x))[:80] for x in (item.get("tags") or [])[:13]],
        "priceUsd": price,
    }


def listing_rows(auth, ids):
    query = urlencode({"listing_ids": ",".join(ids), "includes": "Images,BuyerPrice",
                       "currency": "USD", "buyer_country": "US", "language": "en-US"})
    details, _ = auth.request_json("listings/batch?" + query, oauth=False)
    index = {str(item["listing_id"]): item for item in details["results"] if _available(item)}
    return [_row(index[lid]) for lid in ids if lid in index]


def search_page(auth, keyword, page, *, exclude=()):
    offset = (page - 1) * PAGE_SIZE
    query = urlencode({"keywords": keyword, "limit": PAGE_SIZE, "offset": offset, "sort_on": "score",
                       "currency": "USD", "buyer_country": "US"})
    payload, _ = auth.request_json("listings/active?" + query, oauth=False)
    results = payload["results"]
    ids = list(dict.fromkeys(normalize_etsy_input(str(row["listing_id"])).listing_id
                             for row in results if _available(row)))
    ids = [lid for lid in ids if lid not in exclude]
    return {"rows": listing_rows(auth, ids) if ids else [],
            "more": bool(results and offset + len(results) < int(payload["count"]) and offset + PAGE_SIZE <= 12000)}

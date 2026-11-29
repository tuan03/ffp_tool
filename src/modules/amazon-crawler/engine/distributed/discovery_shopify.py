"""Read the same exact metafield and collection pages used by the crawler UI."""
import re
import time
from threading import Lock
from .shopify_family_verification import gateway_read

_cache = {}
_lock = Lock()


def pages(store, operation, payload, cursor_name):
    cursor = None
    seen = set()
    while True:
        page = gateway_read(store, operation, {**payload, cursor_name: cursor}, expected_store=store)
        yield page
        info = page["pageInfo"]
        if info["hasNextPage"] is False:
            return
        cursor = info.get("endCursor")
        if info["hasNextPage"] is not True or not cursor or cursor in seen:
            raise ValueError("Shopify chưa trả đủ trang.")
        seen.add(cursor)


def collections(store):
    return [entry["title"] for page in pages(store, "collections.list", {"limit": 250}, "cursor")
            for entry in page["collections"]]


def exact_index(store, fresh=False):
    with _lock:
        saved = _cache.get(store)
        if not fresh and saved and saved[0] > time.monotonic():
            return saved[1]
    index = {}
    domain = None
    for page in pages(store, "products.metafieldPage", {
        "namespace": "custom", "key": "amazon_asin", "first": 200
    }, "after"):
        host = page["shopDomain"]
        if (not re.fullmatch(r"[a-z0-9][a-z0-9-]*\.myshopify\.com", host)
                or domain not in (None, host) or page["key"] != "amazon_asin" or page["namespace"] != "custom"):
            raise ValueError("Dữ liệu metafield Shopify chưa xác minh.")
        domain = host
        for product in page["products"]:
            gid = re.fullmatch(r"gid://shopify/Product/(\d+)", product["id"])
            if not gid or product["status"] not in ("ACTIVE", "DRAFT", "ARCHIVED"):
                raise ValueError("Trạng thái Shopify chưa xác minh.")
            asin = (product["value"] or "").strip().upper()
            if asin:
                index.setdefault(asin, {"title": product["title"], "status": product["status"],
                                       "adminUrl": f"https://{host}/admin/products/{gid[1]}"})
    with _lock:
        if len(_cache) >= 8:
            _cache.pop(min(_cache, key=lambda key: _cache[key][0]))
        _cache[store] = (time.monotonic() + 180, index)
    return index

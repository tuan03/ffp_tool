"""Read the same exact metafield and collection pages used by the crawler UI."""
import random
import re
import time
from threading import Lock
from .shopify_family_verification import gateway_read

_cache = {}
_collection_cache = {}
_lock = Lock()
PRODUCT_STATUSES = ("ACTIVE", "DRAFT", "ARCHIVED", "UNLISTED")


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


def collection_entries(store):
    return [
        {"id": entry["id"], "title": entry["title"]}
        for page in pages(store, "collections.list", {"limit": 250}, "cursor")
        for entry in page["collections"]
        if isinstance(entry.get("id"), str) and isinstance(entry.get("title"), str)
    ]


def _parse_metafield_pages(page_iter, key="amazon_asin"):
    index = {}
    domain = None
    for page in page_iter:
        host = page["shopDomain"]
        if (not re.fullmatch(r"[a-z0-9][a-z0-9-]*\.myshopify\.com", host)
                or domain not in (None, host) or page["key"] != key or page["namespace"] != "custom"):
            raise ValueError("Dữ liệu metafield Shopify chưa xác minh.")
        domain = host
        for product in page["products"]:
            gid = re.fullmatch(r"gid://shopify/Product/(\d+)", product["id"])
            if not gid or product["status"] not in PRODUCT_STATUSES:
                raise ValueError("Trạng thái Shopify chưa xác minh.")
            asin = (product["value"] or "").strip().upper()
            if asin:
                index.setdefault(asin, {"title": product["title"], "status": product["status"],
                                        "adminUrl": f"https://{host}/admin/products/{gid[1]}"})
    return index


def exact_index(store, fresh=False, key="amazon_asin"):
    cache_key = (store, key)
    with _lock:
        saved = _cache.get(cache_key)
        if not fresh and saved and saved[0] > time.monotonic():
            return saved[1]
    index = _parse_metafield_pages(pages(store, "products.metafieldPage", {
        "namespace": "custom", "key": key, "first": 200
    }, "after"), key)
    with _lock:
        if len(_cache) >= 8:
            _cache.pop(min(_cache, key=lambda key: _cache[key][0]))
        _cache[cache_key] = (time.monotonic() + 180, index)
    return index


def collection_asin_index(store, collection_id, fresh=False, key="amazon_asin"):
    if not re.fullmatch(r"gid://shopify/Collection/\d+", collection_id or ""):
        raise ValueError("Collection Shopify không hợp lệ.")
    cache_key = (store, collection_id, key)
    with _lock:
        saved = _collection_cache.get(cache_key)
        if not fresh and saved and saved[0] > time.monotonic():
            return saved[1]
    index = _parse_metafield_pages(pages(store, "products.metafieldPage", {
        "namespace": "custom", "key": key, "first": 100, "collectionId": collection_id
    }, "after"), key)
    with _lock:
        if len(_collection_cache) >= 16:
            _collection_cache.pop(min(_collection_cache, key=lambda key: _collection_cache[key][0]))
        _collection_cache[cache_key] = (time.monotonic() + 180, index)
    return index


def shopify_seed_candidates(
    store,
    *,
    collection_id="",
    title_query="",
    status="ALL",
    limit=None,
    exclude_asins=(),
    fresh=False,
    shuffle=False,
    rng=None,
    source="amazon",
):
    cols = collection_entries(store)
    clean_collection = (collection_id or "").strip()
    kwargs = {"key": "etsy_listing_id"} if source == "etsy" else {}
    index = (collection_asin_index(store, clean_collection, fresh=fresh, **kwargs)
             if clean_collection else exact_index(store, fresh=fresh, **kwargs))
    status_filter = (status or "ALL").strip().upper()
    terms = [term for term in (title_query or "").strip().lower().split() if term]
    matched = []
    for asin, info in index.items():
        if not re.fullmatch(r"[0-9]{6,20}" if source == "etsy" else r"[A-Z0-9]{10}", asin):
            continue
        if status_filter in PRODUCT_STATUSES and info.get("status") != status_filter:
            continue
        if terms:
            haystack = f"{info.get('title', '')} {asin}".lower()
            if not all(term in haystack for term in terms):
                continue
        matched.append((asin, info))
    excluded_set = {a.strip().upper() for a in exclude_asins if isinstance(a, str) and a.strip()}
    available = [(asin, info) for asin, info in matched if asin not in excluded_set]
    available.sort(key=lambda pair: (str(pair[1].get("title") or "").casefold(), pair[0]))
    if shuffle:
        shuffler = rng if rng is not None else random
        shuffler.shuffle(available)
    capped_limit = max(1, min(500, int(limit))) if limit is not None else 500
    return {
        "collections": cols,
        "totalMatched": len(matched),
        "excludedCount": len(matched) - len(available),
        "availableCount": len(available),
        "seeds": [
            {
                "asin": asin,
                "title": info["title"],
                "status": info["status"],
                "adminUrl": info["adminUrl"],
            }
            for asin, info in available[:capped_limit]
        ],
    }

"""Server-owned Shopify reads for an audited, partial family recovery."""
from __future__ import annotations

import json
import os
import uuid
import urllib.error
import urllib.request
import urllib.parse


class GatewayReadUnavailable(ValueError):
    """The gateway could not complete the Shopify request."""


def _invalid_metafield_page(error: urllib.error.HTTPError) -> bool:
    try:
        response = json.loads(error.read(16384))
    except (OSError, ValueError):
        return False
    failure = response.get("error") if isinstance(response, dict) else None
    details = failure.get("details") if isinstance(failure, dict) else None
    return isinstance(details, dict) and details.get("reason") == "INVALID_METAFIELD_PAGE"


def verify_operator_cleared_seo(store_id: str, job_id: str, source_key: str) -> bool:
    """Read server-owned cancellation evidence, never browser-supplied proof."""
    gateway = os.environ.get("SHOPIFY_GATEWAY_URL") or f"http://127.0.0.1:{os.environ.get('GATEWAY_PORT', '3001')}/api/shopify"
    endpoint = urllib.parse.urljoin(gateway, "/api/v1/gpt-seo/admin/job") + "?" + urllib.parse.urlencode({"storeId": store_id, "jobId": job_id})
    request = urllib.request.Request(endpoint, headers={"x-gateway-key": os.environ.get("GATEWAY_AUTH_TOKEN", "")})
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            job = json.load(response)
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as error:
        raise ValueError("Không xác minh được trạng thái SEO; chưa phục hồi dữ liệu. Hãy thử lại.") from error
    if not isinstance(job, dict) or job.get("id") != job_id or job.get("storeId") != store_id or job.get("sourceIdentity") != source_key:
        raise ValueError("SEO trả sai danh tính job; chưa phục hồi dữ liệu.")
    return job.get("status") == "CANCELLED" and job.get("cancellationReason") == "OPERATOR_QUEUE_CLEAR"


def gateway_read(store_id: str, operation: str, payload: dict, *, expected_store: str | None = None) -> dict:
    endpoint = os.environ.get("SHOPIFY_GATEWAY_URL") or f"http://127.0.0.1:{os.environ.get('GATEWAY_PORT', '3001')}/api/shopify"
    request = urllib.request.Request(endpoint, data=json.dumps({
        "storeId": store_id, "operation": operation, "mode": "apply", "payload": payload,
        "requestId": f"family-verification-{uuid.uuid4().hex}",
    }).encode("utf-8"), headers={
        "Content-Type": "application/json", "x-gateway-key": os.environ.get("GATEWAY_AUTH_TOKEN", ""),
    }, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            result = json.load(response)
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        if operation == "products.metafieldPage" and isinstance(error, urllib.error.HTTPError) and _invalid_metafield_page(error):
            raise ValueError("Shopify trả dữ liệu sản phẩm không hợp lệ.") from error
        raise GatewayReadUnavailable("Không xác minh được Shopify; chưa mở khóa. Kiểm tra kết nối và quyền store rồi thử lại.") from error
    except ValueError as error:
        raise ValueError("Shopify trả dữ liệu kiểm tra không hợp lệ.") from error
    if not isinstance(result, dict) or result.get("success") is not True or not isinstance(result.get("data"), dict):
        raise ValueError("Shopify chưa xác nhận kết quả kiểm tra; không thay đổi dữ liệu family.")
    if expected_store is not None and result.get("storeId") != expected_store:
        raise ValueError("Shopify trả dữ liệu của store khác.")
    return result["data"]


def verify_shopify_family(store_id: str, parent_asin: str, asins: set[str], product_ids: set[str]) -> dict[str, set[str]]:
    missing_ids: set[str] = set()
    for product_id in sorted(product_ids):
        result = gateway_read(store_id, "products.get", {"id": product_id})
        # Only explicit GraphQL product:null is proof of deletion. A missing
        # field, HTTP 404, permission error or failed search is never proof.
        if "product" not in result:
            raise ValueError("Shopify trả dữ liệu kiểm tra không hợp lệ; chưa mở khóa.")
        if result["product"] is None:
            missing_ids.add(product_id)
        elif not isinstance(result["product"], dict) or result["product"].get("id") != product_id:
            raise ValueError("Shopify trả sai danh tính sản phẩm; chưa mở khóa.")
    existing_asins: set[str] = set()
    # Exact queries prevent a stale ID from allowing duplicates when someone
    # created a replacement product for the same ASIN outside this pipeline.
    for offset in range(0, len(asins), 200):
        batch = sorted(asins)[offset:offset + 200]
        result = gateway_read(store_id, "products.preflightAmazonAsins", {
            "asins": batch,
            "families": [{"parentAsin": parent_asin, "inputAsins": [asin], "memberAsins": batch} for asin in batch],
        })
        if result.get("ready") is not True or not isinstance(result.get("matches"), list):
            raise ValueError("Shopify chưa sẵn sàng kiểm tra ASIN; hãy thử lại, dữ liệu vẫn được giữ nguyên.")
        for match in result["matches"]:
            if not isinstance(match, dict) or not isinstance(match.get("asin"), str):
                raise ValueError("Shopify trả ASIN không hợp lệ; chưa mở khóa.")
            existing_asins.add(match["asin"])
    return {"missingProductIds": missing_ids, "existingAsins": existing_asins}

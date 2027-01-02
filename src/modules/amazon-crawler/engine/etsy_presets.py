"""Project Etsy listings onto the configured fulfillment catalog."""
import re

from .variant_presets import (
    CHILLGEN_COIR_PRESET_ID, CHILLGEN_DOORMAT_PRESET_ID,
    chillgen_operator_preset, build_chillgen_preset_variants, build_jeminise_preset_variants,
    build_preaureum_handbag_variants, is_wallet_only_option_set,
)

CATALOG_PROFILES = ("preaurem", "jeminise", "chillgen")


def uses_etsy_product_profiles(settings):
    return settings.get("useProductProfiles") is True and settings.get("etsyPriceProfile") in CATALOG_PROFILES


def needs_listing_personalization(product):
    form = product.get("personalization") or {}
    return bool((product.get("sourceMeta") or {}).get("personalizable") and not (
        form.get("questions") or form.get("personalization_instructions")
        or form.get("personalization_char_count_max") is not None))


def _blocked(product, reason):
    return {**product, "syncBlockers": list(dict.fromkeys([*product.get("syncBlockers", []), reason]))}


def uses_handbag_catalog(profile, title):
    return profile == "preaurem" and bool(re.search(r"\b(?:hand\s?bags?|bags?|purses?|satchels?)\b", title, re.I))


def _available_catalog_listing(product, profile):
    meta = product.get("sourceMeta") or {}
    personalization = product.get("personalization")
    if meta.get("personalizable") and (not isinstance(personalization, dict)
            or not personalization or personalization.get("source") == "etsy_api_missing_questions"):
        return False
    if (profile not in CATALOG_PROFILES or meta.get("state") != "active"
            or meta.get("listingType") != "physical" or not product.get("images")
            or not meta.get("availableUnits") or meta["availableUnits"] <= 0
            or meta.get("requiresManualIntervention") or meta.get("browserVerificationError")
            or meta.get("inventoryLoaded")):
        return False
    return True


def can_use_etsy_listing_evidence(product, profile, product_type="", *, use_profiles=False):
    """Skip the selector walk only for an available physical listing with an identifiable catalog."""
    if not _available_catalog_listing(product, profile):
        return False
    title = product.get("title") or ""
    if use_profiles:
        return not (profile == "preaurem" and re.search(r"^\s*(?:only\s+)?wallets?\b", title, re.I))
    if profile == "preaurem":
        return uses_handbag_catalog(profile, title) and not re.search(r"^\s*(?:only\s+)?wallets?\b", title, re.I)
    categories = product.get("categories") or []
    if profile == "jeminise":
        return bool(build_jeminise_preset_variants(product["listingId"], product_type, title, categories)[1])
    return bool(build_chillgen_preset_variants(product["listingId"], product_type, title, categories)[1])


def _catalog_rows(catalog, listing_id):
    # Keep source IDs separate from synthetic catalog IDs, including the optional wallet catalog.
    rows = []
    for base in catalog:
        variant_id = f"etsy-{listing_id}-{base['id']}"
        rows.append({
            **base, "id": variant_id, "sku": "", "sourceVariantId": variant_id,
            "metadata": {**base.get("metadata", {}), "sourcePlatform": "etsy", "listingId": listing_id},
        })
    return rows


def _pending_catalog_profile(product, profile, matrix):
    context = product.get("etsyContext") or {}
    units = context.get("availableUnits")
    if (not product.get("media") or (product.get("productDetails") or {}).get("State") != "active"
            or context.get("listingType") != "physical" or type(units) is not int or units <= 0):
        return _blocked(product, "Thiếu ảnh hoặc chưa xác nhận listing Etsy là sản phẩm vật lý còn bán.")
    if profile == "preaurem" and re.search(r"^\s*(?:only\s+)?wallets?\b", product.get("title") or "", re.I):
        return _blocked(product, "Listing Etsy chỉ có ví bán riêng.")
    # A previous Agent may have attempted a selector walk. Only inventory/price
    # gaps can be discarded here. Never discard a challenge or form failure.
    ignored = set(product.get("etsyPriceBlockers") or []) | set(product.get("etsyInventoryBlockers") or [])
    ignored.update(reason for reason in product.get("syncBlockers", [])
                   if reason.startswith("Chưa xác minh đủ tổ hợp biến thể Etsy từ API hoặc trình duyệt"))
    blockers = [reason for reason in product.get("syncBlockers", []) if reason not in ignored]
    blockers.extend(product.get("customizationBlockers") or [])
    if product.get("customizerAuditStatus") not in {"verified_static", "verified_custom"} and not blockers:
        blockers.append("Chưa xác minh được form cá nhân hóa Etsy.")
    if (context.get("personalizable") or context.get("personalization") or product.get("customizerAuditStatus") == "verified_custom") and not product.get("customization") and not blockers:
        blockers.append("Thiếu form cá nhân hóa Etsy. Kiểm tra form trước khi đồng bộ.")
    if blockers:
        return {**product, "syncBlockers": list(dict.fromkeys(blockers)), "evidenceComplete": False}
    return {
        **product, "variants": [], "sourceVariants": [], "preset": None,
        "etsyPriceProfile": profile, "etsyCatalogOnly": True,
        "productProfileResolution": "pending_ai", "evidenceComplete": True, "syncBlockers": [],
        "etsyPriceBlockers": [], "etsyInventoryBlockers": [],
        "warnings": [message for message in product.get("warnings", []) if message not in ignored],
        "variantMatrix": {**matrix, "complete": True, "catalogListingVerified": True,
                          "optionsVerified": False, "dimensions": {}, "expectedCount": 0, "discoveredCount": 0},
    }


def apply_etsy_profile(product, profile, product_type="", *, use_profiles=False):
    if profile not in CATALOG_PROFILES or product.get("etsyPriceProfile"):
        return product
    listing_id = str(product.get("listingId") or product.get("sourceProductId") or "")
    source = product.get("variants") or []
    matrix = product.get("variantMatrix") or {}
    if not listing_id or product.get("requiresManualIntervention"):
        return product
    if use_profiles and product.get("etsyContext") is not None:
        pending = _pending_catalog_profile(product, profile, matrix)
        choice = chillgen_operator_preset(product_type) if profile == "chillgen" else None
        if choice in (CHILLGEN_COIR_PRESET_ID, CHILLGEN_DOORMAT_PRESET_ID):
            return {**pending, "chillgenMatChoice": choice}
        return pending
    if not source:
        return product
    if not (matrix.get("complete") or matrix.get("optionsVerified") is True
            or matrix.get("catalogListingVerified") is True):
        return product
    title = product.get("sourceTitle") or product.get("title") or ""
    categories = product.get("categories") or []
    handbag = profile == "preaurem"
    if handbag and use_profiles:
        if all(is_wallet_only_option_set(v.get("options") or {}) for v in source):
            return _blocked(product, "Listing Etsy chỉ có ví bán riêng.")
        price_gaps = set(product.get("etsyPriceBlockers") or [])
        blockers = [message for message in product.get("syncBlockers", []) if message not in price_gaps]
        return {
            **product, "variants": [], "preset": None, "etsyPriceProfile": profile, "etsyCatalogOnly": True,
            "productProfileResolution": "pending_ai", "syncBlockers": blockers, "evidenceComplete": not blockers,
            "warnings": [message for message in product.get("warnings", []) if message not in price_gaps],
            "variantMatrix": {**matrix, "complete": True},
        }
    if handbag:
        if not uses_handbag_catalog(profile, title):
            return _blocked(product, "Chưa xác định được loại túi để áp bảng giá Preaureum.")
        if all(is_wallet_only_option_set(v.get("options") or {}) for v in source):
            return _blocked(product, "Listing Etsy chỉ có ví bán riêng, không có túi hợp lệ.")
        catalog, preset = build_preaureum_handbag_variants(listing_id)
    elif profile == "jeminise":
        catalog, preset = build_jeminise_preset_variants(listing_id, product_type, title, categories)
    else:
        catalog, preset, _ = build_chillgen_preset_variants(
            listing_id, product_type, title, categories, source_variants=source,
            product_details=product.get("productDetails"), bullet_points=product.get("bulletPoints"))
    if not catalog or not preset:
        return _blocked(product, "Chưa xác định được bảng giá Etsy. Hãy chọn loại sản phẩm của store khi cào.")

    variants = _catalog_rows(catalog, listing_id)
    dimensions = {}
    for variant in variants:
        for name, value in variant["options"].items():
            values = dimensions.setdefault(name, [])
            if value not in values:
                values.append(value)
    price_gaps = set(product.get("etsyPriceBlockers") or [])
    blockers = [reason for reason in product.get("syncBlockers", []) if reason not in price_gaps]
    projected = {
        **product, "variants": variants, "preset": preset, "chillgenPresetLocked": bool(profile == "chillgen" and chillgen_operator_preset(product_type)), "etsyPriceProfile": profile, "etsyCatalogOnly": True,
        "syncBlockers": blockers, "warnings": [w for w in product.get("warnings", []) if w not in price_gaps],
        "evidenceComplete": not blockers,
        "variantMatrix": {**matrix, "complete": True, "dimensions": dimensions,
                          "expectedCount": len(variants), "discoveredCount": len(variants)},
    }
    if handbag:
        # Only the SEO gallery assessment may activate this alternate price table.
        rows, wallet_preset = build_preaureum_handbag_variants(listing_id, include_wallet=True)
        projected["etsyWalletCatalog"] = {"preset": wallet_preset, "variants": _catalog_rows(rows, listing_id)}
    return projected

"""Project Etsy listings onto the configured fulfillment catalog."""
import re

from .variant_presets import (
    build_chillgen_preset_variants, build_jeminise_preset_variants,
    build_preaureum_handbag_variants, is_wallet_only_option_set,
)

CATALOG_PROFILES = ("preaurem", "jeminise", "chillgen")


def _blocked(product, reason):
    return {**product, "syncBlockers": list(dict.fromkeys([*product.get("syncBlockers", []), reason]))}


def uses_handbag_catalog(profile, title):
    return profile == "preaurem" and bool(re.search(r"\b(?:hand\s?bags?|bags?|purses?|satchels?)\b", title, re.I))


def can_use_etsy_listing_evidence(product, profile, product_type="", *, use_profiles=False):
    """Skip the selector walk only for an available physical listing with an identifiable catalog."""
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
    title = product.get("title") or ""
    if profile == "preaurem":
        if use_profiles and re.search(r"\b(?:bible|book)\s*(?:covers?|cases?|holders?|carriers?)\b", title, re.I):
            return not re.search(r"^\s*(?:only\s+)?(?:wallets?|notebooks?|straps?)\b", title, re.I)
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


def apply_etsy_profile(product, profile, product_type="", *, use_profiles=False):
    if profile not in CATALOG_PROFILES or product.get("etsyPriceProfile"):
        return product
    listing_id = str(product.get("listingId") or product.get("sourceProductId") or "")
    source = product.get("variants") or []
    matrix = product.get("variantMatrix") or {}
    if not source or not listing_id or product.get("requiresManualIntervention"):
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
        **product, "variants": variants, "preset": preset, "etsyPriceProfile": profile, "etsyCatalogOnly": True,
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

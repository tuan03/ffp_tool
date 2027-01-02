"""Amazon-only crawl, family expansion, split, Customize conversion, and export pipeline."""

from __future__ import annotations

import concurrent.futures
import contextlib
import contextvars
import hashlib
import html as html_module
import http.cookiejar
import json
import os
import re
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from copy import deepcopy
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from math import prod
from pathlib import Path
from typing import Any, Callable, Literal

from bs4 import BeautifulSoup

from .amazon_availability import delivery_zip, has_buying_options, product_is_unavailable, selling_price_text, unavailable_product_error
from .amazon_buying_options import OfferUnconfirmed
from .amazon_customization_entry import BUY_BOX_IDS, RenderedCustomizationEntry, has_standard_purchase, offer_customization_entry, outside_offer
from .amazon_locale import AMAZON_ORIGIN, DEFAULT_HEADERS, force_us_profile_url, html_is_location_blocked
from .cache import RawFamilyCache
from .bounded_http import BoundedHTTPHandler, BoundedHTTPSHandler
from .customization_converter import (
    apply_preaurem_size_profile,
    cover_form_evidence,
    customization_form_signature,
    detect_preaureum_background_customization,
    expand_paid_variants,
    normalize_customization,
    remove_chillgen_variant_option_choosers,
    remove_option_choosers,
    remove_preaureum_variant_option_choosers,
    scoped_seller_components,
)
from .design_choices import needs_design_source
from .playwright_pool import CaptchaTimeout, PlaywrightPool, PlaywrightUnavailable, html_is_captcha
from .profile_customization import needs_photo_projection, resolve_profile_photo_form
from .proxy_profiles import ProxyAssignment, resolve_proxy_assignments
from .retry_policy import AmazonAccessCooldown, AmazonAccessGate, AmazonAccessUnresolved, FetchFailure, OperatorVerificationRequired, RETRY_FIELDS, captcha_skip_failure, is_amazon_checkpoint, response_failure, retry_delay
from .size_option_labels import clean_customization_size_options, clean_source_size_options, is_size_name
from .variant_presets import (
    BEDDING_PRESET_ID,
    BLANKET_PRESET_ID,
    PREAUREUM_HANDBAG_PRESET_ID,
    PREAUREUM_HANDBAG_WALLET_PRESET_ID,
    PRESET_ID,
    chillgen_operator_preset, build_chillgen_preset_variants,
    CHILLGEN_BATH_REVIEW,
    build_jeminise_blanket_variants,
    build_jeminise_preset_variants,
    build_jeminise_variants,
    build_preaureum_handbag_variants,
    detect_jeminise_excluded_blanket_signal,
    detect_preaureum_wallet_option,
    is_wallet_only_option_set,
)
from .timeouts import CrawlTimeout, TIMEOUT_FIELDS, acquire_slot, bounded_method, check_deadline, remaining_seconds, timeout_scope, transport_context, wait_blocking
from .observability import asin_scope, emit_event, mark_captcha, observe_attempt, observed_stage, redact, trace_fields, trace_scope, write_log

ASIN_RE = re.compile(r"(?<![A-Z0-9])([A-Z0-9]{10})(?![A-Z0-9])", re.I)
AMAZON_HOST_RE = re.compile(r"(^|\.)amazon\.[a-z.]+$", re.I)
ETSY_HOST_RE = re.compile(r"(^|\.)etsy\.com$", re.I)
MONEY_RE = re.compile(r"(?:US\s*)?\$\s*([0-9][0-9,]*(?:\.\d{1,2})?)")
SCHEMA_VERSION = "1.0"
SPLIT_PRIORITIES = ("design", "color", "colour", "style", "pattern", "theme")
CUSTOMIZATION_CONFLICT_WARNING = "Source variants have different customization configurations"
InputCompletionCallback = Callable[[dict[str, Any]], None]
ProductCompletionCallback = Callable[[dict[str, Any]], None]


@dataclass(frozen=True)
class CrawlSettings:
    profile_slug: str = "default"
    image_profile_slug: str = "default"
    image_profile_revision: str | None = None
    apply_jeminise_preset: bool = False
    product_threads: int = 3
    variant_threads: int = 8
    urllib_threads: int = 12
    browser_profiles: int = 4
    browser_tabs: int = 2
    headless: bool = False
    amazon_zip: str = "90001"
    captcha_timeout_seconds: int = 180
    dns_timeout_seconds: int = 10
    connect_timeout_seconds: int = 15
    http_response_timeout_seconds: int = 90
    navigation_timeout_seconds: int = 60
    selector_timeout_seconds: int = 15
    customization_timeout_seconds: int = 120
    child_timeout_seconds: int = 300
    asin_timeout_seconds: int = 1800
    job_timeout_seconds: int = 21600
    max_matrix_variants: int = 500
    store_id: str = ""
    price_addition: float = 0.0
    discount_percent: float = 0.0
    collection_id: str = ""
    collection_ids: tuple[str, ...] = ()
    product_type: str = ""
    use_product_profiles: bool | None = None

    @classmethod
    def from_api(cls, payload: dict[str, Any]) -> "CrawlSettings":
        profile = str(payload.get("profileSlug") or "default").strip().casefold()
        aliases = {"jeminse": "jeminise", "chi_yeu_minh_em": "jeminise", "chillgen-real": "chillgen"}
        profile = aliases.get(profile, profile)
        if profile not in {"default", "jeminise", "preaurem", "chillgen"}:
            raise ValueError("profileSlug must be 'default', 'jeminise', 'preaurem', or 'chillgen'.")

        def bounded(key: str, default: int, minimum: int, maximum: int) -> int:
            value = int(payload.get(key, default))
            if value < minimum or value > maximum:
                raise ValueError(f"{key} must be between {minimum} and {maximum}.")
            return value

        def safe_float(key: str, default: float) -> float:
            try:
                return float(payload.get(key, default))
            except (ValueError, TypeError):
                return default

        zip_code = str(payload.get("amazonZip") or "90001").strip()
        if zip_code == "10001":
            zip_code = "90001"
        if not re.fullmatch(r"\d{5}(?:-\d{4})?", zip_code):
            raise ValueError("amazonZip must be a US ZIP code.")

        raw_col_ids = payload.get("collectionIds")
        col_ids: list[str] = []
        if isinstance(raw_col_ids, (list, tuple)):
            col_ids = [str(c).strip() for c in raw_col_ids if str(c).strip()]
        single_col_id = str(payload.get("collectionId") or "").strip()
        if single_col_id and single_col_id not in col_ids:
            col_ids.insert(0, single_col_id)
        effective_col_id = col_ids[0] if col_ids else ""

        return cls(
            profile_slug=profile,
            image_profile_slug=re.sub(
                r"[^a-z0-9]+", "-", str(payload.get("imageProfileSlug") or "default").strip().casefold()
            ).strip("-")[:80] or "default",
            image_profile_revision=(
                str(payload.get("imageProfileRevision") or "").strip() or None
            ),
            apply_jeminise_preset=bool(payload.get("applyJeminisePreset", False)),
            product_threads=bounded("productThreads", 3, 1, 16),
            variant_threads=bounded("variantThreads", 8, 1, 32),
            urllib_threads=bounded("urllibThreads", 12, 1, 64),
            browser_profiles=bounded("browserProfiles", 4, 1, 8),
            browser_tabs=bounded("browserTabs", 2, 1, 12),
            headless=bool(payload.get("headless", False)),
            amazon_zip=zip_code,
            captcha_timeout_seconds=bounded("captchaTimeoutSeconds", 180, 30, 900),
            dns_timeout_seconds=bounded("dnsTimeoutSeconds", 10, 1, 120),
            connect_timeout_seconds=bounded("connectTimeoutSeconds", 15, 1, 120),
            http_response_timeout_seconds=bounded("httpResponseTimeoutSeconds", 90, 1, 600),
            navigation_timeout_seconds=bounded("navigationTimeoutSeconds", 60, 1, 300),
            selector_timeout_seconds=bounded("selectorTimeoutSeconds", 15, 1, 120),
            customization_timeout_seconds=bounded("customizationTimeoutSeconds", 120, 1, 900),
            child_timeout_seconds=bounded("childTimeoutSeconds", 300, 1, 3600),
            asin_timeout_seconds=bounded("asinTimeoutSeconds", 1800, 1, 14400),
            job_timeout_seconds=bounded("jobTimeoutSeconds", 21600, 1, 86400),
            max_matrix_variants=bounded("maxMatrixVariants", 500, 1, 5000),
            store_id=str(payload.get("storeId") or "").strip(),
            price_addition=max(0.0, safe_float("priceAddition", 0.0)),
            discount_percent=max(0.0, min(100.0, safe_float("discountPercent", 0.0))),
            collection_id=effective_col_id,
            collection_ids=tuple(col_ids),
            product_type=str(payload.get("productType") or "").strip(),
            use_product_profiles=payload.get("useProductProfiles") if isinstance(payload.get("useProductProfiles"), bool) else None,
        )

    def api_dict(self) -> dict[str, Any]:
        values = asdict(self)
        return {
            "profileSlug": values["profile_slug"], "applyJeminisePreset": values["apply_jeminise_preset"],
            "imageProfileSlug": values["image_profile_slug"],
            "imageProfileRevision": values["image_profile_revision"],
            "productThreads": values["product_threads"], "variantThreads": values["variant_threads"],
            "urllibThreads": values["urllib_threads"], "browserProfiles": values["browser_profiles"],
            "browserTabs": values["browser_tabs"], "headless": values["headless"],
            "amazonZip": values["amazon_zip"], "captchaTimeoutSeconds": values["captcha_timeout_seconds"],
            "maxMatrixVariants": values["max_matrix_variants"],
            **{key: values[field] for key, field in (
                ("dnsTimeoutSeconds", "dns_timeout_seconds"), ("connectTimeoutSeconds", "connect_timeout_seconds"),
                ("httpResponseTimeoutSeconds", "http_response_timeout_seconds"), ("navigationTimeoutSeconds", "navigation_timeout_seconds"),
                ("selectorTimeoutSeconds", "selector_timeout_seconds"), ("customizationTimeoutSeconds", "customization_timeout_seconds"),
                ("childTimeoutSeconds", "child_timeout_seconds"), ("asinTimeoutSeconds", "asin_timeout_seconds"),
                ("jobTimeoutSeconds", "job_timeout_seconds"),
            )},
            "storeId": values["store_id"],
            "priceAddition": values["price_addition"],
            "discountPercent": values["discount_percent"],
            "collectionId": values["collection_id"],
            "collectionIds": list(values["collection_ids"]),
            "productType": values["product_type"],
            **({"useProductProfiles": self.use_product_profiles} if self.use_product_profiles is not None else {}),
        }


@dataclass(frozen=True)
class NormalizedInput:
    source: str
    asin: str
    canonical_url: str


def normalize_amazon_input(source: str) -> NormalizedInput:
    value = source.strip()
    if not value:
        raise ValueError("Input is empty.")
    if re.fullmatch(r"[A-Za-z0-9]{10}", value):
        asin = value.upper()
        return NormalizedInput(source=value, asin=asin, canonical_url=f"https://www.amazon.com/dp/{asin}")
    candidate = value if "://" in value else f"https://{value}"
    parsed = urllib.parse.urlparse(candidate)
    host = (parsed.hostname or "").casefold()
    if ETSY_HOST_RE.search(host):
        raise ValueError("Etsy is not supported by this module.")
    if not AMAZON_HOST_RE.search(host):
        raise ValueError("Only Amazon product URLs or ASINs are supported.")
    match = re.search(r"/(?:dp|gp/product|gp/aw/d|product)/([A-Z0-9]{10})(?:[/?]|$)", parsed.path + ("?" + parsed.query if parsed.query else ""), re.I)
    if match is None:
        match = ASIN_RE.search(value)
    if match is None:
        raise ValueError("Could not find a valid ASIN in the Amazon URL.")
    asin = match.group(1).upper()
    return NormalizedInput(source=value, asin=asin, canonical_url=f"https://www.amazon.com/dp/{asin}")


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _clean_text(value: str) -> str:
    return re.sub(r"\s+", " ", html_module.unescape(value or "")).strip()


def _money(raw: str | None) -> dict[str, Any] | None:
    if not raw:
        return None
    match = MONEY_RE.search(raw)
    if match is None:
        return None
    amount = float(match.group(1).replace(",", ""))
    return {"raw": f"${amount:.2f}", "amount": amount, "currency": "USD"}


def _stable_token(*values: str, length: int = 20) -> str:
    return hashlib.sha256("|".join(values).encode("utf-8")).hexdigest()[:length]


def _exception_message(error: BaseException) -> str:
    message = redact(error).strip()
    return message or type(error).__name__


def _balanced_json(source: str, marker: str) -> Any | None:
    marker_index = source.find(marker)
    if marker_index < 0:
        return None
    start_candidates = [index for index in (source.find("{", marker_index), source.find("[", marker_index)) if index >= 0]
    if not start_candidates:
        return None
    start = min(start_candidates)
    opener = source[start]
    closer = "}" if opener == "{" else "]"
    depth = 0
    quoted = False
    escaped = False
    for index in range(start, len(source)):
        character = source[index]
        if quoted:
            if escaped:
                escaped = False
            elif character == "\\":
                escaped = True
            elif character == '"':
                quoted = False
            continue
        if character == '"':
            quoted = True
        elif character == opener:
            depth += 1
        elif character == closer:
            depth -= 1
            if depth == 0:
                try:
                    return json.loads(source[start:index + 1])
                except json.JSONDecodeError:
                    return None
    return None


def _extract_customization(
    html: str, *, soup: BeautifulSoup | None = None, asin: str | None = None,
) -> tuple[Any | None, list[str], str | None]:
    if not re.search(r"gc:productInfo|gc-widget|sellerConfigComponents|OptionChooserComponent|"
                     r"customi[sz]|personali[sz]|gestalt-popover-button", html, re.I):
        return None, [], None
    if soup is None:
        soup = BeautifulSoup(html, "html.parser")
    customization_state = {}
    form_url: str | None = None
    action = None
    if asin:
        customization_state, form_url, action = offer_customization_entry(soup, asin)
    for script in soup.find_all("script"):
        text = script.string or script.get_text() or ""
        if not re.search(r"OptionChooserComponent|sellerConfigComponents|customizationConfig|gc-widget", text, re.I):
            continue
        if asin and outside_offer(script):
            continue
        stripped = text.strip()
        if stripped.startswith(("{", "[")):
            try:
                parsed = json.loads(stripped)
                return parsed, [], form_url
            except json.JSONDecodeError:
                pass
        for marker in ("customizationConfig", "sellerConfigComponents", "OptionChooserComponent"):
            parsed = _balanced_json(text, marker)
            if parsed is not None:
                return parsed, [], form_url
    if customization_state and (form_url or "gc:productInfo" in customization_state):
        warning = [] if form_url else ["Amazon customization state does not include a form URL."]
        return {"state": customization_state}, warning, form_url
    if form_url:
        return None, [], form_url
    widget_node = soup.find(id="gc-widget")
    if action is not None or (widget_node is not None and not outside_offer(widget_node)):
        return None, ["Amazon indicates customization, but its widget payload could not be parsed."], None
    return None, [], None


def _extract_json_map(html: str, key: str) -> dict[str, Any]:
    value = _balanced_json(html, key)
    return value if isinstance(value, dict) else {}


def _extract_parent_asin(html: str, current_asin: str) -> str:
    for pattern in (r'"parentAsin"\s*:\s*"([A-Z0-9]{10})"', r'"parent_asin"\s*:\s*"([A-Z0-9]{10})"'):
        match = re.search(pattern, html, re.I)
        if match:
            return match.group(1).upper()
    return current_asin


def _balanced_json_array(text: str, start: int) -> list[Any] | None:
    depth = 0
    quote: str | None = None
    escaped = False
    for index in range(start, len(text)):
        character = text[index]
        if quote is not None:
            if escaped:
                escaped = False
            elif character == "\\":
                escaped = True
            elif character == quote:
                quote = None
            continue
        if character in {"\"", "'"}:
            quote = character
        elif character == "[":
            depth += 1
        elif character == "]":
            depth -= 1
            if depth == 0:
                try:
                    parsed = json.loads(text[start:index + 1])
                except json.JSONDecodeError:
                    return None
                return parsed if isinstance(parsed, list) else None
    return None


def _amazon_image_id(url: str) -> str | None:
    match = re.search(r"/images/I/([^./?]+)", url, re.I)
    if match is None:
        return None
    return match.group(1).split("._", 1)[0]


def _amazon_high_resolution_url(url: str) -> str:
    if "/images/I/" not in url:
        return url
    upgraded = re.sub(r"\._[^./?]*_(?=\.(?:jpe?g|png|webp)(?:\?|$))", "._SL1500_", url, flags=re.I)
    if upgraded == url:
        upgraded = re.sub(r"(?=\.(?:jpe?g|png|webp)(?:\?|$))", "._SL1500_", url, count=1, flags=re.I)
    return upgraded


def _is_video_gallery_entry(entry: dict[str, Any], url: str) -> bool:
    if entry.get("isVideo") is True or entry.get("videoUrl") or entry.get("video"):
        return True
    lowered = url.casefold()
    return any(marker in lowered for marker in ("play-button", "video", "/images/s/"))


def _extract_gallery_entries(html: str) -> list[Any]:
    marker = re.search(r"[\"']colorImages[\"']\s*:\s*\{\s*[\"']initial[\"']\s*:\s*", html, re.DOTALL)
    if marker is None:
        return []
    remainder = html[marker.end():]
    encoded = re.match(
        r"A\.\$\.parseJSON\(\s*(?P<quote>[\"'])(?P<payload>(?:\\.|(?!(?P=quote)).)*)\1\s*\)",
        remainder,
        re.DOTALL,
    )
    if encoded is not None:
        payload = html_module.unescape(encoded.group("payload")).replace(r"\/", "/")
        if encoded.group("quote") == '"':
            try:
                payload = json.loads(f'"{payload}"')
            except json.JSONDecodeError:
                return []
        try:
            parsed = json.loads(payload)
        except json.JSONDecodeError:
            return []
        return parsed if isinstance(parsed, list) else []
    array_start = remainder.find("[")
    if array_start < 0:
        return []
    return _balanced_json_array(remainder, array_start) or []


def _extract_rendered_gallery_entries(html: str) -> list[Any]:
    soup = BeautifulSoup(html, "html.parser")
    script = soup.select_one("#ffp-rendered-gallery")
    if script is None:
        return []
    try:
        parsed = json.loads(script.string or script.get_text() or "[]")
    except json.JSONDecodeError:
        return []
    return parsed if isinstance(parsed, list) else []


def _extract_high_resolution_images(html: str, source_asin: str) -> list[dict[str, Any]]:
    entries = [*_extract_gallery_entries(html), *_extract_rendered_gallery_entries(html)]
    images: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    seen_urls: set[str] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        high_resolution = entry.get("hiRes") or entry.get("large")
        image_url = str(high_resolution or entry.get("mainUrl") or entry.get("thumb") or "").strip()
        if not high_resolution:
            image_url = _amazon_high_resolution_url(image_url)
        image_id = _amazon_image_id(image_url)
        if (
            not image_url.startswith("http")
            or _is_video_gallery_entry(entry, image_url)
            or image_url in seen_urls
            or (image_id is not None and image_id in seen_ids)
        ):
            continue
        seen_urls.add(image_url)
        if image_id is not None:
            seen_ids.add(image_id)
        images.append({
            "url": image_url,
            "kind": "image",
            "sourceAsin": source_asin,
            "amazonImageId": image_id,
            "isMain": len(images) == 0,
        })
    return images


def _variation_dimension_order(html: str, known_keys: list[str]) -> list[str]:
    # Amazon's label and value maps can have a different key order than its positional arrays.
    for match in re.finditer(r"""(?:["']dimensions["']\s*:|\bdimensions\s*=)\s*(?=\[)""", html):
        order = _balanced_json_array(html, match.end())
        if (
            order and len(order) == len(known_keys)
            and all(isinstance(key, str) for key in order)
            and set(order) == set(known_keys)
        ):
            return order
    return known_keys


def _extract_dimensions(
    html: str, soup: BeautifulSoup, current_asin: str,
) -> tuple[dict[str, list[str]], dict[str, dict[str, str]], int | None]:
    labels_raw = _extract_json_map(html, "variationDisplayLabels")
    values_raw = _extract_json_map(html, "variationValues")
    display_raw = _extract_json_map(html, "dimensionValuesDisplayData")
    known_keys = list(dict.fromkeys((*labels_raw, *values_raw)))
    dimension_keys = _variation_dimension_order(html, known_keys)
    labels = {key: _clean_text(str(labels_raw.get(key) or key)) for key in dimension_keys}
    values_by_key = {
        key: [_clean_text(str(value)) if value is not None else "" for value in values]
        for key, values in values_raw.items()
        if isinstance(values, list)
    }
    dimensions = {
        labels[key]: [value for value in values_by_key[key] if value]
        for key in dimension_keys if key in values_by_key
    }
    asin_options: dict[str, dict[str, str]] = {}
    for asin, raw_values in display_raw.items():
        if not ASIN_RE.fullmatch(str(asin)) or not isinstance(raw_values, list):
            continue
        asin_options[str(asin).upper()] = {
            labels[key]: value
            for key, raw_value in zip(dimension_keys, raw_values)
            if raw_value is not None and (value := _clean_text(str(raw_value)))
        }
    dimension_map = _extract_json_map(html, "dimensionToAsinMap")
    indexed_options: dict[str, dict[str, str]] = {}
    for raw_combination, asin_value in dimension_map.items():
        raw_asin = asin_value.get("asin") if isinstance(asin_value, dict) else asin_value
        asin = str(raw_asin or "").upper()
        if not ASIN_RE.fullmatch(asin):
            continue
        asin_options.setdefault(asin, {})
        if not re.fullmatch(r"[0-9]{1,9}(?:_[0-9]{1,9})*", raw_combination):
            continue
        indexes = [int(value) for value in raw_combination.split("_")]
        options = {
            labels[key]: values[index]
            for key, index in zip(dimension_keys, indexes)
            if (values := values_by_key.get(key)) and index < len(values) and values[index]
        }
        asin_options[asin] = {**options, **asin_options[asin]}
        if len(options) == len(indexes) == len(dimension_keys):
            indexed_options[asin] = options
    variant_selectors = (
        "#twister [data-asin]",
        "[id^='variation_'] [data-asin]",
        "[id^='inline-twister-row-'] [data-asin]",
        "#native_dropdown_selected_size_name [data-asin]",
    )
    for element in soup.select(", ".join(variant_selectors)):
        asin = str(element.get("data-asin") or "").upper()
        if not ASIN_RE.fullmatch(asin):
            continue
        asin_options.setdefault(asin, {})
    asin_options.setdefault(current_asin, {})
    for options in asin_options.values():
        for label, value in options.items():
            bucket = dimensions.setdefault(label, [])
            if value.casefold() not in {existing.casefold() for existing in bucket}:
                bucket.append(value)
    # A complete map describes only the combinations Amazon offers, even when option lists overlap sparsely.
    has_complete_map = (
        bool(indexed_options)
        and len(indexed_options) == len(dimension_map)
        and indexed_options == asin_options
        and all(
            {options.get(label) for options in indexed_options.values()} == set(values)
            for label, values in dimensions.items()
        )
    )
    return dimensions, asin_options, len(indexed_options) if has_complete_map else None


def _expected_variant_count(
    dimensions: dict[str, list[str]], discovered_count: int, declared_count: int | None,
) -> int:
    if declared_count == discovered_count:
        return discovered_count
    return max(discovered_count, prod(max(1, len(values)) for values in dimensions.values()))


def parse_product_html(html: str, requested_asin: str, url: str, *, expected_zip: str | None = None) -> dict[str, Any]:
    soup = BeautifulSoup(html, "html.parser")
    canonical_asin = requested_asin
    asin_input = soup.select_one("#ASIN")
    if asin_input and ASIN_RE.fullmatch(str(asin_input.get("value") or "")):
        canonical_asin = str(asin_input.get("value")).upper()
    title_element = soup.select_one("#productTitle") or soup.select_one("h1")
    title = _clean_text(title_element.get_text(" ") if title_element else "")
    if not title:
        raise ValueError("Amazon HTML does not contain a product title.")
    bullet_nodes = soup.select("#feature-bullets li span.a-list-item, #productFactsDesktopExpander li")
    bullets = list(dict.fromkeys(_clean_text(element.get_text(" ")) for element in bullet_nodes))
    bullets = [bullet for bullet in bullets if bullet]
    description_element = soup.select_one("#productDescription, #aplus_feature_div, #aplus")
    description = _clean_text(description_element.get_text(" ")) if description_element else None
    if not description and bullets:
        description = " ".join(bullets)
    categories = [_clean_text(element.get_text(" ")) for element in soup.select("#wayfinding-breadcrumbs_container a")]
    categories = [category for category in categories if category]
    product_details: dict[str, str] = {}
    for row in soup.select("#productDetails_techSpec_section_1 tr, #productDetails_detailBullets_sections1 tr"):
        heading = row.select_one("th")
        value = row.select_one("td")
        if heading and value:
            product_details[_clean_text(heading.get_text(" "))] = _clean_text(value.get_text(" "))
    for item in soup.select("#detailBullets_feature_div li"):
        text = _clean_text(item.get_text(" "))
        if ":" in text:
            key, value = text.split(":", 1)
            if _clean_text(key) and _clean_text(value):
                product_details.setdefault(_clean_text(key), _clean_text(value))
    price = _money(selling_price_text(soup))
    product_unavailable = product_is_unavailable(soup, html)
    reported_zip = delivery_zip(soup)
    if expected_zip and reported_zip and expected_zip != reported_zip:
        price, product_unavailable = None, False
    if product_unavailable:
        price = None  # Ignore any price extracted from unrelated recommendation cards.
        product_unavailable = bool(asin_input and str(asin_input.get("value", "")).upper() == requested_asin)
    images = _extract_high_resolution_images(html, canonical_asin)
    if not images:
        seen_ids: set[str] = set()
        seen_urls: set[str] = set()
        for element in soup.select("#landingImage, #altImages img, img[data-old-hires]"):
            if element.find_parent(class_=re.compile(r"video", re.I)) is not None:
                continue
            image_url = str(element.get("data-old-hires") or element.get("data-a-dynamic-image") or element.get("src") or "")
            if image_url.startswith("{"):
                try:
                    dynamic = json.loads(image_url)
                    image_url = next(iter(dynamic), "")
                except json.JSONDecodeError:
                    image_url = ""
            image_url = image_url.strip()
            image_url = _amazon_high_resolution_url(image_url)
            image_id = _amazon_image_id(image_url)
            if (
                image_url.startswith("http")
                and not _is_video_gallery_entry({}, image_url)
                and image_url not in seen_urls
                and (image_id is None or image_id not in seen_ids)
            ):
                seen_urls.add(image_url)
                if image_id is not None:
                    seen_ids.add(image_id)
                images.append({
                    "url": image_url,
                    "kind": "image",
                    "sourceAsin": canonical_asin,
                    "amazonImageId": image_id,
                    "isMain": len(images) == 0,
                })
    dimensions, asin_options, declared_variant_count = _extract_dimensions(html, soup, canonical_asin)
    customization_raw, customization_warnings, customization_form_url = _extract_customization(html, soup=soup, asin=canonical_asin)
    purchase_state = None
    if not (customization_raw or customization_form_url or customization_warnings):
        if has_standard_purchase(soup):
            purchase_state = "standard"
        elif (soup.find("input", attrs={"name": "customizers", "type": "hidden"}) is not None
              or soup.find(id=BUY_BOX_IDS, attrs={"aria-busy": "true"}) is not None):
            purchase_state = "unconfirmed"
    return {
        "asin": canonical_asin, "parentAsin": _extract_parent_asin(html, canonical_asin),
        "url": f"https://www.amazon.com/dp/{canonical_asin}", "requestedUrl": url,
        "title": title, "description": description, "bulletPoints": bullets,
        "categories": categories, "productDetails": product_details,
        "price": price, "productUnavailable": product_unavailable,
        "hasBuyingOptions": price is None and has_buying_options(soup), "deliveryZip": reported_zip,
        "media": images, "dimensions": dimensions, "asinOptions": asin_options,
        "declaredVariantCount": declared_variant_count,
        "customizationRaw": customization_raw, "customizationWarnings": customization_warnings,
        "customizationFormUrl": customization_form_url,
        "purchaseState": purchase_state,
    }


class HttpFetcher:
    def __init__(
        self,
        *,
        zip_code: str = "90001",
        retries: int = 3,
        assignments: list[ProxyAssignment] | None = None,
        cancel_event: threading.Event | None = None,
        dns_timeout: float = 10,
        connect_timeout: float = 15,
        response_timeout: float = 90,
        access_gate: AmazonAccessGate | None = None,
        operator_verification: bool = False,
    ) -> None:
        self.zip_code = zip_code
        self.retries = retries
        self.assignments = assignments or [ProxyAssignment(index=0, name="profile-1")]
        self._lock = threading.Lock()
        self._session_cookies: dict[int, str] = {}
        self._session_failures: dict[int, float] = {}
        self._us_profile_applied: dict[int, bool] = {}
        self._blocked_until: dict[int, float] = {}
        self._blocked_failures: dict[int, FetchFailure] = {}
        self._assignment_slots = {
            assignment.index: threading.BoundedSemaphore(1)
            for assignment in self.assignments
        }
        self._thread_diagnostics = threading.local()
        self.cancel_event = cancel_event
        self.dns_timeout = dns_timeout
        self.connect_timeout = connect_timeout
        self.response_timeout = response_timeout
        self.access_gate = access_gate or AmazonAccessGate()
        self.operator_verification = operator_verification

    def _check_cancelled(self) -> None:
        if self.cancel_event is not None and self.cancel_event.is_set():
            raise InterruptedError("HTTP fetch was cancelled.")

    def _read_response(
        self,
        opener: urllib.request.OpenerDirector,
        request: urllib.request.Request,
        *,
        timeout: float,
    ) -> tuple[bytes, int | None]:
        """Enforce a total response budget, including a continuously trickling body."""
        abandoned = threading.Event()
        sockets: list[Any] = []
        def abandon() -> None:
            abandoned.set()
            for connection in sockets:
                try:
                    connection.shutdown(2)
                except OSError:
                    pass
        def read() -> tuple[bytes, int | None]:
            try:
                self.access_gate.check()
                with opener.open(request, timeout=remaining_seconds(timeout)) as response:
                    if is_amazon_checkpoint(getattr(response, "url", None)):
                        raise AmazonAccessCooldown.from_headers(response.headers, getattr(response, "status", None))
                    connection = getattr(getattr(getattr(response, "fp", None), "raw", None), "_sock", None)
                    if connection is not None:
                        sockets.append(connection)
                        connection.settimeout(remaining_seconds(timeout))
                    if abandoned.is_set():
                        raise InterruptedError("HTTP response abandoned.")
                    body = response.read()
                    status = getattr(response, "status", None)
                    headers = getattr(response, "headers", {})
                    if headers and headers.get("Retry-After"):
                        failure = response_failure(status, body.decode("utf-8", errors="replace"), headers)
                        if failure is not None:
                            raise failure
                    return body, status
            except urllib.error.HTTPError as error:
                try:
                    connection = getattr(getattr(getattr(error, "fp", None), "raw", None), "_sock", None)
                    if connection is not None:
                        sockets.append(connection)
                    prefix = error.read(512 * 1024)
                    body = prefix.decode("utf-8", errors="replace")
                    failure = response_failure(error.code, body, error.headers, url=error.url)
                    if failure is not None:
                        raise failure from error
                    return prefix + error.read(), error.code
                finally:
                    error.close()
            except urllib.error.URLError as error:
                if isinstance(error.reason, CrawlTimeout):
                    raise error.reason
                raise
        with timeout_scope("http_response", timeout):
            started = time.monotonic()
            try:
                return wait_blocking(read, cancel_event=self.cancel_event, abandon=abandon)
            except CrawlTimeout:
                raise
            except urllib.error.URLError as error:
                if isinstance(error.reason, TimeoutError):
                    raise CrawlTimeout("http_response", started=started) from error
                raise
            except TimeoutError as error:
                raise CrawlTimeout("http_response", started=started) from error

    def _wait_before_retry(self, seconds: float) -> None:
        seconds = remaining_seconds(seconds)
        if self.cancel_event is not None:
            if self.cancel_event.wait(seconds):
                self._check_cancelled()
            return
        time.sleep(seconds)
        check_deadline()

    def last_diagnostics(self) -> list[dict[str, Any]]:
        return deepcopy(getattr(self._thread_diagnostics, "attempts", []))

    def _available_assignments(self) -> list[ProxyAssignment]:
        with self._lock:
            now = time.monotonic()
            return [
                assignment
                for assignment in self.assignments
                if self._blocked_until.get(assignment.index, 0) <= now
            ]

    def _block_assignment(self, assignment: ProxyAssignment, seconds: float = 300, failure: FetchFailure | None = None) -> None:
        with self._lock:
            self._blocked_until[assignment.index] = time.monotonic() + seconds
            if failure is not None:
                self._blocked_failures[assignment.index] = failure

    def _opener(self, assignment: ProxyAssignment, cookie_jar: http.cookiejar.CookieJar | None = None) -> urllib.request.OpenerDirector:
        handlers: list[Any] = [BoundedHTTPHandler(self.dns_timeout, self.connect_timeout), BoundedHTTPSHandler(self.dns_timeout, self.connect_timeout)]
        proxy_url = assignment.urllib_url()
        if proxy_url:
            handlers.append(urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}))
        else:
            # An explicit empty handler prevents HTTP_PROXY/HTTPS_PROXY from
            # silently turning the primary "direct" route into another proxy.
            handlers.append(urllib.request.ProxyHandler({}))
        if cookie_jar is not None:
            handlers.append(urllib.request.HTTPCookieProcessor(cookie_jar))
        return urllib.request.build_opener(*handlers)

    def _bootstrap_us_cookie(self, assignment: ProxyAssignment) -> str:
        with acquire_slot(self._lock, self.cancel_event):
            cached = self._session_cookies.get(assignment.index)
            if cached:
                return cached
            failed_at = self._session_failures.get(assignment.index)
            if failed_at and time.monotonic() - failed_at < 900:
                return DEFAULT_HEADERS["Cookie"]
            last_error: Exception | None = None
            headers = {key: value for key, value in DEFAULT_HEADERS.items() if key != "Cookie"} | {
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
                "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "none", "Sec-Fetch-User": "?1",
            }
            for attempt in range(3):
                self._check_cancelled()
                jar = http.cookiejar.CookieJar()
                opener = self._opener(assignment, jar)
                try:
                    home_request = urllib.request.Request(f"{AMAZON_ORIGIN}/?language=en_US&currency=USD", headers=headers)
                    home_body, home_status = self._read_response(opener, home_request, timeout=min(12, self.response_timeout))
                    failure = response_failure(home_status, home_body.decode("utf-8", errors="replace"))
                    if failure is not None:
                        raise failure
                    payload = urllib.parse.urlencode({
                        "locationType": "LOCATION_INPUT", "zipCode": self.zip_code, "storeContext": "generic",
                        "deviceType": "web", "pageType": "Gateway", "actionSource": "glow",
                    }).encode("utf-8")
                    location_headers = headers | {
                        "Accept": "application/json, text/javascript, */*; q=0.01",
                        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                        "Origin": AMAZON_ORIGIN, "Referer": f"{AMAZON_ORIGIN}/", "X-Requested-With": "XMLHttpRequest",
                    }
                    request = urllib.request.Request(f"{AMAZON_ORIGIN}/gp/delivery/ajax/address-change.html", data=payload, headers=location_headers)
                    response_body, response_status = self._read_response(opener, request, timeout=min(12, self.response_timeout))
                    failure = response_failure(response_status, response_body.decode("utf-8", errors="replace"))
                    if failure is not None:
                        raise failure
                    result = json.loads(response_body.decode("utf-8", errors="replace"))
                    if not result.get("isAddressUpdated") and not result.get("successful"):
                        raise RuntimeError(f"Amazon rejected US ZIP {self.zip_code}: {result}")
                    cookies = {cookie.name: cookie.value for cookie in jar if cookie.name not in {"i18n-prefs", "lc-main", "sp-cdn"}}
                    cookies.update({"i18n-prefs": "USD", "lc-main": "en_US"})
                    cookie_header = "; ".join(f"{name}={value}" for name, value in cookies.items())
                    self._session_cookies[assignment.index] = cookie_header
                    self._us_profile_applied[assignment.index] = True
                    self._session_failures.pop(assignment.index, None)
                    return cookie_header
                except Exception as error:
                    if isinstance(error, (CrawlTimeout, FetchFailure, InterruptedError)):
                        raise
                    last_error = error
                    self._wait_before_retry(retry_delay(attempt + 1, base=0.7))
            self._session_failures[assignment.index] = time.monotonic()
            self._us_profile_applied[assignment.index] = False
            return DEFAULT_HEADERS["Cookie"]

    @staticmethod
    def _candidate_urls(url: str) -> list[str]:
        canonical = force_us_profile_url(url)
        parsed = urllib.parse.urlsplit(canonical)
        query = dict(urllib.parse.parse_qsl(parsed.query, keep_blank_values=True))
        query.update({"th": "1", "psc": "1", "language": "en_US", "currency": "USD"})
        with_selection = urllib.parse.urlunsplit(parsed._replace(query=urllib.parse.urlencode(query)))
        product_path = canonical.replace("/dp/", "/gp/product/")
        return [canonical, with_selection, force_us_profile_url(product_path)]

    def fetch(self, url: str) -> tuple[str, int]:
        self._check_cancelled()
        self.access_gate.check()
        error: Exception | None = None
        candidates = self._candidate_urls(url)
        diagnostics: list[dict[str, Any]] = []
        available_assignments = self._available_assignments()
        if not available_assignments:
            with self._lock:
                rate_failures = [failure for index, failure in self._blocked_failures.items()
                                 if self._blocked_until.get(index, 0) > time.monotonic() and failure.reason in {"http_429", "http_503"}]
            if rate_failures:
                raise rate_failures[0]
            error = RuntimeError("All HTTP network routes are temporarily cooling down.")
            diagnostics.append({
                "attempt": 1,
                "outcome": "all_profiles_cooling_down",
                "error": "All HTTP network routes are temporarily cooling down after CAPTCHA or location failures.",
                "durationMs": 0,
            })
            self._thread_diagnostics.attempts = diagnostics
            raise HttpFetchError(f"HTTP fetch failed after 1 network attempt: {error}", diagnostics)
        route_assignments = (
            available_assignments
            if len(available_assignments) > 1
            else available_assignments * self.retries
        )
        for attempt, assignment in enumerate(route_assignments, start=1):
            self._check_cancelled()
            if assignment not in self._available_assignments():
                continue
            candidate = candidates[(attempt - 1) % len(candidates)]
            started = time.monotonic()
            trace: dict[str, Any] = {
                "attempt": attempt,
                "profile": assignment.name,
                "proxyEnabled": assignment.is_enabled,
                "amazonZip": self.zip_code,
                "candidate": attempt - 1 if attempt <= len(candidates) else (attempt - 1) % len(candidates),
            }
            slot = acquire_slot(self._assignment_slots[assignment.index], self.cancel_event) if assignment.is_enabled else contextlib.nullcontext()
            with transport_context(attempt=attempt, route="proxy" if assignment.is_enabled else "direct", profile=assignment.name), slot, observe_attempt(
                "http_attempt", stage=trace_fields().get("stage", "page"), attempt=attempt,
                route="proxy" if assignment.is_enabled else "direct", profile=assignment.name,
            ) as attempt_event:
                try:
                    self.access_gate.check()
                    cookie_header = self._bootstrap_us_cookie(assignment)
                    trace["usProfileApplied"] = self._us_profile_applied.get(assignment.index) is True
                    if self._us_profile_applied.get(assignment.index) is not True:
                        raise RuntimeError(
                            f"HTTP could not confirm Amazon US delivery ZIP {self.zip_code} for this profile."
                        )
                    request = urllib.request.Request(candidate, headers={**DEFAULT_HEADERS, "Cookie": cookie_header})
                    response_body, response_status = self._read_response(
                        self._opener(assignment),
                        request,
                        timeout=self.response_timeout,
                    )
                    body = response_body.decode("utf-8", errors="replace")
                    trace["httpStatus"] = response_status
                    page_failure = response_failure(response_status, body)
                    if page_failure and page_failure.reason == "captcha":
                        mark_captcha()
                        raise captcha_skip_failure(response_status)
                    if page_failure is not None:
                        raise page_failure
                    if html_is_location_blocked(body):
                        raise RuntimeError(f"Amazon offer is blocked outside US ZIP {self.zip_code}.")
                    has_product_document = bool(re.search(r'id=["\'](?:productTitle|ppd|dp-container)["\']', body, re.I))
                    has_customize_document = "gc-widget" in body or "sellerConfigComponents" in body
                    if len(body) < 5_000 or not (has_product_document or has_customize_document):
                        raise RuntimeError("Amazon response does not contain a usable product document.")
                    trace.update({"outcome": "success", "htmlBytes": len(body)})
                    diagnostics.append(trace)
                    self._thread_diagnostics.attempts = diagnostics
                    return body, attempt
                except (urllib.error.URLError, TimeoutError, RuntimeError) as caught:
                    check_deadline()
                    if isinstance(caught, FetchFailure) and caught.reason == "captcha":
                        caught = captcha_skip_failure(caught.http_status)
                    if self.operator_verification and isinstance(caught, FetchFailure) and (
                        caught.reason == "captcha_skipped" or isinstance(caught, AmazonAccessCooldown) and caught.manual_allowed
                    ):
                        caught = OperatorVerificationRequired(assignment.name if assignment.is_enabled else None)
                    error = caught
                    message = _exception_message(caught)
                    outcome = "captcha" if "captcha" in message.casefold() else (
                        "location" if "zip" in message.casefold() or "location" in message.casefold() else "error"
                    )
                    if outcome in {"captcha", "location"} and not (isinstance(caught, FetchFailure) and caught.reason == "captcha_skipped"):
                        self._block_assignment(assignment)
                    if isinstance(caught, FetchFailure):
                        if isinstance(caught, AmazonAccessCooldown):
                            self.access_gate.observe(caught)
                        trace["httpStatus"] = caught.http_status
                        if caught.reason in {"http_429", "http_503"}:
                            self._block_assignment(assignment, retry_delay(attempt, retry_after=caught.delay), caught)
                    trace.update({"outcome": outcome, "error": message})
                    attempt_event.update(result=outcome, error=message, httpStatus=trace.get("httpStatus"))
                    if isinstance(caught, CrawlTimeout):
                        trace.update(caught.details)
                finally:
                    trace["durationMs"] = round((time.monotonic() - started) * 1000)
                    trace.update(trace_fields())
            diagnostics.append(trace)
            self._thread_diagnostics.attempts = diagnostics
            if isinstance(error, FetchFailure) and (not error.retryable or error.reason in {"not_found_unverified", "access_cooldown"}):
                break  # Confirm once in the browser instead of rotating HTTP routes.
            if attempt < len(route_assignments) and any(candidate in self._available_assignments() for candidate in route_assignments[attempt:]):
                self._wait_before_retry(retry_delay(attempt, retry_after=error.delay if isinstance(error, FetchFailure) and error.reason in {"http_429", "http_503"} else 0))
        if isinstance(error, (CrawlTimeout, FetchFailure)):
            if isinstance(error, FetchFailure):
                setattr(error, "diagnostics", diagnostics)
            raise error
        raise HttpFetchError(f"HTTP fetch failed after {len(diagnostics)} network attempts: {error}", diagnostics)


ProgressCallback = Callable[[dict[str, Any]], None]
InputCompletionCallback = Callable[[dict[str, Any]], None]


class HttpFetchError(RuntimeError):
    def __init__(self, message: str, diagnostics: list[dict[str, Any]]) -> None:
        super().__init__(message)
        self.diagnostics = diagnostics


class CrawlFetchError(RuntimeError):
    def __init__(self, message: str, diagnostics: dict[str, Any]) -> None:
        super().__init__(message)
        self.diagnostics = diagnostics


class OfferVerificationError(CrawlFetchError):
    """An individual variant exhausted its price verification for this crawl."""


def excluded_offer(variant: dict[str, Any]) -> bool:
    return bool(variant.get("productUnavailable") or variant.get("productNotFound")
                or variant.get("productAccessBlocked") or variant.get("offerUnverified")
                or variant.get("accessDeferredUntil") or variant.get("accessRecheckExhausted"))


class CachedCrawlFailure(RuntimeError):
    def __init__(self, failure: dict[str, Any]) -> None:
        super().__init__("Bỏ qua: Amazon hiện không bán sản phẩm này (Currently unavailable)." if failure.get("reason") == "product_unavailable"
                         else "Bỏ qua: trang sản phẩm Amazon không tồn tại ở lần kiểm tra gần nhất; có thể kiểm tra lại sau." if failure.get("reason") == "not_found"
                         else f"Amazon crawl is cooling down: {failure['reason']} until {failure['retryAfter']}.")
        self.failure = failure


class PartialCrawlError(RuntimeError):
    def __init__(
        self, products: list[dict[str, Any]], retry_after: str | None,
        *, retryable: bool, reason: str, code: str, asin_status: dict[str, list[str]], timeout_details: dict[str, Any] | None = None,
        offer_warnings: list[str] | None = None,
    ) -> None:
        message = {
            "ACCESS_BLOCKED": (f"Tạm hoãn {len(asin_status.get('deferredAccessAsins', []))} biến thể. Máy sẽ kiểm tra lại khi có thể truy cập Amazon."
                               if retryable else f"Sau lần kiểm tra lại, máy vẫn chưa đọc được {len(asin_status.get('unresolvedAccessAsins', []))} biến thể trên Amazon. Có thể thử lại thủ công sau."),
            "CAPTCHA_SKIPPED": "Đã bỏ qua ASIN cần xác minh CAPTCHA trong lượt này; các sản phẩm đủ dữ liệu vẫn được giữ lại.",
            "PRODUCT_UNAVAILABLE": "Đã bỏ qua ASIN chưa có lựa chọn mua phù hợp. Các sản phẩm đủ dữ liệu vẫn được bàn giao.",
            "PARSER_ERROR": "Amazon HTML parser could not read a child product; check for HTML changes.",
            "NOT_FOUND": "Đã bỏ qua ASIN không tồn tại trên Amazon; các sản phẩm đủ dữ liệu vẫn được giữ lại.",
        }.get(code, "Amazon family has missing variant or media data.")
        if reason == "customization_incomplete" and asin_status["failedAsins"]:
            message = "Cần kiểm tra form Customize cho ASIN " + ", ".join(asin_status["failedAsins"]) + "."
        if offer_warnings:
            offer_message = "Chưa xác minh được giá mua của " + ", ".join(offer_warnings) + "."
            message = offer_message if reason == "offer_unverified" else f"{message} {offer_message}"
        conflicts = [str((product.get("splitContext") or {}).get("value") or product["asin"]) for product in products
                     if any(str(warning).startswith(CUSTOMIZATION_CONFLICT_WARNING) for warning in product.get("warnings", []))]
        if conflicts:
            names = ", ".join(conflicts[:3]) + (", …" if len(conflicts) > 3 else "")
            note = f"Giữ lại {len(conflicts)} mẫu vì form Customize khác nhau giữa các biến thể ({names})."
            message = note if reason == "customization_incomplete" and not asin_status["failedAsins"] else f"{note} {message}"
        super().__init__(message)
        self.products = products
        self.retry_after = retry_after
        self.retryable = retryable
        self.reason = reason
        self.code = code
        self.asin_status = asin_status
        self.timeout_details = timeout_details or {}


def classify_crawl_failure(error: Exception) -> dict[str, Any]:
    if isinstance(error, PlaywrightUnavailable):
        return {"status": "config_invalid", "reason": "config_invalid", "retryable": False, "retryAfterSeconds": 0}
    if isinstance(error, OfferVerificationError):
        return {"status": "parser_error", "reason": "offer_unverified", "retryable": False, "retryAfterSeconds": 0}
    if isinstance(error, FetchFailure):
        return error.policy()
    if isinstance(error, CrawlTimeout):
        captcha = error.details["stage"] == "captcha"
        return {"status": "temporarily_blocked" if captcha else "network_error", "reason": "captcha" if captcha else "timeout", "retryable": error.details["isRetryable"], "retryAfterSeconds": 120 if captcha else 30, **error.details}
    if isinstance(error, CachedCrawlFailure):
        failure = error.failure
        return {**failure, "retryable": failure.get("isRetryable", failure.get("retryable", failure["status"] in {"temporarily_blocked", "network_error"}))}
    if isinstance(error, urllib.error.HTTPError):
        return response_failure(error.code, "", error.headers).policy()
    message = str(error).casefold()
    diagnostics = getattr(error, "diagnostics", {})
    if isinstance(diagnostics, dict):
        traces = diagnostics.get("fetchTrace", {})
        browser_trace = traces.get("playwright", []) if isinstance(traces, dict) else []
    elif isinstance(diagnostics, list):
        browser_trace = diagnostics
    else:
        browser_trace = []
    has_captcha = isinstance(error, CaptchaTimeout) or "captcha" in message or "bot-check" in message or any(
        isinstance(attempt, dict) and attempt.get("outcome") == "captcha" for attempt in browser_trace
    )
    if has_captcha:
        return {"status": "temporarily_blocked", "reason": "captcha", "retryable": True, "retryAfterSeconds": 120}
    if "http error 404" in message or "product not found" in message:
        return {"status": "network_error", "reason": "not_found_unverified", "retryable": True, "retryAfterSeconds": 30}
    if "does not contain a product title" in message or "does not contain a usable product document" in message:
        return {"status": "parser_error", "reason": "html_changed", "retryable": False, "retryAfterSeconds": 600}
    if "no selling price" in message or isinstance(error, (HttpFetchError, CrawlFetchError, TimeoutError, urllib.error.URLError, ConnectionError)):
        return {"status": "network_error", "reason": "network_error", "retryable": True, "retryAfterSeconds": 30}
    return {"status": "parser_error", "reason": "unexpected_crawler_error", "retryable": False, "retryAfterSeconds": 600}


def effective_product_threads(input_count: int, settings: CrawlSettings) -> int:
    return min(input_count or 1, max(settings.product_threads, settings.browser_profiles))


class AmazonCrawler:
    def __init__(self, *, root: Path, settings: CrawlSettings, progress: ProgressCallback | None = None, cancel_event: threading.Event | None = None, fetcher: HttpFetcher | None = None, browser_pool: PlaywrightPool | None = None, proxy_config_path: Path | None = None) -> None:
        self.root = root
        self.settings = settings
        self.progress = progress or (lambda _: None)
        self._progress_lock = threading.Lock()
        self._progress_items: dict[str, dict[str, Any]] = {}
        self._progress_completed = 0
        self._progress_total = 0
        self._progress_phase = "queued"
        self._progress_message = "Đang chờ xử lý."
        self._browser_pool_state: dict[str, Any] = {
            "directProfiles": settings.browser_profiles,
            "proxyProfiles": 0,
            "tabsPerProfile": settings.browser_tabs,
            "directActive": 0,
            "proxyActive": 0,
            "directQueued": 0,
            "proxyQueued": 0,
        }
        self.cancel_event = cancel_event or threading.Event()
        proxy_assignments, self.proxy_warnings = resolve_proxy_assignments(
            root,
            settings.browser_profiles,
            config_path=proxy_config_path,
        )
        access_gate = AmazonAccessGate()
        self.fetcher = fetcher or HttpFetcher(
            zip_code=settings.amazon_zip,
            assignments=proxy_assignments,
            cancel_event=self.cancel_event,
            dns_timeout=settings.dns_timeout_seconds,
            connect_timeout=settings.connect_timeout_seconds,
            response_timeout=settings.http_response_timeout_seconds,
            access_gate=access_gate,
            operator_verification=not settings.headless,
        )
        self._http_slots = threading.BoundedSemaphore(settings.urllib_threads)
        # Family workers share the same browser/proxy capacity across all inputs.
        self._variant_fetch_slots = threading.BoundedSemaphore(
            min(settings.variant_threads, settings.browser_profiles, settings.urllib_threads)
        )
        self.cache = RawFamilyCache(root / ".runtime" / "cache")
        self.browser_pool = browser_pool or PlaywrightPool(
            profile_root=root / ".runtime" / "browser-profiles", profiles=settings.browser_profiles,
            tabs_per_profile=settings.browser_tabs, headless=settings.headless,
            captcha_timeout=settings.captcha_timeout_seconds, zip_code=settings.amazon_zip,
            proxy_assignments=proxy_assignments,
            on_captcha=self._captcha_progress,
            on_verified=lambda url: self._captcha_progress(url, verified=True),
            on_activity=self._browser_activity,
            navigation_timeout=settings.navigation_timeout_seconds,
            selector_timeout=settings.selector_timeout_seconds,
            customization_timeout=settings.customization_timeout_seconds,
            access_gate=access_gate,
        )
        self._browser_pool_state["directProfiles"] = int(
            getattr(self.browser_pool, "profiles", settings.browser_profiles)
        )
        self._browser_pool_state["proxyProfiles"] = len(
            getattr(self.browser_pool, "proxy_profile_indices", [])
        )

    def _initialize_progress(self, normalized_inputs: list[NormalizedInput]) -> None:
        with self._progress_lock:
            self._progress_completed = 0
            self._progress_total = len(normalized_inputs)
            self._progress_items = {
                normalized.source: {
                    "source": normalized.source,
                    "asin": normalized.asin,
                    "phase": "queued",
                    "status": "queued",
                    "message": "Đang chờ xử lý.",
                    "variantCompleted": 0,
                    "variantTotal": 0,
                    "activeVariants": [],
                }
                for normalized in normalized_inputs
            }

    def _report_progress(
        self,
        *,
        phase: str,
        message: str,
        source: str | None = None,
        item_updates: dict[str, Any] | None = None,
        completed: int | None = None,
        total: int | None = None,
        job_status: str | None = None,
    ) -> None:
        with self._progress_lock:
            self._progress_phase = phase
            self._progress_message = message
            if completed is not None:
                self._progress_completed = completed
            if total is not None:
                self._progress_total = total
            if source is not None:
                item = self._progress_items.setdefault(source, {
                    "source": source,
                    "asin": "",
                    "phase": phase,
                    "status": "running",
                    "message": message,
                    "variantCompleted": 0,
                    "variantTotal": 0,
                    "activeVariants": [],
                })
                item.update({"phase": phase, "message": message})
                if item_updates:
                    item.update(deepcopy(item_updates))
            payload = {
                "phase": phase,
                "completed": self._progress_completed,
                "total": self._progress_total,
                "message": message,
                "items": deepcopy(list(self._progress_items.values())),
                "browserPool": deepcopy(self._browser_pool_state),
            }
            if source is not None:
                payload["source"] = source
            if job_status is not None:
                payload["status"] = job_status
        self.progress(payload)

    def _browser_activity(self, activity: dict[str, Any]) -> None:
        url = str(activity.pop("url", ""))
        match = ASIN_RE.search(url)
        requested_asin = match.group(1).upper() if match else None
        source: str | None = None
        item_updates: dict[str, Any] | None = None
        with self._progress_lock:
            self._browser_pool_state.update(deepcopy(activity))
            if requested_asin:
                source = next((
                    item_source
                    for item_source, item in self._progress_items.items()
                    if item.get("asin") == requested_asin or item.get("currentAsin") == requested_asin
                ), None)
            if source and activity.get("networkRoute"):
                item_updates = {
                    "networkRoute": activity.get("networkRoute"),
                    "browserProfile": activity.get("browserProfile"),
                }
            phase = self._progress_phase
            message = self._progress_message
        self._report_progress(
            phase=phase,
            message=message,
            source=source,
            item_updates=item_updates,
        )

    def _captcha_progress(self, url: str, *, verified: bool = False) -> None:
        match = ASIN_RE.search(url)
        requested_asin = match.group(1).upper() if match else trace_fields().get("asin")
        source: str | None = None
        if requested_asin:
            with self._progress_lock:
                source = next((
                    item_source
                    for item_source, item in self._progress_items.items()
                    if item.get("asin") == requested_asin or item.get("currentAsin") == requested_asin
                    or any(row.get("asin") == requested_asin for row in item.get("activeVariants", []))
                ), None)
        self._report_progress(
            phase="product" if verified else "captcha",
            message=(f"Đã qua bước xác minh. Đang đọc tiếp {requested_asin or 'trang Amazon'}." if verified else
                     f"Amazon yêu cầu xác minh {requested_asin or ''}. Hãy hoàn tất trong trình duyệt đang mở trên máy Agent."),
            source=source,
            item_updates={"status": "running"} if source else None,
            job_status="running" if verified else "waiting_captcha",
        )

    def _check_cancelled(self) -> None:
        check_deadline()
        if self.cancel_event.is_set():
            raise InterruptedError("Crawler job was cancelled.")

    def _page_signals(self, parsed: dict[str, Any]) -> dict[str, Any]:
        return {
            "returnedAsin": parsed.get("asin"),
            "amazonZip": self.settings.amazon_zip,
            "hasPrice": parsed.get("price") is not None,
            "hasCustomizeSignal": bool(
                parsed.get("customizationRaw") is not None
                or parsed.get("customizationFormUrl")
                or parsed.get("customizationWarnings")
            ),
            "mediaCount": len(parsed.get("media") or []),
        }

    def _read_amazon_document(self, url: str, *, form: bool = False) -> tuple[str, int, bool]:
        try:
            with acquire_slot(self._http_slots, self.cancel_event):
                html, attempts = self.fetcher.fetch(url)
                return html, attempts, False
        except OperatorVerificationRequired as error:
            if self.settings.headless:
                raise
            html = self.browser_pool.fetch_for_verification(url, proxy_name=error.proxy_name,
                                                           form=form, cancel_event=self.cancel_event)
            return html, max(1, len(getattr(error, "diagnostics", []))) + 1, True

    @observed_stage("page", event="page_fetch")
    def _fetch_parsed(
        self,
        normalized: NormalizedInput,
        *,
        require_price: bool = True,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        attempts = 0
        captcha = False
        location_fallback = False
        offered_by_sellers = False
        http_trace: list[dict[str, Any]] = []
        playwright_trace: list[dict[str, Any]] = []
        try:
            html, attempts, captcha = self._read_amazon_document(normalized.canonical_url)
            read_http_trace = getattr(self.fetcher, "last_diagnostics", None)
            if callable(read_http_trace):
                http_trace = read_http_trace()
            parsed = parse_product_html(html, normalized.asin, normalized.canonical_url, expected_zip=self.settings.amazon_zip)
            if not http_trace:
                http_trace = [{"attempt": attempts, "outcome": "success"}]
            read_browser_trace = getattr(self.browser_pool, "last_diagnostics", None)
            if captcha:
                playwright_trace = read_browser_trace() if callable(read_browser_trace) else []
                if not playwright_trace:
                    playwright_trace = [{"outcome": "success"}]
            page_trace = playwright_trace[-1] if captcha else http_trace[-1]
            page_trace.update(self._page_signals(parsed))
            if require_price and parsed.get("productUnavailable") and parsed["asin"] == normalized.asin:
                raise unavailable_product_error(normalized.asin)
            if require_price and parsed.get("price") is None:
                page_trace.update({"outcome": "incomplete", "reason": "selling_price_missing"})
                offered_by_sellers = parsed["hasBuyingOptions"]
                raise OfferUnconfirmed(f"Amazon returned no selling price for {normalized.asin} at US ZIP {self.settings.amazon_zip}.")
            return parsed, {
                "fetchMode": "playwright" if captcha else "http", "attempts": attempts, "captchaEncountered": captcha,
                "locationFallbackUsed": False, "amazonZip": self.settings.amazon_zip,
                "usProfileApplied": True, "matrixSwept": False, "cacheHit": False,
                "fetchTrace": {"http": http_trace, "playwright": playwright_trace},
            }
        except Exception as http_error:
            check_deadline()
            if isinstance(http_error, (InterruptedError, PlaywrightUnavailable, AmazonAccessCooldown)) or (isinstance(http_error, FetchFailure) and not http_error.retryable):
                raise
            if isinstance(http_error, FetchFailure) and http_error.reason in {"http_429", "http_503"}:
                raise  # Browser navigation through the same IP must not bypass Retry-After.
            if not http_trace:
                http_trace = deepcopy(getattr(http_error, "diagnostics", []))
            text = str(http_error).casefold()
            captcha = captcha or "captcha" in text
            location_fallback = not isinstance(http_error, OfferUnconfirmed) and any(marker in text for marker in ("location", "delivery zip", "us zip"))
            checking_offer = require_price and isinstance(http_error, OfferUnconfirmed)
            self._check_cancelled()
            browser_error: Exception | None = None
            proxy_fallback = getattr(self.browser_pool, "fetch_proxy_fallback", None)
            has_proxy_fallback = bool(getattr(self.browser_pool, "proxy_profile_indices", [])) and callable(proxy_fallback)
            parse_attempts = 2 if has_proxy_fallback else min(
                2,
                int(getattr(self.browser_pool, "profiles", self.settings.browser_profiles)),
            )
            if checking_offer:
                # A blank price gets one verification. A failed seller lookup can be retried once.
                parse_attempts = 2 if offered_by_sellers else 1
            if parse_attempts:
                emit_event("playwright_fallback", stage="page", result="running")
            browser_attempt = 0
            while browser_attempt < parse_attempts:
                browser_attempt += 1
                trace: dict[str, Any] = {"attempt": browser_attempt}
                try:
                    seller_offer = None
                    fetch_offer = getattr(self.browser_pool, "fetch_variant_offer", None) if checking_offer else None
                    if callable(fetch_offer):
                        use_proxy = has_proxy_fallback and (browser_attempt > 1 or bool(http_trace and http_trace[-1].get("proxyEnabled")))
                        html, seller_offer = fetch_offer(normalized.canonical_url, prefer_proxy=use_proxy, cancel_event=self.cancel_event)
                    elif browser_attempt > 1 and has_proxy_fallback:
                        html = proxy_fallback(normalized.canonical_url, cancel_event=self.cancel_event)
                    else:
                        html = self.browser_pool.fetch(normalized.canonical_url, cancel_event=self.cancel_event)
                    read_browser_trace = getattr(self.browser_pool, "last_diagnostics", None)
                    if callable(read_browser_trace):
                        trace["profiles"] = read_browser_trace()
                    parsed = parse_product_html(html, normalized.asin, normalized.canonical_url, expected_zip=self.settings.amazon_zip)
                    if seller_offer and parsed["asin"] == normalized.asin:
                        parsed.update(price=_money(seller_offer.price), customizationFormUrl=seller_offer.form_url,
                                      customizationRaw=None, customizationWarnings=[],
                                      purchaseState=None if seller_offer.form_url else "standard", productUnavailable=False)
                        trace.update(priceSource="buying_options", offerShipping=seller_offer.shipping)
                    trace.update(self._page_signals(parsed))
                    if require_price and parsed.get("productUnavailable") and parsed["asin"] == normalized.asin:
                        raise unavailable_product_error(normalized.asin)
                    if require_price and parsed.get("price") is None:
                        if not checking_offer:
                            # Network recovery may reveal a seller drawer for the first time.
                            can_read_drawer = parsed["hasBuyingOptions"] and callable(getattr(self.browser_pool, "fetch_variant_offer", None))
                            parse_attempts = browser_attempt + (2 if can_read_drawer else 0)
                        if parsed.get("deliveryZip") and parsed["deliveryZip"] != self.settings.amazon_zip:
                            raise OfferUnconfirmed("ZIP trên trang sản phẩm khác ZIP đã chọn.")
                        raise OfferUnconfirmed("Trang đã tải nhưng chưa xác minh được giá mua.")
                    trace.update({"outcome": "success", "htmlBytes": len(html)})
                    playwright_trace.append(trace)
                    return parsed, {
                        "fetchMode": "playwright", "attempts": len(http_trace) + browser_attempt,
                        "captchaEncountered": captcha, "locationFallbackUsed": location_fallback,
                        "amazonZip": self.settings.amazon_zip, "usProfileApplied": True,
                        "matrixSwept": False, "cacheHit": False,
                        "fetchTrace": {"http": http_trace, "playwright": playwright_trace},
                    }
                except CaptchaTimeout as caught:
                    browser_error = caught
                    read_browser_trace = getattr(self.browser_pool, "last_diagnostics", None)
                    if callable(read_browser_trace):
                        trace["profiles"] = read_browser_trace()
                    trace.update({"outcome": "captcha", "error": _exception_message(caught)})
                    playwright_trace.append(trace)
                    break
                except Exception as caught:
                    check_deadline()
                    if isinstance(caught, (InterruptedError, PlaywrightUnavailable, AmazonAccessCooldown)) or (isinstance(caught, FetchFailure) and caught.reason == "product_unavailable"):
                        raise
                    checking_offer = checking_offer or isinstance(caught, OfferUnconfirmed)
                    browser_error = caught
                    read_browser_trace = getattr(self.browser_pool, "last_diagnostics", None)
                    if callable(read_browser_trace):
                        trace["profiles"] = read_browser_trace()
                    trace.update({"outcome": "error", "error": _exception_message(caught)})
                    playwright_trace.append(trace)
                    if isinstance(caught, FetchFailure) and (not caught.retryable or caught.reason in {"captcha", "http_429", "http_503"}):
                        break
                    if isinstance(caught, ValueError) and classify_crawl_failure(caught)["status"] == "parser_error":
                        break
                    if isinstance(caught, CrawlTimeout) and caught.details["stage"] in {"captcha", "offer_verification"}:
                        break
            if isinstance(browser_error, FetchFailure) and (not checking_offer or browser_error.reason != "html_changed"):
                raise browser_error
            if isinstance(browser_error, CrawlTimeout) and (not checking_offer or browser_error.details["stage"] in {"job", "family", "asin", "child", "captcha"}):
                raise browser_error
            if isinstance(http_error, CrawlTimeout):
                raise http_error
            diagnostics = {
                "fetchMode": "failed",
                "attempts": len(http_trace) + len(playwright_trace),
                "captchaEncountered": captcha,
                "locationFallbackUsed": location_fallback,
                "amazonZip": self.settings.amazon_zip,
                "usProfileApplied": False,
                "matrixSwept": False,
                "cacheHit": False,
                "fetchTrace": {"http": http_trace, "playwright": playwright_trace},
            }
            if checking_offer:
                reason = str(browser_error) if isinstance(browser_error, OfferUnconfirmed) else "Không đọc được trang mua hàng tại ZIP đã chọn."
                raise OfferVerificationError(reason, diagnostics) from browser_error
            raise CrawlFetchError(
                f"HTTP and Playwright fallback failed: {_exception_message(http_error)}; "
                f"Playwright {_exception_message(browser_error)}",
                diagnostics,
            ) from browser_error

    @staticmethod
    def _has_customization_entry(child: dict[str, Any]) -> bool:
        return bool(child.get("customizationFormUrl") or (child.get("customizationRaw") and not child.get("customizationWarnings")))

    @bounded_method("customization", "customization_timeout_seconds")
    @observed_stage("customization_entry")
    def _recover_customization_entry(
        self,
        *,
        asin: str,
        source: str,
        options: dict[str, str],
        allow_standard_purchase: bool = False,
    ) -> tuple[dict[str, Any] | None, list[str]]:
        url = f"https://www.amazon.com/dp/{asin}"
        errors: list[str] = []
        self._report_progress(
            phase="customization",
            message=f"Đang kiểm tra lại form Customize cho {asin}...",
            source=source,
            item_updates={"status": "running", "currentAsin": asin, "currentOptions": options},
        )
        try:
            html, _, _ = self._read_amazon_document(url)
            refreshed = parse_product_html(html, asin, url)
            if refreshed.get("asin") != asin:
                raise ValueError(f"Amazon returned {refreshed.get('asin') or 'an unknown ASIN'}.")
            if self._has_customization_entry(refreshed) or (allow_standard_purchase and refreshed.get("purchaseState") == "standard"):
                return refreshed, []
            errors.append("HTTP retry still omitted gc:productInfo or customizationFormLink")
        except Exception as error:
            check_deadline()
            if isinstance(error, (InterruptedError, PlaywrightUnavailable, AmazonAccessCooldown)) or (isinstance(error, FetchFailure) and error.reason in {"http_429", "http_503", "captcha_skipped"}):
                raise
            errors.append(f"HTTP retry: {_exception_message(error)}")

        self._report_progress(
            phase="customization",
            message=f"Đang mở Customize trong trình duyệt để xác minh {asin}...",
            source=source,
            item_updates={"status": "running", "currentAsin": asin, "currentOptions": options},
        )
        try:
            fetch_customization_entry = getattr(self.browser_pool, "fetch_customization_entry", None)
            if callable(fetch_customization_entry):
                entry = fetch_customization_entry(url, cancel_event=self.cancel_event)
            else:
                entry = self.browser_pool.fetch(url, cancel_event=self.cancel_event)
            if isinstance(entry, RenderedCustomizationEntry) and not entry.asin_verified:
                raise ValueError(f"The rendered offer could not be matched to ASIN {asin}.")
            html = entry.product_html if isinstance(entry, RenderedCustomizationEntry) else entry
            refreshed = parse_product_html(html, asin, url)
            if refreshed.get("asin") != asin:
                raise ValueError(f"Amazon returned {refreshed.get('asin') or 'an unknown ASIN'}.")
            if isinstance(entry, RenderedCustomizationEntry) and entry.form_url:
                refreshed["customizationFormUrl"] = entry.form_url
                refreshed["customizationWarnings"] = []
            if self._has_customization_entry(refreshed) or (allow_standard_purchase and refreshed.get("purchaseState") == "standard"):
                return refreshed, []
            refreshed["customizationWarnings"] = [f"ASIN {asin}: Could not verify the Customize form for this offer."]
            refreshed["customizationNeedsReview"] = True
            return refreshed, []
        except (InterruptedError, PlaywrightUnavailable, CaptchaTimeout, CrawlTimeout, FetchFailure):
            raise
        except Exception as error:
            errors.append(f"Playwright retry: {_exception_message(error)}")
        return None, errors

    @bounded_method("customization", "customization_timeout_seconds")
    @observed_stage("customization_form")
    def _fetch_customization_form(
        self,
        *,
        form_url: str,
        customization_raw: Any,
    ) -> tuple[Any, list[str], Literal["complete", "needs_review", "unverified"]]:
        warnings: list[str] = []
        try:
            form_html, _, _ = self._read_amazon_document(form_url, form=True)
            widget, widget_warnings, _ = _extract_customization(form_html)
            if widget is None:
                raise ValueError("Customize form did not contain #gc-widget data.")
            warnings.extend(widget_warnings)
            return {"state": customization_raw, "widget": widget}, warnings, "complete"
        except Exception as http_error:
            check_deadline()
            if isinstance(http_error, (InterruptedError, PlaywrightUnavailable, AmazonAccessCooldown)) or (isinstance(http_error, FetchFailure) and http_error.reason in {"http_429", "http_503", "captcha_skipped"}):
                raise
            try:
                fetch_customization_form = getattr(self.browser_pool, "fetch_customization_form", None)
                if callable(fetch_customization_form):
                    form_html = fetch_customization_form(form_url, cancel_event=self.cancel_event)
                else:
                    form_html = self.browser_pool.fetch(form_url, cancel_event=self.cancel_event)
                widget, widget_warnings, _ = _extract_customization(form_html)
                if widget is None:
                    return None, ["Customize form did not contain widget data after browser verification."], "needs_review"
                warnings.extend(widget_warnings)
                return {"state": customization_raw, "widget": widget}, warnings, "complete"
            except Exception as browser_error:
                if isinstance(browser_error, FetchFailure) and browser_error.reason == "html_changed":
                    return None, ["Customize form did not contain widget data after browser verification."], "needs_review"
                if isinstance(browser_error, (CrawlTimeout, FetchFailure, CaptchaTimeout, InterruptedError, PlaywrightUnavailable)):
                    raise
                if isinstance(http_error, CrawlTimeout):
                    raise http_error
                warnings.append(
                    f"Customization form fetch failed: {_exception_message(http_error)}; "
                    f"Playwright {_exception_message(browser_error)}"
                )
                return customization_raw, warnings, "unverified"

    def _active_child_failure(self, cache_key: str) -> dict[str, Any] | None:
        failure = self.cache.load_failure(cache_key)
        if failure and failure.get("reason") == "product_unavailable" and failure.get("observedInJob"):
            if failure["observedInJob"] != trace_fields().get("jobId"):
                return None
        return failure

    @bounded_method("asin", "asin_timeout_seconds")
    def _crawl_family(
        self,
        normalized: NormalizedInput,
        on_product_complete: ProductCompletionCallback | None = None,
        *, unverified_offers: frozenset[str] = frozenset(),
        deferred_access: frozenset[str] = frozenset(), unresolved_access: frozenset[str] = frozenset(),
    ) -> dict[str, Any]:
        cache_key = f"{normalized.asin}:{self.settings.amazon_zip}:us-v1"
        with self.cache.crawl_guard(cache_key):
            try:
                return self._crawl_family_locked(normalized, on_product_complete, unverified_offers, deferred_access, unresolved_access)
            except AmazonAccessCooldown as error:
                if normalized.asin in deferred_access or normalized.asin in unresolved_access:
                    raise AmazonAccessUnresolved(error) from error
                raise

    def _crawl_family_locked(self, normalized: NormalizedInput, on_product_complete: ProductCompletionCallback | None,
                             unverified_offers: frozenset[str], deferred_access: frozenset[str],
                             unresolved_access: frozenset[str]) -> dict[str, Any]:
        cache_key = f"{normalized.asin}:{self.settings.amazon_zip}:us-v1"
        cached = self.cache.load(cache_key, require_customization=True)
        emit_event("family_cache", cacheKey=cache_key, cacheKind="family", result="hit" if cached is not None else "miss")
        if cached is not None:
            family = deepcopy(cached)
            family["diagnostics"]["cacheHit"] = True
            family["diagnostics"]["fetchMode"] = "cache"
            family["diagnostics"].update(trace_fields())
            for variant in family.get("sourceVariants", []):
                with asin_scope(variant["asin"]):
                    variant.setdefault("diagnostics", {}).update(trace_fields())
            cached_variants = len(family.get("sourceVariants", []))
            self._report_progress(
                phase="product",
                message=f"Đã tải family {normalized.asin} từ cache ({cached_variants} variants).",
                source=normalized.source,
                item_updates={
                    "status": "running",
                    "variantCompleted": cached_variants,
                    "variantTotal": cached_variants,
                },
            )
            return family
        checkpoint = self.cache.load_checkpoint(cache_key)
        partial = self.cache.load_partial(cache_key)
        failure = self._active_child_failure(cache_key)
        previous_parent = partial.get("parent") if isinstance(partial, dict) else None
        known_options = previous_parent.get("asinOptions", {}) if isinstance(previous_parent, dict) else {}
        previous_family = partial.get("family") if isinstance(partial, dict) else None
        if not isinstance(previous_family, dict) or not isinstance(previous_parent, dict) or previous_parent.get("productUnavailable"):
            previous_family = None
            previous_parent = None
        checkpoint_parent = checkpoint.get("parent") if isinstance(checkpoint, dict) else None
        if not (
            isinstance(checkpoint_parent, dict)
            and self.cache.valid_parent(checkpoint_parent.get("parent"))
            and not checkpoint_parent["parent"].get("productUnavailable")
            and isinstance(checkpoint_parent.get("diagnostics"), dict)
        ):
            checkpoint_parent = None
        checkpoint_matrix = checkpoint.get("matrix") if isinstance(checkpoint, dict) else None
        if not (
            isinstance(checkpoint_matrix, dict)
            and isinstance(checkpoint_matrix.get("asinOptions"), dict)
            and isinstance(checkpoint_matrix.get("dimensions"), dict)
        ):
            checkpoint_matrix = None
        checkpoint_children = checkpoint.get("children", {}) if isinstance(checkpoint, dict) else {}
        if checkpoint_parent is None:
            checkpoint_matrix = None
            checkpoint_children = {}
        if failure is not None:
            # The pasted ASIN can be one size of a saved family. Its own timeout still
            # applies in crawl_child, while other sizes can resume from their checkpoints.
            if checkpoint_matrix is not None:
                known_options = checkpoint_matrix["asinOptions"]
            elif checkpoint_parent is not None:
                known_options = checkpoint_parent["parent"].get("asinOptions") or known_options
            has_siblings = isinstance(known_options, dict) and any(asin != normalized.asin for asin in known_options)
            child_timeout = failure.get("reason") == "timeout" and (failure.get("failureScope") == "variant" or failure.get("stage") == "child")
            if not (has_siblings and (failure.get("reason") == "product_unavailable" or child_timeout)):
                raise CachedCrawlFailure(failure)
        self._report_progress(
            phase="product",
            message=f"Đang tải trang Amazon {normalized.asin}...",
            source=normalized.source,
            item_updates={"status": "running", "currentAsin": normalized.asin},
        )
        if checkpoint_parent is not None:
            parent = deepcopy(checkpoint_parent["parent"])
            diagnostics = deepcopy(checkpoint_parent["diagnostics"])
        elif previous_parent is not None and previous_family is not None:
            parent = deepcopy(previous_parent)
            diagnostics = deepcopy(previous_family["diagnostics"])
        else:
            if normalized.asin in unresolved_access:
                raise AmazonAccessUnresolved()
            with acquire_slot(self._variant_fetch_slots, self.cancel_event):
                parent, diagnostics = self._fetch_parsed(normalized, require_price=False)
            self.cache.clear_failure(cache_key)
        if checkpoint_parent is None:
            self.cache.append_checkpoint(cache_key, "parent_complete", {"parent": parent, "diagnostics": diagnostics})
        parent_asin = parent["parentAsin"]
        asin_options: dict[str, dict[str, str]] = dict(parent["asinOptions"])
        declared_variant_count = parent.get("declaredVariantCount")
        if checkpoint_matrix is not None:
            asin_options = deepcopy(checkpoint_matrix["asinOptions"])
            parent["dimensions"] = deepcopy(checkpoint_matrix["dimensions"])
            declared_variant_count = checkpoint_matrix.get("declaredVariantCount", declared_variant_count)
            if isinstance(checkpoint_matrix.get("diagnostics"), dict):
                diagnostics.update(deepcopy(checkpoint_matrix["diagnostics"]))
        diagnostics.update(trace_fields())
        # parentAsin identifies the variation family and is often not a
        # purchasable child. Adding it as a source variant makes Amazon redirect
        # to the default child and contaminates that variant with another ASIN's
        # price/media/customization. Only the ASIN actually rendered on the page
        # is guaranteed to be a source variant.
        asin_options.setdefault(parent["asin"], {})
        expected_count = _expected_variant_count(parent["dimensions"], len(asin_options), declared_variant_count)
        sweep = getattr(self.browser_pool, "sweep_variant_matrix", None)
        if (
            len(asin_options) < expected_count and callable(sweep) and not parent.get("productUnavailable")
            and (checkpoint_matrix is None or checkpoint_matrix.get("complete") is not True)
        ):
            diagnostics.pop("matrixWarning", None)
            self._report_progress(
                phase="variant_matrix",
                message=f"Đang quét variant matrix {len(asin_options)}/{expected_count} cho {parent_asin}...",
                source=normalized.source,
                item_updates={
                    "status": "running",
                    "variantCompleted": len(asin_options),
                    "variantTotal": expected_count,
                    "currentAsin": parent_asin,
                },
            )
            diagnostics["matrixSwept"] = True
            try:
                for swept_html in sweep(normalized.canonical_url, cap=self.settings.max_matrix_variants, cancel_event=self.cancel_event):
                    swept = parse_product_html(swept_html, parent_asin, normalized.canonical_url)
                    swept_options = swept["asinOptions"]
                    if swept["declaredVariantCount"] is not None and asin_options.keys() <= swept_options.keys():
                        declared_variant_count = swept["declaredVariantCount"]
                        parent["dimensions"] = swept["dimensions"]
                        asin_options.update(swept_options)
                        break
                    for label, values in swept["dimensions"].items():
                        bucket = parent["dimensions"].setdefault(label, [])
                        for value in values:
                            if value.casefold() not in {existing.casefold() for existing in bucket}:
                                bucket.append(value)
                    for asin, options in swept_options.items():
                        asin_options[asin] = {**options, **asin_options.get(asin, {})}
                    if len(asin_options) >= self.settings.max_matrix_variants:
                        break
            except (InterruptedError, CaptchaTimeout, CrawlTimeout, AmazonAccessCooldown):
                raise
            except Exception as error:
                diagnostics["matrixWarning"] = f"Variant matrix browser sweep failed: {_exception_message(error)}"
            expected_count = _expected_variant_count(parent["dimensions"], len(asin_options), declared_variant_count)
        parent["declaredVariantCount"] = declared_variant_count
        discovered_asins = list(asin_options)
        is_capped = len(discovered_asins) > self.settings.max_matrix_variants
        discovered_asins = discovered_asins[:self.settings.max_matrix_variants]
        matrix_is_complete = not is_capped and len(asin_options) >= expected_count
        if checkpoint_matrix is None or checkpoint_matrix.get("complete") is not True:
            self.cache.append_checkpoint(cache_key, "matrix_complete" if matrix_is_complete else "matrix_snapshot", {
                "asinOptions": asin_options, "dimensions": parent["dimensions"],
                "declaredVariantCount": declared_variant_count,
                "expectedCount": expected_count, "isCapped": is_capped, "complete": matrix_is_complete,
                "diagnostics": diagnostics,
            })
        variants: list[dict[str, Any]] = []
        variant_total = len(discovered_asins)
        preliminary_variants = [
            {"asin": asin, "options": deepcopy(asin_options.get(asin, {}))}
            for asin in discovered_asins
        ]
        preliminary_dimensions = self._source_variant_dimensions(preliminary_variants)
        split_attribute = self._choose_split_attribute(preliminary_dimensions)
        expected_groups: dict[str | None, set[str]] = {}
        for asin in discovered_asins:
            split_value = asin_options.get(asin, {}).get(split_attribute) if split_attribute else None
            expected_groups.setdefault(split_value, set()).add(asin)
        emitted_groups: set[str | None] = set()
        active_variants: dict[str, dict[str, str]] = {}
        active_variants_lock = threading.Lock()

        def active_variant_snapshot() -> list[dict[str, Any]]:
            return [
                {"asin": active_asin, "options": deepcopy(active_options)}
                for active_asin, active_options in active_variants.items()
            ]

        def crawl_child(asin: str) -> dict[str, Any]:
            self._check_cancelled()
            if asin in unverified_offers:
                raise OfferVerificationError("Đã thử xác minh giá trong lượt cào này.", {})
            child_checkpoint = checkpoint_children.get(asin, {}) if isinstance(checkpoint_children, dict) else {}
            saved_customization = child_checkpoint.get("customization") if isinstance(child_checkpoint, dict) else None
            saved_variant = saved_customization.get("variant") if isinstance(saved_customization, dict) else None
            if (
                isinstance(saved_variant, dict) and isinstance(saved_variant.get("diagnostics", {}), dict) and self._variant_cache_complete(saved_variant)
                and saved_variant.get("options") == asin_options.get(asin, {})
            ):
                if not child_checkpoint.get("complete"):
                    self.cache.append_checkpoint(cache_key, "child_complete", {"asin": asin})
                restored_variant = deepcopy(saved_variant)
                restored_variant.setdefault("diagnostics", {}).update(trace_fields())
                return restored_variant
            if previous_family is not None:
                previous_variant = next(
                    (variant for variant in previous_family.get("sourceVariants", []) if variant.get("asin") == asin), None
                )
                if (
                    isinstance(previous_variant, dict) and self._variant_cache_complete(previous_variant)
                    and previous_variant.get("options") == asin_options.get(asin, {})
                ):
                    restored_variant = deepcopy(previous_variant)
                    restored_variant.setdefault("diagnostics", {}).update(trace_fields())
                    return restored_variant
            if asin in unresolved_access:
                raise AmazonAccessUnresolved()
            child_key = f"{asin}:{self.settings.amazon_zip}:us-v1"
            child_failure = self._active_child_failure(child_key)
            if child_failure is not None:
                raise CachedCrawlFailure(child_failure)
            options = deepcopy(asin_options.get(asin, {}))
            with active_variants_lock:
                active_variants[asin] = options
                active_snapshot = active_variant_snapshot()
            option_text = " · ".join(f"{name}: {value}" for name, value in options.items()) or "Default"
            self._report_progress(
                phase="product",
                message=f"Đang cào variant {asin} — {option_text}",
                source=normalized.source,
                item_updates={
                    "status": "running",
                    "variantTotal": variant_total,
                    "currentAsin": asin,
                    "currentOptions": options,
                    "activeVariants": active_snapshot,
                },
            )
            saved_page = child_checkpoint.get("page") if isinstance(child_checkpoint, dict) else None
            if (
                isinstance(saved_page, dict) and isinstance(saved_page.get("child"), dict)
                and isinstance(saved_page.get("diagnostics"), dict)
                and saved_page["child"].get("price") is not None
            ):
                child = deepcopy(saved_page["child"])
                child_diagnostics = deepcopy(saved_page["diagnostics"])
            else:
                if asin == parent["asin"] and parent.get("productUnavailable"):
                    raise unavailable_product_error(asin)
                if asin == parent["asin"] and parent.get("price") is not None:
                    child = deepcopy(parent)
                    child_diagnostics = deepcopy(diagnostics)
                else:
                    with acquire_slot(self._variant_fetch_slots, self.cancel_event):
                        child, child_diagnostics = self._fetch_parsed(normalize_amazon_input(asin))
                if child["asin"] != asin:
                    raise CrawlFetchError(
                        f"Requested child ASIN {asin}, but Amazon returned {child['asin']}.",
                        {**child_diagnostics, "fetchMode": "failed"},
                    )
                self.cache.append_checkpoint(cache_key, "child_page_complete", {
                    "asin": asin, "child": child, "diagnostics": child_diagnostics,
                })
            child_diagnostics.update(trace_fields())
            gallery_warnings: list[str] = []
            saved_media = child_checkpoint.get("media") if isinstance(child_checkpoint, dict) else None
            if not (isinstance(saved_media, dict) and isinstance(saved_media.get("child"), dict)):
                saved_media = None
            if saved_media is not None:
                child = deepcopy(saved_media["child"])
            elif len(child.get("media") or []) <= 1 and hasattr(self.browser_pool, "fetch_gallery"):
                try:
                    gallery_html = self.browser_pool.fetch_gallery(
                        f"https://www.amazon.com/dp/{asin}",
                        cancel_event=self.cancel_event,
                    )
                    gallery_product = parse_product_html(
                        gallery_html,
                        asin,
                        f"https://www.amazon.com/dp/{asin}",
                    )
                    gallery_media = gallery_product.get("media") or []
                    if gallery_product.get("asin") != asin:
                        gallery_warnings.append(
                            f"Gallery render requested {asin}, but Amazon returned {gallery_product.get('asin')}."
                        )
                    elif len(gallery_media) > len(child.get("media") or []):
                        child["media"] = gallery_media
                except (InterruptedError, CaptchaTimeout, CrawlTimeout, AmazonAccessCooldown):
                    raise
                except Exception as error:
                    gallery_warnings.append(f"Full gallery browser fallback failed for {asin}: {_exception_message(error)}")
            if saved_media is None and not gallery_warnings:
                self.cache.append_checkpoint(cache_key, "media_complete", {"asin": asin, "child": child})
            if isinstance(saved_variant, dict) and saved_variant.get("customizationComplete") is True:
                variant = deepcopy(saved_variant)
                variant["options"] = deepcopy(options)
                variant["price"] = child.get("price")
                variant["media"] = deepcopy(child.get("media", []))
                variant["diagnostics"] = deepcopy(child_diagnostics)
                variant["warnings"] = [
                    warning for warning in variant.get("warnings", [])
                    if "gallery" not in str(warning).casefold()
                ] + gallery_warnings
                if self._variant_cache_complete(variant):
                    self.cache.append_checkpoint(cache_key, "child_complete", {"asin": asin})
                return variant
            with timeout_scope("customization", self.settings.customization_timeout_seconds):
                customization_raw = child.get("customizationRaw")
                form_url = child.get("customizationFormUrl")
                customization_warnings = list(child.get("customizationWarnings", []))
                needs_customize_review = False
                has_customization_signal = bool(
                    customization_raw is not None
                    or form_url
                    or child.get("customizationWarnings")
                )
                unconfirmed_offer = child.get("purchaseState") == "unconfirmed"
                if unconfirmed_offer or (customization_warnings and not self._has_customization_entry(child)):
                    recovered_child, recovery_errors = self._recover_customization_entry(
                        asin=asin,
                        source=normalized.source,
                        options=options,
                        allow_standard_purchase=unconfirmed_offer,
                    )
                    if recovered_child is not None:
                        customization_raw = recovered_child.get("customizationRaw")
                        form_url = recovered_child.get("customizationFormUrl")
                        customization_warnings = list(recovered_child.get("customizationWarnings", []))
                        needs_customize_review = recovered_child.get("customizationNeedsReview") is True
                        has_customization_signal = has_customization_signal or bool(form_url or customization_raw)
                    else:
                        customization_warnings = [
                            f"Could not verify Customize for ASIN {asin}: "
                            + "; ".join(recovery_errors)
                        ]
                customization_complete = not customization_warnings
                warnings = gallery_warnings + customization_warnings
                if form_url:
                    with active_variants_lock:
                        current_active_snapshot = active_variant_snapshot()
                    self._report_progress(
                        phase="customization",
                        message=f"Đang tải Amazon Customize cho {asin} — {option_text}",
                        source=normalized.source,
                        item_updates={
                            "status": "running",
                            "variantTotal": variant_total,
                            "currentAsin": asin,
                            "currentOptions": options,
                            "activeVariants": current_active_snapshot,
                        },
                    )
                    customization_raw, form_warnings, form_status = self._fetch_customization_form(
                        form_url=str(form_url),
                        customization_raw=customization_raw,
                    )
                    warnings.extend(f"ASIN {asin}: {warning}" for warning in form_warnings)
                    needs_customize_review = form_status == "needs_review"
                    customization_complete = customization_complete and form_status == "complete"
                if child["asin"] != asin:
                    warnings.append(f"Requested child ASIN {asin}, but Amazon returned {child['asin']}.")
                normalized_customization, custom_warnings = normalize_customization(customization_raw) if customization_raw is not None else (None, [])
                if normalized_customization:
                    form_asin = str(normalized_customization["source"].get("asin") or "").upper()
                    if form_asin and form_asin != asin:
                        warnings.append(f"Customize for ASIN {asin} returned a different ASIN ({form_asin}).")
                        needs_customize_review = True
                        normalized_customization = customization_raw = None
                customization_complete = customization_complete and not needs_customize_review and (
                    not has_customization_signal or normalized_customization is not None
                )
                warnings.extend(custom_warnings)
                self.cache.clear_failure(child_key)
                variant = {
                    "asin": asin, "url": f"https://www.amazon.com/dp/{asin}", "options": options,
                    "price": child.get("price"),
                    "media": child.get("media", []),
                    "description": child.get("description"), "bulletPoints": child.get("bulletPoints", []),
                    "categories": child.get("categories", []), "productDetails": child.get("productDetails", {}),
                    "customizationRaw": customization_raw, "customization": normalized_customization,
                    "customizationFingerprint": normalized_customization.get("fingerprint") if normalized_customization else None,
                    "customizationComplete": customization_complete,
                    **({"customizationNeedsReview": True} if needs_customize_review else {}),
                    "hasCustomizationSignal": has_customization_signal,
                    "priceInference": {"isInferred": False, "sourceAsins": []}, "warnings": warnings,
                    "diagnostics": child_diagnostics,
                }
                check_deadline()
                if customization_complete:
                    self.cache.append_checkpoint(cache_key, "customization_complete", {"asin": asin, "variant": variant})
                if self._variant_cache_complete(variant):
                    self.cache.append_checkpoint(cache_key, "child_complete", {"asin": asin})
                return variant

        self._report_progress(
            phase="product",
            message=f"Đã tìm thấy {variant_total} variants; bắt đầu cào chi tiết.",
            source=normalized.source,
            item_updates={"status": "running", "variantCompleted": 0, "variantTotal": variant_total},
        )
        variant_completed = 0

        def emit_completed_group(completed_asin: str) -> None:
            if on_product_complete is None:
                return
            completed_options = asin_options.get(completed_asin, {})
            split_value = completed_options.get(split_attribute) if split_attribute else None
            if split_value in emitted_groups:
                return
            expected_asins = expected_groups.get(split_value, set())
            group_variants = [
                variant
                for variant in variants
                if str(variant.get("asin")) in expected_asins
            ]
            completed_asins = {str(variant.get("asin")) for variant in group_variants}
            if not expected_asins or completed_asins != expected_asins:
                return

            self._infer_consensus_prices(group_variants)
            group_family = {
                "parentAsin": parent_asin,
                "canonicalUrl": f"https://www.amazon.com/dp/{parent_asin}",
                "sourceTitle": parent["title"],
                "description": parent.get("description"),
                "bulletPoints": parent.get("bulletPoints", []),
                "categories": parent.get("categories", []),
                "productDetails": parent.get("productDetails", {}),
                "media": parent.get("media", []),
                "sourceVariants": group_variants,
                "variantMatrix": {
                    "dimensions": parent["dimensions"],
                    "expectedCount": expected_count,
                    "discoveredCount": len(asin_options),
                    "complete": matrix_is_complete,
                    "safetyCap": self.settings.max_matrix_variants,
                },
                "customizationChecked": all(
                    variant.get("customizationComplete") is True
                    for variant in group_variants
                ),
                "diagnostics": diagnostics,
            }
            for product in self._products_from_family(
                group_family,
                split_attribute_override=split_attribute,
                requested_asin=normalized.asin,
            ):
                if self._product_publish_blockers(product):
                    continue
                on_product_complete(product)
                emitted_groups.add(split_value)

        def crawl_child_with_deadline(asin: str) -> dict[str, Any]:
            with asin_scope(asin), trace_scope(stage="child"), transport_context(childAsin=asin), timeout_scope("child", self.settings.child_timeout_seconds):
                variant = crawl_child(asin)
                check_deadline()
                return variant

        with concurrent.futures.ThreadPoolExecutor(max_workers=self.settings.variant_threads) as executor:
            futures = {executor.submit(contextvars.copy_context().run, crawl_child_with_deadline, asin): asin for asin in discovered_asins}
            for future in concurrent.futures.as_completed(futures):
                asin = futures[future]
                options = deepcopy(asin_options.get(asin, {}))
                try:
                    variants.append(future.result())
                except PlaywrightUnavailable:
                    for pending_child in futures:
                        pending_child.cancel()
                    raise
                except InterruptedError:
                    raise
                except Exception as error:
                    if isinstance(error, AmazonAccessCooldown) and asin in deferred_access:
                        error = AmazonAccessUnresolved(error)
                    policy = classify_crawl_failure(error)
                    if not isinstance(error, CachedCrawlFailure):
                        with asin_scope(asin):
                            emit_event("child_failed", stage="child", result=policy["status"], reason=policy["reason"], error=_exception_message(error))
                            if policy["status"] == "parser_error":
                                emit_event("parser_failure", stage="child", result="parser_error")
                        if not isinstance(error, (AmazonAccessCooldown, AmazonAccessUnresolved)):
                            self.cache.save_failure(
                                f"{asin}:{self.settings.amazon_zip}:us-v1",
                                status=policy["status"], reason=policy["reason"],
                                retry_after_seconds=policy["retryAfterSeconds"],
                                details={"failureScope": "variant", **{key: policy[key] for key in (*TIMEOUT_FIELDS, *RETRY_FIELDS) if key in policy},
                                         **({"observedInJob": trace_fields().get("jobId")} if policy["reason"] == "product_unavailable" else {})},
                            )
                    raw_diagnostics = deepcopy(getattr(error, "diagnostics", None))
                    default_failed_diagnostics: dict[str, Any] = {
                        "fetchMode": "failed", "attempts": 0, "captchaEncountered": False,
                        "locationFallbackUsed": False, "amazonZip": self.settings.amazon_zip,
                        "usProfileApplied": False, "matrixSwept": False, "cacheHit": False,
                        "fetchTrace": {"http": [], "playwright": []},
                    }
                    if isinstance(raw_diagnostics, dict):
                        failed_diagnostics = {**default_failed_diagnostics, **raw_diagnostics}
                    elif isinstance(raw_diagnostics, list):
                        failed_diagnostics = {
                            **default_failed_diagnostics,
                            "attempts": len(raw_diagnostics),
                            "captchaEncountered": any(
                                isinstance(entry, dict) and entry.get("outcome") == "captcha"
                                for entry in raw_diagnostics
                            ),
                            "fetchTrace": {"http": [], "playwright": raw_diagnostics},
                        }
                    else:
                        failed_diagnostics = default_failed_diagnostics
                    variants.append({
                        "asin": asin, "url": f"https://www.amazon.com/dp/{asin}", "options": deepcopy(asin_options.get(asin, {})),
                        "price": None, "media": [],
                        "description": None, "bulletPoints": [], "categories": [], "productDetails": {},
                        "customizationRaw": None, "customization": None, "customizationFingerprint": None,
                        "priceInference": {"isInferred": False, "sourceAsins": []}, "warnings": [_exception_message(error)],
                        "productUnavailable": policy.get("reason") == "product_unavailable",
                        "productNotFound": policy.get("reason") == "not_found" and policy.get("notFoundConfirmed") is True,
                        "productAccessBlocked": policy.get("reason") == "captcha_skipped",
                        **({"accessDeferredUntil": error.retry_at()} if isinstance(error, AmazonAccessCooldown) else {}),
                        **({"accessRecheckExhausted": True} if isinstance(error, AmazonAccessUnresolved) else {}),
                        **({"accessResumeAt": error.resume_at} if isinstance(error, AmazonAccessUnresolved) and error.resume_at else {}),
                        **({"offerUnverified": True} if policy.get("reason") == "offer_unverified" else {}),
                        "diagnostics": {**failed_diagnostics, **trace_fields()},
                    })
                emit_completed_group(asin)
                variant_completed += 1
                with active_variants_lock:
                    active_variants.pop(asin, None)
                    active_snapshot = active_variant_snapshot()
                option_text = " · ".join(f"{name}: {value}" for name, value in options.items()) or "Default"
                checked_variant = variants[-1]
                state = ("Tạm hoãn, sẽ kiểm tra lại" if checked_variant.get("accessDeferredUntil")
                         else "Chưa đọc được sau lần kiểm tra lại" if checked_variant.get("accessRecheckExhausted")
                         else "Đã kiểm tra")
                self._report_progress(
                    phase="product",
                    message=f"{state} · {variant_completed}/{variant_total} biến thể · {option_text} ({asin})",
                    source=normalized.source,
                    item_updates={
                        "status": "running",
                        "variantCompleted": variant_completed,
                        "variantTotal": variant_total,
                        "currentAsin": asin,
                        "currentOptions": options,
                        "activeVariants": active_snapshot,
                    },
                )
        order = {asin: index for index, asin in enumerate(discovered_asins)}
        variants.sort(key=lambda item: order.get(item["asin"], len(order)))
        self._infer_consensus_prices(variants)
        family = {
            "parentAsin": parent_asin, "canonicalUrl": f"https://www.amazon.com/dp/{parent_asin}",
            "sourceTitle": parent["title"], "description": parent.get("description"), "bulletPoints": parent.get("bulletPoints", []),
            "categories": parent.get("categories", []), "productDetails": parent.get("productDetails", {}), "media": parent.get("media", []),
            "sourceVariants": variants,
            "variantMatrix": {"dimensions": parent["dimensions"], "expectedCount": expected_count, "discoveredCount": len(asin_options), "complete": matrix_is_complete, "safetyCap": self.settings.max_matrix_variants},
            "customizationChecked": all(variant.get("customizationComplete") is True for variant in variants), "diagnostics": diagnostics,
        }
        is_complete = (
            family["variantMatrix"]["complete"] and family["customizationChecked"]
            and all(self._variant_cache_complete(variant) for variant in variants)
        )
        if is_complete:
            self.cache.save(cache_key, family)
        else:
            parent["asinOptions"] = asin_options
            self.cache.save_partial(cache_key, {
                "parent": parent, "family": family, **self._family_asin_status(family),
            })
        self._report_progress(
            phase="product",
            message=f"Đã kiểm tra {variant_completed}/{variant_total} biến thể, {sum(self._variant_cache_complete(v) for v in variants)} đủ dữ liệu; đang tách sản phẩm.",
            source=normalized.source,
            item_updates={
                "status": "running",
                "variantCompleted": variant_completed,
                "variantTotal": variant_total,
                "activeVariants": [],
            },
        )
        return family

    @staticmethod
    def _variant_page_complete(variant: dict[str, Any]) -> bool:
        return bool(
            variant.get("price") is not None
            and (variant.get("diagnostics") or {}).get("fetchMode") != "failed"
            and not any("gallery" in str(warning).casefold() for warning in variant.get("warnings", []))
        )

    def _variant_cache_complete(self, variant: dict[str, Any]) -> bool:
        if not variant.get("customizationRaw") and needs_design_source(variant.get("customization")):
            return False
        return variant.get("customizationComplete") is True and self._variant_page_complete(variant)

    def _family_asin_status(self, family: dict[str, Any]) -> dict[str, list[str]]:
        completed_asins: list[str] = []
        failed_asins: list[str] = []
        retryable_asins: list[str] = []
        non_retryable_asins: list[str] = []
        for variant in family.get("sourceVariants", []):
            if not isinstance(variant, dict) or not isinstance(variant.get("asin"), str):
                continue
            asin = variant["asin"]
            if self._variant_cache_complete(variant):
                completed_asins.append(asin)
                continue
            failed_asins.append(asin)
            if variant.get("accessDeferredUntil"):
                retryable_asins.append(asin)
                continue
            if variant.get("customizationNeedsReview") and self._variant_page_complete(variant):
                non_retryable_asins.append(asin)
                continue
            failure = self.cache.load_failure(f"{asin}:{self.settings.amazon_zip}:us-v1")
            if excluded_offer(variant) or (failure is not None and failure.get("status") in {"not_found", "parser_error", "invalid_asin", "product_unavailable"}):
                non_retryable_asins.append(asin)
            else:
                retryable_asins.append(asin)
        return {
            "completedAsins": sorted(set(completed_asins)),
            "failedAsins": sorted(set(failed_asins)),
            "retryableAsins": sorted(set(retryable_asins)),
            "nonRetryableAsins": sorted(set(non_retryable_asins)),
        }

    def _family_requires_partial_failure(
        self,
        family: dict[str, Any],
        products: list[dict[str, Any]],
    ) -> bool:
        source_variants = family.get("sourceVariants", [])
        if any(
            not self._variant_cache_complete(variant)
            for variant in source_variants
            if isinstance(variant, dict)
        ):
            return True
        matrix = family.get("variantMatrix", {})
        if matrix.get("complete") is True:
            return any(str(warning).startswith(CUSTOMIZATION_CONFLICT_WARNING)
                       for product in products for warning in product.get("warnings", []))
        asin_status = self._family_asin_status(family)
        if asin_status["failedAsins"] or not products:
            return True
        # Amazon variation families are frequently sparse rather than a full
        # Cartesian product. Once every discovered child produces a complete
        # split product, missing combinations are not missing ASINs.
        return any(self._product_publish_blockers(product) for product in products)

    @staticmethod
    def _infer_consensus_prices(variants: list[dict[str, Any]]) -> None:
        for variant in variants:
            if excluded_offer(variant):
                continue
            if variant.get("price") is not None:
                continue
            peers = [candidate for candidate in variants if candidate.get("price") is not None and candidate.get("options") == variant.get("options")]
            prices = {candidate["price"]["amount"] for candidate in peers}
            if len(prices) == 1:
                source_asins = [candidate["asin"] for candidate in peers]
                variant["price"] = deepcopy(peers[0]["price"])
                variant["priceInference"] = {"isInferred": True, "sourceAsins": source_asins, "reason": "Matching option values have one consensus price."}

    @staticmethod
    def _choose_split_attribute(dimensions: dict[str, list[str]]) -> str | None:
        candidates = [(name, values) for name, values in dimensions.items() if len(values) > 1]
        for priority in SPLIT_PRIORITIES:
            for name, _ in candidates:
                if name.casefold() == priority or re.search(rf"\b{priority}\b", name, re.I):
                    return name
        for name, _ in candidates:
            if not is_size_name(name):
                return name
        if candidates:
            for name, values in dimensions.items():
                if len(values) == 1 and any(re.search(rf"\b{p}\b", name, re.I) for p in SPLIT_PRIORITIES):
                    # Some Amazon families actually put design names on Size and "One Size" on Color.
                    if re.fullmatch(r"(?:one|free)\s*size(?:\s+fits\s+all)?", str(values[0]), re.I):
                        return candidates[0][0]
                    return name
        return None

    def _profile_customization(self, form: dict[str, Any] | None, reserved_names: set[str]) -> tuple[dict[str, Any] | None, list[str]]:
        if self.settings.profile_slug == "preaurem":
            return apply_preaurem_size_profile(form)
        if self.settings.profile_slug == "default":
            return clean_customization_size_options(form, reserved_names=reserved_names)
        return deepcopy(form), []

    @staticmethod
    def _has_verified_size_forms(variants: list[dict[str, Any]], size_axes: set[str]) -> bool:
        if not size_axes:
            return False
        size_choices = set()
        for variant in variants:
            options = variant.get("options", {})
            size = tuple(str(options.get(name) or "").strip().casefold() for name in sorted(size_axes))
            if (not all(size) or size in size_choices or variant.get("customizationComplete") is not True
                    or variant.get("customizationNeedsReview")):
                return False
            size_choices.add(size)
            form = variant.get("customization")
            if form is None:
                if variant.get("hasCustomizationSignal") is not False:
                    return False
                continue
            asin = (form.get("source") or {}).get("asin")
            if (asin and str(asin).upper() != variant["asin"]) or not variant.get("customizationRaw"):
                return False
            controls = form.get("componentTypes", {})
            if any(rule.get("dependentId") and rule["dependentId"] not in controls
                   for rule in form.get("conditionalRules", [])):
                return False
        return True

    @staticmethod
    def _source_variant_dimensions(source_variants: list[dict[str, Any]]) -> dict[str, list[str]]:
        dimensions: dict[str, list[str]] = {}
        for variant in source_variants:
            for name, value in variant.get("options", {}).items():
                clean_value = _clean_text(str(value))
                if not clean_value:
                    continue
                values = dimensions.setdefault(name, [])
                if clean_value.casefold() not in {existing.casefold() for existing in values}:
                    values.append(clean_value)
        return dimensions

    @staticmethod
    def _product_publish_blockers(product: dict[str, Any]) -> list[str]:
        blockers: list[str] = []
        matrix = product.get("variantMatrix") if isinstance(product.get("variantMatrix"), dict) else {}
        if matrix.get("complete") is not True:
            blockers.append("variant_matrix_incomplete")
        source_variants = product.get("sourceVariants") if isinstance(product.get("sourceVariants"), list) else []
        if not source_variants or any(variant.get("price") is None for variant in source_variants if isinstance(variant, dict)):
            blockers.append("price_missing")
        if any(
            isinstance(variant, dict)
            and any("customiz" in str(warning).casefold() for warning in variant.get("warnings", []))
            for variant in source_variants
        ) or any("customiz" in str(warning).casefold() for warning in product.get("warnings", [])):
            blockers.append("customization_incomplete")
        if any(
            isinstance(variant, dict)
            and any("gallery" in str(warning).casefold() for warning in variant.get("warnings", []))
            for variant in source_variants
        ):
            blockers.append("media_incomplete")
        return blockers

    def _products_from_family(
        self,
        family: dict[str, Any],
        *,
        split_attribute_override: str | None = None,
        requested_asin: str | None = None,
    ) -> list[dict[str, Any]]:
        # Keep split identities stable even when one design is unavailable.
        family_dimensions = self._source_variant_dimensions(family["sourceVariants"])
        rebuilt_source_variants = deepcopy([variant for variant in family["sourceVariants"] if not excluded_offer(variant)])
        for variant in rebuilt_source_variants:
            customization_raw = variant.get("customizationRaw")
            if customization_raw is None:
                continue
            customization, customization_warnings = normalize_customization(customization_raw)
            variant["customization"] = customization
            variant["customizationFingerprint"] = customization.get("fingerprint") if customization else None
            variant["warnings"] = sorted(set(variant.get("warnings", []) + customization_warnings))
        raw_source_variants = rebuilt_source_variants
        split_attribute = split_attribute_override or self._choose_split_attribute(family_dimensions)
        # A first handoff is idempotent downstream. Wait for the unresolved size before emitting its design.
        pending_groups = {v.get("options", {}).get(split_attribute) for v in family["sourceVariants"] if v.get("accessDeferredUntil")}
        size_warnings: list[str] = []
        mapped_names: dict[str, str] = {}
        if self.settings.profile_slug == "default":
            rebuilt_source_variants, mapped_names, size_warnings = clean_source_size_options(raw_source_variants)
        raw_options_by_asin = {variant["asin"]: variant.get("options", {}) for variant in raw_source_variants}
        mapped_split_attribute = mapped_names.get(split_attribute, split_attribute) if split_attribute else None
        grouped: dict[str | None, list[dict[str, Any]]] = {}
        if split_attribute is None:
            grouped[None] = rebuilt_source_variants
        else:
            for raw_variant, variant in zip(raw_source_variants, rebuilt_source_variants):
                value = raw_variant.get("options", {}).get(split_attribute)
                grouped.setdefault(value, []).append(variant)
        products: list[dict[str, Any]] = []
        for split_value, source_variants in grouped.items():
            if not source_variants or split_value in pending_groups:
                continue
            title = family["sourceTitle"]
            display_split_value = source_variants[0].get("options", {}).get(mapped_split_attribute) if mapped_split_attribute else split_value
            if display_split_value and not title.casefold().endswith(str(display_split_value).casefold()):
                title = f"{title} - {display_split_value}"
            source_asins = [variant["asin"] for variant in source_variants]
            group_key = _stable_token(family["parentAsin"], split_attribute or "none", str(split_value or "none"))
            fingerprints = {variant.get("customizationFingerprint") for variant in source_variants}
            uses_preaureum_preset = self.settings.profile_slug in {"preaurem", "preaureum"}
            pending_preaureum = uses_preaureum_preset and self.settings.use_product_profiles is True
            profile_evidence: dict[str, Any] = {}
            uses_chillgen_profile = self.settings.profile_slug == "chillgen"
            excluded_split_axes = {mapped_split_attribute} if mapped_split_attribute else set()
            if uses_preaureum_preset:
                handbag_variants = [
                    variant
                    for variant in source_variants
                    if not is_wallet_only_option_set(variant.get("options"), excluded_split_axes)
                ]
                representative = (
                    next((variant for variant in handbag_variants if variant.get("customization") is not None), None)
                    or (handbag_variants[0] if handbag_variants else None)
                    or next((variant for variant in source_variants if variant.get("customization") is not None), source_variants[0])
                )
            else:
                representative = next((variant for variant in source_variants if variant.get("customization") is not None), source_variants[0])
            remaining_axes = {name for variant in source_variants for name in variant.get("options", {}) if name != mapped_split_attribute}
            size_axes = {name for name in remaining_axes if is_size_name(name)}
            has_design_selection = any((variant.get("customization") or {}).get("pricing", {}).get("designSelection")
                                       for variant in source_variants)
            uses_jeminise_preset = self.settings.profile_slug == "jeminise" and self.settings.apply_jeminise_preset and not has_design_selection
            profile_photo = (uses_jeminise_preset and (len(source_variants) == 1 or remaining_axes == size_axes)
                             and needs_photo_projection(source_variants))
            resolved_photo = None
            if profile_photo and (len(source_variants) == 1 or self._has_verified_size_forms(source_variants, size_axes)):
                resolved_photo = resolve_profile_photo_form(source_variants, requested_asin)
            if resolved_photo:
                representative, customization = resolved_photo
            else:
                customization = deepcopy(representative.get("customization"))
            customization_audit_source = deepcopy(customization)
            description = next((variant.get("description") for variant in source_variants if variant.get("description")), family.get("description"))
            bullet_points = next((variant.get("bulletPoints") for variant in source_variants if variant.get("bulletPoints")), family.get("bulletPoints", []))
            categories = next((variant.get("categories") for variant in source_variants if variant.get("categories")), family.get("categories", []))
            product_details = next((variant.get("productDetails") for variant in source_variants if variant.get("productDetails")), family.get("productDetails", {}))
            warnings = [*size_warnings, *(warning for variant in source_variants for warning in variant.get("warnings", []))]
            if not uses_preaureum_preset and not uses_chillgen_profile:
                customization, profile_warnings = self._profile_customization(customization, remaining_axes)
                warnings.extend(profile_warnings)
            uses_chillgen_preset = uses_chillgen_profile and not has_design_selection
            uses_preset = uses_jeminise_preset or uses_preaureum_preset or uses_chillgen_preset
            sync_blockers = (
                []
                if uses_preaureum_preset
                else [f"{variant['asin']}: cần cào lại form gốc để xác minh giá và các trường của mẫu có thiết kế."
                      for variant in source_variants if not variant.get("customizationRaw")
                      and needs_design_source(variant.get("customization"))]
            )
            if uses_preaureum_preset:
                for candidate_form in [customization_audit_source, *(variant.get("customization") for variant in source_variants)]:
                    background_control = detect_preaureum_background_customization(candidate_form)
                    if background_control and pending_preaureum:
                        profile_evidence["handbagBackgroundUnsupported"] = True
                        break
                    if background_control:
                        sync_blockers.append(
                            f"Mẫu có cấu hình nền túi hoặc xử lý nền ảnh ('{background_control}') không hỗ trợ tự động cho PreAureum. Cần kiểm tra hoặc bỏ qua trước khi đồng bộ."
                        )
                        break
            size_forms = None
            if profile_photo and not resolved_photo:
                warnings.append(f"{CUSTOMIZATION_CONFLICT_WARNING}; review this group before handoff.")
            elif not resolved_photo and len(fingerprints) > 1:
                forms = {customization_form_signature(variant.get("customizationRaw")) or variant.get("customizationFingerprint")
                         for variant in source_variants}
                if len(forms) > 1:
                    if uses_preaureum_preset or uses_chillgen_preset:
                        stripped_signatures = set()
                        for variant in source_variants:
                            if uses_preaureum_preset and is_wallet_only_option_set(variant.get("options"), excluded_split_axes):
                                continue
                            stripped = (
                                remove_preaureum_variant_option_choosers(variant.get("customization"))
                                if uses_preaureum_preset
                                else remove_chillgen_variant_option_choosers(variant.get("customization"))
                            )
                            if stripped is None:
                                stripped_signatures.add("none")
                            else:
                                stripped_signatures.add(json.dumps({
                                    "optionGroups": stripped.get("optionGroups", []),
                                    "textInputs": stripped.get("textInputs", []),
                                    "imageInputs": stripped.get("imageInputs", []),
                                    "fontGroups": stripped.get("fontGroups", []),
                                    "colorGroups": stripped.get("colorGroups", []),
                                }, sort_keys=True, separators=(",", ":")))
                        if len(stripped_signatures) > 1:
                            warnings.append(f"{CUSTOMIZATION_CONFLICT_WARNING}; review this group before handoff.")
                    elif not uses_preset and self._has_verified_size_forms(source_variants, size_axes):
                        size_forms = {}
                        for variant in source_variants:
                            form, notes = self._profile_customization(variant.get("customization"), remaining_axes)
                            warnings.extend(notes)
                            if form is not None:
                                form["sellerConfigComponents"] = scoped_seller_components(variant["customizationRaw"])
                            size_forms[variant["asin"]] = form
                    else:
                        warnings.append(f"{CUSTOMIZATION_CONFLICT_WARNING}; review this group before handoff.")
                        if has_design_selection:
                            sync_blockers.append("Chưa đối chiếu được từng biến thể với form thiết kế của chính nó.")
            base_variants: list[dict[str, Any]] = []
            for variant in source_variants:
                options = {key: value for key, value in variant.get("options", {}).items() if key != mapped_split_attribute}
                raw_options = {key: value for key, value in raw_options_by_asin.get(variant["asin"], {}).items() if key != split_attribute}
                base_variants.append({
                    "id": f"{variant['asin']}-{_stable_token(json.dumps(raw_options, sort_keys=True), length=10)}",
                    "sku": variant["asin"], "sourceAsin": variant["asin"], "options": options,
                    "price": deepcopy(variant.get("price")),
                    "surcharge": None,
                    "metadata": {"priceInference": deepcopy(variant.get("priceInference"))},
                })
            product_profile_resolution: str | None = None
            if uses_preset and not sync_blockers:
                if uses_preaureum_preset:
                    include_wallet = detect_preaureum_wallet_option(
                        source_variants,
                        customization_audit_source,
                        excluded_option_names=excluded_split_axes,
                    )
                    customization = remove_preaureum_variant_option_choosers(customization)
                    if pending_preaureum:
                        final_variants, preset = [], None
                        product_profile_resolution = "pending_ai"
                        profile_evidence["handbagWalletOption"] = include_wallet
                        profile_evidence.update(cover_form_evidence(customization_audit_source, customization))
                    else:
                        final_variants, preset = build_preaureum_handbag_variants(
                            group_key, include_wallet=include_wallet,
                        )
                elif uses_chillgen_preset:
                    final_variants, preset, ambiguous_candidates = build_chillgen_preset_variants(
                        group_key,
                        product_type=self.settings.product_type,
                        title=family["sourceTitle"],
                        categories=categories,
                        source_variants=source_variants,
                        product_details=product_details,
                        bullet_points=bullet_points,
                    )
                    if preset:
                        customization = remove_chillgen_variant_option_choosers(customization)
                    elif ambiguous_candidates == [CHILLGEN_BATH_REVIEW]:
                        sync_blockers.append(CHILLGEN_BATH_REVIEW)
                    elif ambiguous_candidates:
                        candidates_text = " / ".join(ambiguous_candidates)
                        sync_blockers.append(
                            f"Chưa xác định chắc chắn dòng thảm Chillgen ({candidates_text}). Mở chi tiết mẫu trong Phiên & kết quả để xác nhận loại thảm."
                        )
                    else:
                        sync_blockers.append(
                            "Chưa xác định được dòng thảm Chillgen (DES-01 → DES-05). Mở chi tiết mẫu trong Phiên & kết quả để xác nhận loại thảm."
                        )
                elif self.settings.use_product_profiles:
                    # The worker matches the current store catalog from product images.
                    # A cached type or old keyword filter must not pre-empt that decision.
                    final_variants, preset = [], None
                    product_profile_resolution = "pending_ai"
                else:
                    source_types = [value for name, values in self._source_variant_dimensions(source_variants).items()
                                    if name.casefold().strip() in {"bedding type", "product type", "style", "type"}
                                    for value in values]
                    source_bullets = [
                        str(item)
                        for item in (family.get("bulletPoints") or representative.get("bulletPoints") or [])
                        if isinstance(item, str)
                    ]
                    source_description = str(family.get("description") or representative.get("description") or "")
                    excluded_blanket_signal = detect_jeminise_excluded_blanket_signal(
                        title=family["sourceTitle"],
                        categories=categories,
                        bullets=source_bullets,
                        description=source_description,
                    )
                    final_variants, preset = build_jeminise_preset_variants(
                        group_key,
                        product_type=self.settings.product_type,
                        title=family["sourceTitle"],
                        categories=categories,
                        source_types=source_types,
                        bullets=source_bullets,
                        description=source_description,
                    )
                    if preset:
                        if not resolved_photo:
                            customization = remove_option_choosers(customization)
                    elif excluded_blanket_signal:
                        sync_blockers.append(
                            f"Phát hiện dấu hiệu thảm picnic / lót ngồi ngoài trời hoặc chăn chuyên dụng ({excluded_blanket_signal}), "
                            "không phù hợp preset Blanket (Fleece/Sherpa) của Jeminise."
                        )
                    elif self.settings.use_product_profiles is False:
                        sync_blockers.append("Chưa xác định được loại sản phẩm. Chọn Bedding hoặc Blanket rồi cào lại mẫu này.")
                    else:
                        # Defer product-type selection to AI visual classification (images + leaf breadcrumb)
                        # instead of trusting keyword-stuffed seller titles/descriptions.
                        final_variants = []
                        preset = None
                        product_profile_resolution = "pending_ai"
            else:
                final_variants = [] if sync_blockers else expand_paid_variants(
                    base_variants,
                    customization,
                    max_variants=min(100, getattr(self.settings, "max_matrix_variants", 100)),
                    warnings=warnings,
                    customization_by_asin=size_forms,
                    sync_blockers=sync_blockers,
                )
                preset = None
            media_by_identity: dict[str, dict[str, Any]] = {}
            ordered_media_variants = [representative, *(variant for variant in source_variants if variant is not representative)]
            for variant in ordered_media_variants:
                for media in variant.get("media", []):
                    identity = str(media.get("amazonImageId") or media.get("url") or "")
                    if identity:
                        media_by_identity.setdefault(identity, deepcopy(media))
            for media in family.get("media", []):
                media_source_asin = media.get("sourceAsin")
                if media_source_asin in source_asins:
                    identity = str(media.get("amazonImageId") or media.get("url") or "")
                    if identity:
                        media_by_identity.setdefault(identity, deepcopy(media))
            if (
                not media_by_identity
                and split_attribute is None
                and all((variant.get("diagnostics") or {}).get("fetchMode") != "failed" for variant in source_variants)
            ):
                for media in family.get("media", []):
                    identity = str(media.get("amazonImageId") or media.get("url") or "")
                    if identity:
                        media_by_identity.setdefault(identity, deepcopy(media))
            product_media = list(media_by_identity.values())
            for media_index, media in enumerate(product_media):
                media["isMain"] = media_index == 0
            remaining_dimensions = self._source_variant_dimensions(source_variants)
            if mapped_split_attribute:
                remaining_dimensions.pop(mapped_split_attribute, None)
            matrix = deepcopy(family["variantMatrix"])
            matrix["dimensions"] = remaining_dimensions
            remaining_expected = (
                len(source_variants) if matrix.get("complete") is True
                else prod(max(1, len(values)) for values in remaining_dimensions.values())
            )
            matrix["expectedCount"] = remaining_expected
            matrix["discoveredCount"] = len(source_variants)
            was_capped = (
                family["variantMatrix"].get("complete") is False
                and family["variantMatrix"].get("discoveredCount", 0) >= family["variantMatrix"].get("safetyCap", 500)
            )
            matrix["complete"] = bool(not was_capped and len(source_variants) >= remaining_expected)
            if not matrix["complete"]:
                warnings.append(f"Variant matrix is incomplete (discovered {matrix['discoveredCount']} of {matrix['expectedCount']}, cap {matrix['safetyCap']}).")
            products.append({
                "id": group_key, "asin": representative["asin"], "parentAsin": family["parentAsin"],
                "canonicalUrl": f"https://www.amazon.com/dp/{representative['asin']}",
                "sourceTitle": family["sourceTitle"], "title": title, "description": description,
                "bulletPoints": deepcopy(bullet_points), "categories": deepcopy(categories),
                "leafCategory": categories[-1] if categories else None,
                **profile_evidence,
                **({"productProfileResolution": product_profile_resolution} if product_profile_resolution else {}),
                "productDetails": deepcopy(product_details), "media": product_media,
                "sourceVariants": [{
                    key: deepcopy(variant.get(key))
                    for key in (
                        "asin", "url", "options", "price",
                        "media", "customizationFingerprint", "priceInference", "warnings", "diagnostics",
                    )
                    if key != "diagnostics" or variant.get("diagnostics") is not None
                } for variant in source_variants],
                "variants": final_variants, "variantMatrix": matrix, "customization": customization,
                **({"syncBlockers": sync_blockers} if sync_blockers else {}),
                "customizationAuditSource": customization_audit_source,
                # The product owns its representative's form. Child forms retain each size's price evidence.
                **({"customizationByAsin": size_forms} if size_forms is not None else {}),
                "splitContext": {"attribute": split_attribute, "value": split_value, "groupKey": group_key, "sourceAsins": source_asins},
                "sourceKey": (
                    f"amazon:{family['parentAsin']}:"
                    f"{str(split_attribute or 'none').strip().casefold()}:"
                    f"{str(split_value or 'none').strip().casefold()}"
                ),
                "preset": preset, "chillgenPresetLocked": bool(uses_chillgen_preset and chillgen_operator_preset(self.settings.product_type) and preset), "warnings": sorted(set(warnings)), "diagnostics": deepcopy(family["diagnostics"]),
            })
        return products

    @bounded_method("job", "job_timeout_seconds")
    def run(
        self,
        *,
        job_id: str,
        sources: list[str],
        on_input_complete: InputCompletionCallback | None = None,
        on_product_complete: ProductCompletionCallback | None = None,
        write_export: bool = True,
        trace_contexts: dict[str, dict[str, Any]] | None = None,
        on_telemetry: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any]:
        started_at = _now_iso()
        started_time = time.monotonic()
        errors: list[dict[str, Any]] = []
        normalized_inputs: list[NormalizedInput] = []
        seen_asins: set[str] = set()
        if len(sources) > 200:
            raise ValueError("A batch may contain at most 200 inputs.")
        for source in sources:
            try:
                normalized = normalize_amazon_input(source)
                if normalized.asin not in seen_asins:
                    seen_asins.add(normalized.asin)
                    normalized_inputs.append(normalized)
            except ValueError as error:
                errors.append({
                    "source": source, "code": "INVALID_INPUT", "status": "invalid_asin",
                    "reason": "invalid_format", "message": _exception_message(error), "retryable": False,
                })
        rejected_inputs = len(errors)
        products: list[dict[str, Any]] = []
        completed_asins: list[str] = []
        failed_asins: list[str] = []
        retryable_asins: list[str] = []
        non_retryable_asins: list[str] = []
        completed = 0
        self._initialize_progress(normalized_inputs)

        def crawl_one_body(normalized: NormalizedInput) -> tuple[NormalizedInput, list[dict[str, Any]], dict[str, list[str]]]:
            self._check_cancelled()
            emitted_product_ids: set[str] = set()

            def product_completed(product: dict[str, Any]) -> None:
                if on_product_complete is None:
                    return
                emitted_product_ids.add(str(product.get("id") or ""))
                on_product_complete({
                    "source": normalized.source,
                    "asin": normalized.asin,
                    "product": deepcopy(product),
                    "completedAt": _now_iso(),
                })

            options = {"on_product_complete": product_completed} if on_product_complete is not None else {}
            previous = (trace_contexts or {}).get(normalized.asin, {})
            for field, option in (("unverifiedOfferAsins", "unverified_offers"), ("deferredAccessAsins", "deferred_access"),
                                  ("unresolvedAccessAsins", "unresolved_access")):
                checks = previous.get(field)
                if isinstance(checks, list) and checks:
                    options[option] = frozenset(asin for asin in checks if isinstance(asin, str))
            family = self._crawl_family(normalized, **options)
            family_products = self._products_from_family(family, requested_asin=normalized.asin)
            if on_product_complete is not None:
                for product in family_products:
                    product_id = str(product.get("id") or "")
                    if product_id in emitted_product_ids or self._product_publish_blockers(product):
                        continue
                    product_completed(product)
            if (
                family.get("customizationChecked") is not None
                and self._family_requires_partial_failure(family, family_products)
            ):
                asin_status = self._family_asin_status(family)
                failures = [
                    failure
                    for variant in family.get("sourceVariants", [])
                    if variant["asin"] in asin_status["retryableAsins"]
                    if (failure := self.cache.load_failure(
                        f"{variant['asin']}:{self.settings.amazon_zip}:us-v1"
                    )) is not None
                ]
                terminal_failures = [
                    failure
                    for variant in family.get("sourceVariants", [])
                    if variant["asin"] in asin_status["nonRetryableAsins"]
                    if (failure := self.cache.load_failure(
                        f"{variant['asin']}:{self.settings.amazon_zip}:us-v1"
                    )) is not None
                ]
                matrix = family.get("variantMatrix", {})
                is_capped = matrix.get("complete") is False and matrix.get("discoveredCount", 0) >= matrix.get("safetyCap", 500)
                only_skipped_products = bool(asin_status["failedAsins"]) and all(
                    excluded_offer(variant) for variant in family.get("sourceVariants", [])
                    if variant.get("asin") in asin_status["failedAsins"]
                )
                has_missing_product = any(variant.get("productNotFound") for variant in family.get("sourceVariants", []))
                retryable = not is_capped and not only_skipped_products and bool(
                    asin_status["retryableAsins"] or matrix.get("complete") is False
                )
                terminal_failure = terminal_failures[0] if terminal_failures else None
                customize_review_asins = {v["asin"] for v in family["sourceVariants"] if v.get("customizationNeedsReview")}
                retry_after = max(
                    (failure["retryAfter"] for failure in failures),
                    default=(datetime.now(timezone.utc) + timedelta(seconds=30)).isoformat() if retryable else (
                        terminal_failure["retryAfter"] if terminal_failure else None
                    ),
                )
                unverified_offers = [variant for variant in family["sourceVariants"] if variant.get("offerUnverified")]
                if unverified_offers:
                    asin_status["unverifiedOfferAsins"] = sorted(v["asin"] for v in unverified_offers)
                deferred = [v for v in family["sourceVariants"] if v.get("accessDeferredUntil")]
                unresolved = sorted(v["asin"] for v in family["sourceVariants"] if v.get("accessRecheckExhausted"))
                access_resume_at = max((until for v in family["sourceVariants"]
                                        if (until := v.get("accessDeferredUntil") or v.get("accessResumeAt"))), default=None)
                if unresolved:
                    asin_status["unresolvedAccessAsins"] = unresolved
                if deferred:
                    asin_status["deferredAccessAsins"] = sorted(v["asin"] for v in deferred)
                    retryable = True
                    retry_after = max([v["accessDeferredUntil"] for v in deferred] + [f["retryAfter"] for f in failures])
                    reason, code = "access_cooldown", "ACCESS_BLOCKED"
                elif unresolved and not retryable:
                    reason, code, retry_after = "access_recheck_exhausted", "ACCESS_BLOCKED", None
                elif only_skipped_products and unverified_offers:
                    reason, code = "offer_unverified", "OFFER_UNVERIFIED"
                    retry_after = None  # An unverified price belongs to this job, including when a sibling is out of stock.
                elif only_skipped_products and any(variant.get("productAccessBlocked") for variant in family.get("sourceVariants", [])):
                    reason, code = "captcha_skipped", "CAPTCHA_SKIPPED"
                    retry_after = datetime.now(timezone.utc).isoformat()
                elif only_skipped_products:
                    reason, code = ("not_found", "NOT_FOUND") if has_missing_product else ("product_unavailable", "PRODUCT_UNAVAILABLE")
                    if not has_missing_product or asin_status["completedAsins"]:
                        retry_after = None
                elif any(failure.get("reason") == "captcha" for failure in failures):
                    reason, code = "captcha", "PARTIAL_CRAWL"
                elif any(failure.get("reason") in {"http_429", "http_503"} for failure in failures):
                    reason, code = next(failure["reason"] for failure in failures if failure.get("reason") in {"http_429", "http_503"}), "PARTIAL_CRAWL"
                elif is_capped:
                    reason, code = "variant_limit", "PARTIAL_CRAWL"
                elif (not asin_status["failedAsins"] and matrix.get("complete") is True
                      or customize_review_asins and not retryable and customize_review_asins == set(asin_status["failedAsins"])):
                    reason, code = "customization_incomplete", "PARTIAL_CRAWL"
                elif asin_status["retryableAsins"] and asin_status["nonRetryableAsins"]:
                    reason, code = "mixed_failures", "PARTIAL_CRAWL"
                elif terminal_failure and not retryable:
                    reason, code = terminal_failure["reason"], terminal_failure["status"].upper()
                else:
                    reason, code = "incomplete", "PARTIAL_CRAWL"
                raise PartialCrawlError(
                    family_products, retry_after,
                    retryable=retryable, reason=reason, code=code,
                    asin_status=asin_status,
                    offer_warnings=[f"{v['asin']} ({v['warnings'][0]})" for v in unverified_offers],
                    timeout_details={
                        **({"accessResumeAt": access_resume_at} if access_resume_at else {}),
                        **next(({key: failure[key] for key in TIMEOUT_FIELDS if key in failure} for failure in failures + terminal_failures if failure.get("stage")), {}),
                        **({"notFoundConfirmed": True} if only_skipped_products and has_missing_product else {}),
                    },
                )
            return normalized, family_products, self._family_asin_status(family)

        def input_context(normalized: NormalizedInput) -> dict[str, Any]:
            supplied = (trace_contexts or {}).get(normalized.asin, {})
            request_id = str(supplied.get("requestId") or _stable_token(job_id, normalized.asin))
            return {"jobId": job_id, "taskId": supplied.get("taskId", request_id),
                    "agentId": supplied.get("agentId", "local"), "leaseId": supplied.get("leaseId", "local"),
                    "requestId": request_id, "familyRequestId": request_id,
                    "taskAttempt": supplied.get("taskAttempt", 1), "attempt": 1,
                    "asin": normalized.asin, "rootAsin": normalized.asin,
                    "cacheKey": f"{normalized.asin}:{self.settings.amazon_zip}:us-v1", "stage": "family"}

        def telemetry(event: dict[str, Any]) -> None:
            write_log(self.root / ".runtime" / "logs" / "crawler-trace.jsonl", event)
            if on_telemetry is not None:
                on_telemetry(event)

        def crawl_one(normalized: NormalizedInput) -> tuple[NormalizedInput, list[dict[str, Any]], dict[str, list[str]]]:
            with trace_scope(on_event=telemetry, **input_context(normalized)):
                began = time.monotonic()
                emit_event("family_started", result="running")
                outcome = "completed"
                failure_details = {}
                try:
                    return crawl_one_body(normalized)
                except PartialCrawlError as error:
                    outcome = "partial"
                    failure_details = {"reason": error.reason, "isRetryable": error.retryable}
                    raise
                except BaseException as error:
                    policy = classify_crawl_failure(error) if isinstance(error, Exception) else {}
                    outcome = "cancelled" if isinstance(error, InterruptedError) else policy.get("status", "error")
                    failure_details = {"error": _exception_message(error), "reason": policy.get("reason"),
                                       "isRetryable": policy.get("retryable")}
                    if outcome == "parser_error" and not isinstance(error, CachedCrawlFailure):
                        emit_event("parser_failure", result="parser_error")
                    raise
                finally:
                    emit_event("family_completed", result=outcome, durationMs=round((time.monotonic() - began) * 1000), **failure_details)

        product_worker_count = effective_product_threads(len(normalized_inputs), self.settings)
        self._report_progress(
            phase="product",
            completed=0,
            total=len(normalized_inputs),
            message=(
                f"Đang cào 0/{len(normalized_inputs)} Amazon products với "
                f"{product_worker_count} product workers..."
            ),
        )
        with concurrent.futures.ThreadPoolExecutor(max_workers=product_worker_count) as executor:
            futures = {executor.submit(contextvars.copy_context().run, crawl_one, normalized): (normalized, time.monotonic()) for normalized in normalized_inputs}
            for future in concurrent.futures.as_completed(futures):
                normalized, input_started_time = futures[future]
                item_status = "completed"
                item_message = "Đã hoàn tất sản phẩm."
                family_products: list[dict[str, Any]] = []
                input_errors: list[dict[str, Any]] = []
                asin_status = {
                    "completedAsins": [], "failedAsins": [],
                    "retryableAsins": [], "nonRetryableAsins": [],
                }
                try:
                    _, family_products, asin_status = future.result()
                    products.extend(family_products)
                except InterruptedError:
                    self.cancel_event.set()
                    item_status = "cancelled"
                    item_message = "Đã dừng xử lý sản phẩm."
                except PartialCrawlError as error:
                    family_products = error.products
                    asin_status = error.asin_status
                    products.extend(family_products)
                    input_error = {
                        **error.timeout_details,
                        "source": normalized.source, "code": error.code, "status": "partial",
                        "reason": error.reason, "message": _exception_message(error),
                        "retryable": error.retryable, "retryAfter": error.retry_after,
                        **asin_status,
                        **({"isRetryable": error.retryable} if error.timeout_details else {}),
                    }
                    errors.append(input_error)
                    input_errors.append(input_error)
                    item_status = "failed"
                    item_message = str(error) if error.reason in {"product_unavailable", "not_found", "captcha_skipped", "customization_incomplete", "offer_unverified", "access_cooldown", "access_recheck_exhausted"} else (
                        "Cào chưa đủ dữ liệu; sẽ thử lại phần thiếu." if error.retryable else "Cào chưa đủ dữ liệu; cần kiểm tra, không tự thử lại."
                    )
                except Exception as error:
                    policy = classify_crawl_failure(error)
                    asin_status = {
                        "completedAsins": [], "failedAsins": [normalized.asin],
                        "retryableAsins": [normalized.asin] if policy["retryable"] else [],
                        "nonRetryableAsins": [] if policy["retryable"] else [normalized.asin],
                    }
                    if isinstance(error, AmazonAccessCooldown):
                        asin_status["deferredAccessAsins"] = [normalized.asin]
                        policy["accessResumeAt"] = error.retry_at()
                        failure = {**policy, "retryAfter": policy["accessResumeAt"]}
                    elif isinstance(error, AmazonAccessUnresolved):
                        asin_status["unresolvedAccessAsins"] = [normalized.asin]
                        if error.resume_at:
                            policy["accessResumeAt"] = error.resume_at
                        failure = {**policy, "retryAfter": None}
                    elif isinstance(error, CachedCrawlFailure):
                        failure = error.failure
                    elif policy.get("stage") == "job" or isinstance(error, PlaywrightUnavailable):
                        failure = {**policy, "retryAfter": None}
                    else:
                        failure = self.cache.save_failure(
                            f"{normalized.asin}:{self.settings.amazon_zip}:us-v1",
                            status=policy["status"], reason=policy["reason"],
                            retry_after_seconds=policy["retryAfterSeconds"],
                            details={key: policy[key] for key in (*TIMEOUT_FIELDS, *RETRY_FIELDS) if key in policy},
                        )
                    input_error = {
                        "source": normalized.source, "code": "CRAWL_TIMEOUT" if policy.get("stage") else policy["status"].upper(),
                        "status": policy["status"], "reason": policy["reason"],
                        "retryAfter": failure["retryAfter"], "message": _exception_message(error),
                        "retryable": policy["retryable"], **asin_status,
                        **({"accessResumeAt": policy["accessResumeAt"]} if policy.get("accessResumeAt") else {}),
                        **{key: failure[key] for key in (*TIMEOUT_FIELDS, *RETRY_FIELDS) if key in failure},
                    }
                    errors.append(input_error)
                    input_errors.append(input_error)
                    item_status = "failed"
                    item_message = f"Cào thất bại: {_exception_message(error)}"
                completed_asins.extend(asin_status["completedAsins"])
                failed_asins.extend(asin_status["failedAsins"])
                retryable_asins.extend(asin_status["retryableAsins"])
                non_retryable_asins.extend(asin_status["nonRetryableAsins"])
                completed += 1
                self._report_progress(
                    phase="product",
                    completed=completed,
                    total=len(normalized_inputs),
                    message=f"Đã xử lý {completed}/{len(normalized_inputs)} products.",
                    source=normalized.source,
                    item_updates={"status": item_status, "message": item_message, "activeVariants": []},
                )
                if on_input_complete is not None:
                    on_input_complete({
                        **input_context(normalized),
                        "source": normalized.source,
                        "asin": normalized.asin,
                        "status": item_status,
                        "products": deepcopy(family_products),
                        "errors": deepcopy(input_errors),
                        "warnings": sorted({
                            warning
                            for product in family_products
                            for warning in product.get("warnings", [])
                        }),
                        "completedAt": _now_iso(),
                        "durationMs": round((time.monotonic() - input_started_time) * 1000),
                        **asin_status,
                    })
        products_by_id = {product["id"]: product for product in products}
        products = list(products_by_id.values())
        status = "cancelled" if self.cancel_event.is_set() else ("partial" if errors else "completed")
        completed_at = _now_iso()
        output: dict[str, Any] = {
            "version": SCHEMA_VERSION, "jobId": job_id, "status": status,
            "startedAt": started_at, "completedAt": completed_at, "settings": self.settings.api_dict(),
            "products": products, "errors": errors,
            "completedAsins": sorted(set(completed_asins)),
            "failedAsins": sorted(set(failed_asins)),
            "retryableAsins": sorted(set(retryable_asins)),
            "nonRetryableAsins": sorted(set(non_retryable_asins)),
            "warnings": sorted(set(self.proxy_warnings) | {warning for product in products for warning in product.get("warnings", [])}),
            "statistics": {
                "requestedInputs": len(sources), "acceptedInputs": len(normalized_inputs),
                "rejectedInputs": rejected_inputs, "products": len(products),
                "sourceVariants": sum(len(product["sourceVariants"]) for product in products),
                "finalVariants": sum(len(product["variants"]) for product in products),
                "durationMs": round((time.monotonic() - started_time) * 1000),
            },
            "exportFilename": None,
        }
        if status != "cancelled" and write_export:
            output["exportFilename"] = self._write_export(output)
        return output

    def _write_export(self, output: dict[str, Any]) -> str:
        self._report_progress(phase="export", message="Đang ghi JSON export...")
        export_directory = self.root / "exports"
        export_directory.mkdir(parents=True, exist_ok=True)
        timestamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        filename = f"amazon-crawl-{timestamp}-{output['jobId']}.json"
        target = export_directory / filename
        payload = deepcopy(output)
        payload["exportFilename"] = filename
        fd, temporary_name = tempfile.mkstemp(prefix=".amazon-export-", suffix=".tmp", dir=export_directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, ensure_ascii=False, indent=2)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary_name, target)
        finally:
            if os.path.exists(temporary_name):
                os.unlink(temporary_name)
        self.progress({"phase": "export", "completed": 1, "total": 1, "message": "Đã ghi JSON export."})
        return filename

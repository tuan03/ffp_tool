"""Normalize Amazon Custom configuration and migrate paid choices to variants."""

from __future__ import annotations

import hashlib
import itertools
import json
import re
from copy import deepcopy
from decimal import Decimal, InvalidOperation
from typing import Any, Callable

from .customization_colors import is_customization_color, without_color_fee
from .design_choices import (
    choice_dependencies, component_type as _component_type, identifier as _identifier, label as _label,
    option_cost as _additional_cost, priced_selections, project_design_choices,
)

OPTION_CHOOSER = "OptionChooserComponent"
SCHEMA_VERSION = 1

_NO_PRINT_RE = re.compile(r"\bno\s*(?:[-_]\s*)?print\b", re.I)
_MINI_SIZE_RE = re.compile(r"\bmini(?:[-_\s]*size)\b", re.I)
_UNAVAILABLE_RE = re.compile(
    r"\b(?:out\s*(?:[-_]\s*)?of\s*(?:[-_]\s*)?stock|sold[-_\s]*out|"
    r"currently[-_\s]+unavailable|temporarily[-_\s]+unavailable|not[-_\s]+available|unavailable)\b",
    re.I,
)
_PREAUREM_SMALL_RE = re.compile(r"small", re.I)
_PREAUREM_SIZE_LABELS: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(r"(?<![A-Za-z0-9])4\s*x[\s-]*large(?![A-Za-z0-9])", re.I),
        '4X-Large (16.1" W x 13.4" H x 7.5" D)',
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])x[\s-]*large(?![A-Za-z0-9])", re.I),
        'X-Large (16.1" W x 13.4" H x 7.5" D)',
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])large(?![A-Za-z0-9])", re.I),
        'Large (13.8" W x 10.6" H x 5.5" D)',
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])medium(?![A-Za-z0-9])", re.I),
        'Medium (11.4" W x 7.9" H x 4.7" D)',
    ),
)
_PREAUREM_BACKGROUND_RE = re.compile(
    r"\b(?:remove|erase|delete|strip|clear|cut\s*out|transparent)\s+(?:the\s+|photo\s+|image\s+|picture\s+)?background\b"
    r"|\bbackground\s+removal\b"
    r"|\b(?:bag|handbag|leather|canvas|pattern|choose|select|pick|change|custom)\s+(?:your\s+)?(?:handbag\s+|bag\s+)?background\b"
    r"|\bbackground\s+(?:and\s+bottom\s+)?(?:color|colour|style|pattern|option|choice|theme|design|leather|print)\b",
    re.I,
)
_PREAUREM_NON_VARIANT_SIZE_RE = re.compile(
    r"\b(?:font|text|letter|photo|image|picture|name|print|monogram)\s+size\b",
    re.I,
)
_PREAUREM_VARIANT_CHOOSER_LABEL_RE = re.compile(
    r"\b(?:choose|select|pick)?\s*(?:the\s+|your\s+|bag\s+|handbag\s+)?size\b"
    r"|\b(?:choose|select|pick)?\s*(?:the\s+|your\s+)?(?:material|leather(?:\s+type|\s+material)?|fabric)\b"
    r"|\bwallets?\b"
    r"|\bnumber\s+of\s+items?\b|\bitem\s+count\b|\bquantity\b"
    r"|\b(?:choose|select)\s+(?:your\s+)?customization\s+type\b",
    re.I,
)
_PREAUREM_TYPE_CHOOSER_LABEL_RE = re.compile(
    r"\b(?:choose|select)\s+(?:your\s+)?(?:product|bag)\s+type\b|\bchoose\s+type\b",
    re.I,
)
_PREAUREM_VARIANT_CHOOSER_OPTION_RE = re.compile(
    r"^\s*(?:x[\s-]*small|small|medium|large|x[\s-]*large|xl|4x[\s-]*large|pu\s+leather|twill\s+faux\s+leather|top\s+grain\s+leather|genuine\s+leather|only\s+custom\s+text|no\s+design|handbag\s+only|bag\s+only|handbag\s*\+\s*wallet|bag\s*\+\s*wallet|wallet\s+only|handbag|wallet)\b",
    re.I,
)
_CHILLGEN_VARIANT_CHOOSER_LABEL_RE = re.compile(
    r"\b(?:choose|select|pick)?\s*(?:the\s+|your\s+|rug\s+|mat\s+|doormat\s+|runner\s+)?(?:size|sizes|dimension|dimensions)\b"
    r"|\b(?:choose|select|pick)?\s*(?:the\s+|your\s+|rug\s+|mat\s+)?(?:shape|backing|thickness|pile|material|fabric)\b"
    r"|\b(?:choose|select|pick)?\s*(?:the\s+|your\s+)?(?:rug\s+|mat\s+)?set\b"
    r"|\bnumber\s+of\s+items?\b|\bitem\s+count\b|\bquantity\b",
    re.I,
)
_CHILLGEN_TYPE_CHOOSER_LABEL_RE = re.compile(
    r"\b(?:choose|select)\s+(?:your\s+)?(?:product|rug|mat)\s+type\b|\bchoose\s+type\b",
    re.I,
)
_CHILLGEN_VARIANT_CHOOSER_OPTION_RE = re.compile(
    r"^\s*(?:"
    r"(?:xx|x|2x|3x)?[\s-]*(?:small|medium|large|xs|sm|md|lg|xl|2xl)\b"
    r"|\d+(?:\.\d+)?\s*(?:\"|''|in(?:ch(?:es)?)?|'|ft|feet|cm)?\s*(?:x|×|by)\s*\d+(?:\.\d+)?"
    r"|(?:round|rectangular|rectangle|runner|doormat|door\s*mat|area\s+rug|kitchen\s+mat|rug\s+set(?:\s+\d+)?|2[\s-]*(?:piece|pcs?)|non[\s-]*slip\s+backing|rubber\s+backing|flannel|velvet|faux\s+wool|polyester|low\s+pile|thick)\b"
    r")",
    re.I,
)


def money(value: Any, default: Decimal = Decimal("0")) -> dict[str, Any]:
    if isinstance(value, dict):
        raw = str(value.get("raw") or value.get("formattedPrice") or value.get("price") or "").strip()
        amount_value = value.get("amount", value.get("value", raw))
        currency = str(value.get("currency") or value.get("currencyCode") or "USD")
    else:
        raw, amount_value, currency = str(value or "").strip(), value, "USD"
    try:
        cleaned = re.sub(r"[^0-9.\-]", "", str(amount_value or ""))
        amount = Decimal(cleaned) if cleaned not in {"", "-", "."} else default
    except InvalidOperation:
        amount = default
    return {"raw": raw or f"${amount:.2f}", "amount": float(amount), "currency": currency}


def _image(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    url = value.get("imageUrl") or value.get("url")
    if not url:
        return None
    dimension = value.get("dimension") if isinstance(value.get("dimension"), dict) else {}
    return {"url": str(url), "width": value.get("width", dimension.get("width")), "height": value.get("height", dimension.get("height"))}


def _default_option_id(component: dict[str, Any]) -> str:
    for key in ("defaultOptionIdentifier", "defaultOptionId", "selectedOptionIdentifier", "selectedOptionId", "initialOptionIdentifier", "initialOptionId"):
        if component.get(key):
            return str(component[key])
    options = component.get("options") if isinstance(component.get("options"), list) else []
    for option in options:
        if isinstance(option, dict) and any(option.get(key) for key in ("selected", "isSelected", "default", "isDefault")):
            return _identifier(option)
    return ""


def _is_true_flag(value: Any) -> bool:
    if value is True or value == 1:
        return True
    return isinstance(value, str) and value.strip().casefold() in {"1", "true", "yes"}


def _is_false_flag(value: Any) -> bool:
    if value is False or value == 0:
        return True
    return isinstance(value, str) and value.strip().casefold() in {"0", "false", "no"}


def _option_search_text(option: dict[str, Any], fallback_label: str) -> str:
    text = " ".join(
        str(option.get(key) or "")
        for key in ("label", "name", "value", "displayName", "availability", "status", "inventoryStatus")
    ).strip() or fallback_label
    return text.replace("_", " ")


def _is_no_print(option: dict[str, Any], label: str) -> bool:
    return bool(_NO_PRINT_RE.search(_option_search_text(option, label)))


def _is_mini_size(option: dict[str, Any], label: str) -> bool:
    return bool(_MINI_SIZE_RE.search(_option_search_text(option, label)))


def _is_unavailable(option: dict[str, Any], label: str) -> bool:
    unavailable_flags = (
        "disabled", "isDisabled", "outOfStock", "isOutOfStock", "isSoldOut", "unavailable",
    )
    available_flags = ("enabled", "available", "isAvailable", "inStock", "isInStock", "selectable", "isSelectable")
    return bool(
        any(_is_true_flag(option.get(key)) for key in unavailable_flags)
        or any(key in option and _is_false_flag(option.get(key)) for key in available_flags)
        or _UNAVAILABLE_RE.search(_option_search_text(option, label))
    )


def _normalize_options(component: dict[str, Any], add_asset: Callable[[dict[str, Any] | None, str], dict[str, Any] | None]) -> list[dict[str, Any]]:
    candidates = component.get("options") or component.get("choices") or component.get("values") or []
    if isinstance(candidates, dict):
        candidates = list(candidates.values())
    normalized: list[dict[str, Any]] = []
    for index, candidate in enumerate(candidates if isinstance(candidates, list) else []):
        option = candidate if isinstance(candidate, dict) else {"label": candidate}
        label = _label(option, f"Option {index + 1}")
        if _is_no_print(option, label) or _is_mini_size(option, label) or _is_unavailable(option, label):
            continue
        normalized.append({
            "id": _identifier(option, str(option.get("value") or index)), "label": label,
            "price": money(_additional_cost(option)), "isAvailable": True,
            "overlayImage": add_asset(_image(option.get("overlayImage")), "overlay"),
            "thumbnailImage": add_asset(_image(option.get("thumbnailImage")), "thumbnail"),
        })
    return normalized


def _find_config_root(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, dict):
        if isinstance(raw.get("sellerConfigComponents"), (dict, list)):
            return raw
        for child in raw.values():
            found = _find_config_root(child)
            if found is not None:
                return found
    elif isinstance(raw, list):
        for child in raw:
            found = _find_config_root(child)
            if found is not None:
                return found
    return None


def customization_form_signature(raw: Any) -> str | None:
    """Compare seller forms across offers, retaining unfamiliar seller fields and references."""
    config = _find_config_root(raw)
    if not config or not config["sellerConfigComponents"]:
        return None
    offer_fields = {"asin", "sku", "sellerConfigVersion", "offerListingId", "csrfToken", "referrer"}
    form = {key: value for key, value in config.items() if key not in offer_fields}
    if isinstance(form.get("buybox"), dict):
        # The base price is validated on each child. Option prices remain part of the form.
        buybox = {key: value for key, value in form["buybox"].items() if key != "basePrice"}
        if isinstance(buybox.get("addToCartParams"), dict):
            buybox["addToCartParams"] = {key: value for key, value in buybox["addToCartParams"].items()
                                        if key not in {"offerListingId", "sellerConfigVersionId"}}
        form["buybox"] = buybox
    components = deepcopy(form["sellerConfigComponents"])
    form["sellerConfigComponents"] = components
    declarations: dict[str, list[dict[str, Any]]] = {}

    def collect_identifiers(node: Any) -> None:
        if isinstance(node, list):
            for child in node:
                collect_identifiers(child)
        elif isinstance(node, dict):
            identifier = node.get("identifier")
            if (_component_type(node).endswith("Component") and isinstance(identifier, str)
                    and re.fullmatch(r"[A-Za-z0-9_-]+", identifier)
                    and ("type" in node or "componentType" in node or "__typename" in node)):
                declarations.setdefault(identifier, []).append(node)
                node["identifier"] = None
            for child in node.values():
                collect_identifiers(child)

    collect_identifiers(components)
    content = json.dumps(form, sort_keys=True, separators=(",", ":"))
    # Keep an ID whenever a rule, asset, unknown field or another declaration can depend on it.
    for identifier, nodes in declarations.items():
        if len(nodes) > 1 or identifier in content:
            for node in nodes:
                node["identifier"] = identifier
    content = json.dumps(form, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def scoped_seller_components(raw: Any) -> Any:
    """Keep the seller's control definitions, separate from the offer and checkout/session payload."""
    config = _find_config_root(raw)
    return deepcopy(project_design_choices(config["sellerConfigComponents"], _is_unavailable)[0]) if config else None


def normalize_customization(raw: Any) -> tuple[dict[str, Any] | None, list[str]]:
    if not isinstance(raw, (dict, list)):
        return None, ["Customization payload is missing or malformed."]
    config = _find_config_root(raw)
    traversal_root: Any = config.get("sellerConfigComponents") if config is not None else raw
    traversal_root, design_selection = project_design_choices(traversal_root, _is_unavailable)
    source_config = config or (raw if isinstance(raw, dict) else {})
    preview = source_config.get("preview") if isinstance(source_config.get("preview"), dict) else {}
    preview_size = int(preview.get("previewSize") or 400)
    warnings: list[str] = []
    option_groups: list[dict[str, Any]] = []
    paid_groups: list[dict[str, Any]] = []
    text_inputs: list[dict[str, Any]] = []
    image_inputs: list[dict[str, Any]] = []
    font_groups: list[dict[str, Any]] = []
    color_groups: list[dict[str, Any]] = []
    surfaces: list[dict[str, Any]] = []
    placements: list[dict[str, Any]] = []
    conditional_rules: list[dict[str, Any]] = []
    control_order: list[dict[str, str]] = []
    component_parent: dict[str, str] = {}
    component_types: dict[str, str] = {}
    asset_map: dict[str, dict[str, Any]] = {}
    seen: set[int] = set()

    def add_asset(asset: dict[str, Any] | None, role: str) -> dict[str, Any] | None:
        if asset is None:
            return None
        url = str(asset["url"])
        if url not in asset_map:
            asset_map[url] = {**asset, "roles": []}
        if role not in asset_map[url]["roles"]:
            asset_map[url]["roles"].append(role)
        return asset

    def nearest_parent(component_id: str, wanted_type: str) -> str | None:
        current = component_id
        while current in component_parent:
            current = component_parent[current]
            if component_types.get(current) == wanted_type:
                return current
        return None

    def walk(value: Any, parent_id: str | None = None, ancestors: tuple[str, ...] = (), surface_id: str | None = None, placement_id: str | None = None) -> None:
        if isinstance(value, list):
            for child in value:
                walk(child, parent_id, ancestors, surface_id, placement_id)
            return
        if not isinstance(value, dict) or id(value) in seen:
            return
        seen.add(id(value))
        component_type = _component_type(value)
        is_component = component_type != "UnknownComponent" and "Component" in component_type
        next_parent, next_ancestors = parent_id, ancestors
        next_surface, next_placement = surface_id, placement_id
        if is_component:
            component_id = _identifier(value, f"control-{len(component_types) + 1}")
            component_types[component_id] = component_type
            if parent_id:
                component_parent[component_id] = parent_id
            next_parent, next_ancestors = component_id, (*ancestors, component_id)
            label = _label(value, component_type)
            required = bool(value.get("isRequired") or value.get("required"))
            rules = value.get("conditionalDisplayRules") if isinstance(value.get("conditionalDisplayRules"), list) else []
            for rule in rules:
                if isinstance(rule, dict):
                    conditional_rules.append({"ownerComponentId": component_id, "dependentId": str(rule.get("dependentId") or ""), "matcher": deepcopy(rule.get("matcher") or {})})
            if component_type == "PreviewContainerComponent":
                surfaces.append({"id": component_id, "label": label, "baseImage": add_asset(_image(value.get("baseImage")), "base"), "maskImage": add_asset(_image(value.get("maskImage")), "mask"), "previewSize": preview_size})
                next_surface = component_id
            elif component_type == "PlacementContainerComponent":
                placements.append({"id": component_id, "label": label, "surfaceId": surface_id, "position": deepcopy(value.get("position") or {"x": 0, "y": 0}), "dimension": deepcopy(value.get("dimension") or {"width": preview_size, "height": preview_size}), "isFreePlacement": bool(value.get("isFreePlacement"))})
                next_placement = component_id
            elif component_type == OPTION_CHOOSER:
                options = _normalize_options(value, add_asset)
                # Do this before the paid/free split so the original control, order and rules survive.
                design_choice = design_selection and component_id in design_selection["choiceGroupIds"]
                if is_customization_color(label) and not design_choice:
                    label = without_color_fee(label)
                    for option in options:
                        option["label"] = without_color_fee(option["label"])
                        option["price"] = money(0)
                default_option_id = _default_option_id(value)
                available_option_ids = {str(option.get("id") or "") for option in options}
                if default_option_id not in available_option_ids:
                    default_option_id = str(options[0].get("id") or "") if required and options else ""
                control = {"id": component_id, "type": component_type, "label": label, "required": required, "defaultOptionId": default_option_id, "instructions": str(value.get("instructions") or ""), "options": options, "displayHint": "choice-grid" if options and all(option.get("thumbnailImage") or option.get("overlayImage") for option in options) else "select"}
                if design_choice or any(float(option["price"]["amount"]) > 0 for option in options):
                    if not required and not any(float(option["price"]["amount"]) == 0 for option in options):
                        options.insert(0, {"id": f"{component_id}__none", "label": "None", "price": money(0), "isAvailable": True, "overlayImage": None, "thumbnailImage": None})
                    paid_groups.append(control)
                else:
                    if not options:
                        warnings.append(f"Customization group '{label}' has no selectable options.")
                    option_groups.append(control)
                    control_order.append({"type": "option", "id": component_id})
            elif component_type == "TextInputComponent":
                control = {"id": component_id, "type": component_type, "label": label, "required": required, "minLength": int(value.get("minLength") or 0), "maxLength": int(value["maxLength"]) if value.get("maxLength") is not None else None, "maxLines": int(value.get("maxLines") or 1), "placeholder": str(value.get("placeholder") or ""), "instructions": str(value.get("instructions") or ""), "regexChoice": str(value.get("regexChoice") or ""), "placementId": placement_id, "groupId": nearest_parent(component_id, "ContainerComponent"), "ancestors": list(ancestors)}
                text_inputs.append(control); control_order.append({"type": "text", "id": component_id})
            elif component_type == "ImageInputComponent":
                control = {"id": component_id, "type": component_type, "label": label, "required": required, "instructions": str(value.get("instructions") or ""), "placementId": placement_id, "groupId": nearest_parent(component_id, "ContainerComponent"), "ancestors": list(ancestors)}
                image_inputs.append(control); control_order.append({"type": "image", "id": component_id})
            elif component_type == "FontChooserComponent":
                font_options = []
                for font in value.get("fontOptions", []) if isinstance(value.get("fontOptions"), list) else []:
                    if isinstance(font, dict):
                        font_url = str(font.get("fontUrl") or "")
                        if font_url: add_asset({"url": font_url, "width": None, "height": None}, "font")
                        font_options.append({"id": _identifier(font), "family": str(font.get("family") or font.get("name") or "Arial"), "fontType": str(font.get("fontType") or ""), "fontUrl": font_url})
                control = {"id": component_id, "type": component_type, "label": label, "required": required, "defaultFontId": str(value.get("defaultFontIdentifier") or ""), "options": font_options, "groupId": nearest_parent(component_id, "ContainerComponent"), "ancestors": list(ancestors)}
                font_groups.append(control); control_order.append({"type": "font", "id": component_id})
            elif component_type == "ColorChooserComponent":
                color_options = [{"id": _identifier(color), "name": str(color.get("name") or "Color"), "value": str(color.get("value") or "#000000")} for color in value.get("colorOptions", []) if isinstance(color, dict)] if isinstance(value.get("colorOptions"), list) else []
                control = {"id": component_id, "type": component_type, "label": label, "required": required, "defaultColorId": str(value.get("defaultColorIdentifier") or ""), "options": color_options, "groupId": nearest_parent(component_id, "ContainerComponent"), "ancestors": list(ancestors)}
                color_groups.append(control); control_order.append({"type": "color", "id": component_id})
        for child in value.values():
            walk(child, next_parent, next_ancestors, next_surface, next_placement)

    walk(traversal_root)
    product_image_url = str(source_config.get("productImageUrl") or "")
    if product_image_url:
        add_asset({"url": product_image_url, "width": None, "height": None}, "product")
    encoded = json.dumps(raw, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")
    paid_summary = [{"id": group["id"], "label": group["label"], "required": group["required"], "defaultOptionId": group.get("defaultOptionId", ""), "options": deepcopy(group.get("options", []))} for group in paid_groups]
    normalized = {
        "schemaVersion": SCHEMA_VERSION,
        "source": {"asin": str(source_config.get("asin") or ""), "marketplaceId": str(source_config.get("marketplaceId") or ""), "merchantId": str(source_config.get("merchantId") or ""), "sku": str(source_config.get("sku") or ""), "sellerConfigVersion": str(source_config.get("sellerConfigVersion") or "")},
        "product": {"productImageUrl": product_image_url, "previewSize": preview_size},
        "surfaces": surfaces, "optionGroups": option_groups,
        "textInputs": text_inputs, "imageInputs": image_inputs, "fontGroups": font_groups,
        "colorGroups": color_groups, "placements": placements,
        "conditionalRules": conditional_rules,
        "regexChoices": deepcopy(source_config.get("regexChoices") or {}),
        "controlOrder": control_order, "componentParent": component_parent, "componentTypes": component_types,
        "assets": list(asset_map.values()),
        "pricing": {"currencyCode": "USD", "mode": "product_variants", "paidOptionGroups": paid_summary},
        "fingerprint": hashlib.sha256(encoded).hexdigest()[:16],
    }
    if design_selection:
        normalized["pricing"]["designSelection"] = design_selection
        # A free choice that controls a paid branch also identifies the purchasable SKU.
        free = {group["id"]: group for group in option_groups}
        for group in paid_summary:
            for rule in choice_dependencies(normalized, group["id"]):
                controller = free.get(rule["matcher"].get("componentIdentifier"))
                if controller is not None:
                    if is_customization_color(controller["label"]):
                        # A dependent paid branch must still pass the normal pricing checks.
                        continue
                    del free[controller["id"]]
                    if not controller["required"] and not controller["defaultOptionId"]:
                        controller["options"].insert(0, {"id": f"{controller['id']}__none", "label": "None", "price": money(0)})
                    paid_summary.append(controller)
        migrated = {g["id"] for g in option_groups} - free.keys()
        if migrated:
            normalized["optionGroups"] = list(free.values())
            normalized["controlOrder"] = [entry for entry in control_order if entry["id"] not in migrated]
    return normalized, warnings


def _add_money(base: dict[str, Any] | None, surcharge: Decimal) -> dict[str, Any] | None:
    if base is None:
        return None
    amount = Decimal(str(base["amount"])) + surcharge
    return {"raw": f"${amount:.2f}", "amount": float(amount), "currency": str(base.get("currency") or "USD")}


def _paid_groups(customization: dict[str, Any] | None) -> list[dict[str, Any]]:
    if not customization:
        return []
    pricing = customization.get("pricing")
    if isinstance(pricing, dict) and isinstance(pricing.get("paidOptionGroups"), list):
        return pricing["paidOptionGroups"]
    legacy = customization.get("pricingGroups")
    return legacy if isinstance(legacy, list) else []


def _canonical_preaurem_size_label(label: str) -> str | None:
    for pattern, canonical_label in _PREAUREM_SIZE_LABELS:
        if pattern.search(label):
            return canonical_label
    return None


def apply_preaurem_size_profile(
    customization: dict[str, Any] | None,
) -> tuple[dict[str, Any] | None, list[str]]:
    if customization is None:
        return None, []
    profiled = deepcopy(customization)
    warnings: list[str] = []
    for group in _paid_groups(profiled):
        options = group.get("options")
        if not isinstance(options, list):
            continue
        filtered_options: list[dict[str, Any]] = []
        removed_small = False
        for option in options:
            if not isinstance(option, dict):
                continue
            label = str(option.get("label") or "")
            if _PREAUREM_SMALL_RE.search(label):
                removed_small = True
                continue
            canonical_label = _canonical_preaurem_size_label(label)
            filtered_options.append({**option, "label": canonical_label or label})
        group["options"] = filtered_options
        available_option_ids = {str(option.get("id") or "") for option in filtered_options}
        if str(group.get("defaultOptionId") or "") not in available_option_ids:
            group["defaultOptionId"] = (
                str(filtered_options[0].get("id") or "")
                if group.get("required") and filtered_options
                else ""
            )
        if removed_small and not filtered_options:
            group_label = str(group.get("label") or "Size")
            warnings.append(
                f"Customization group '{group_label}' has no Preaurem size options after removing Small."
            )
    return profiled, warnings


MAX_EXPANDED_VARIANTS = 100


def _evaluate_rule_match(rule: dict[str, Any], context_options: dict[str, str], context_ids: set[str]) -> bool:
    """Check if a conditional rule is satisfied given the selected options and option/component IDs."""
    dependent_id = str(rule.get("dependentId") or "").strip()
    if not dependent_id:
        return True

    lowered_context_ids = {i.lower() for i in context_ids}
    if dependent_id.lower() in lowered_context_ids:
        return True

    matcher = rule.get("matcher")
    if not matcher or not isinstance(matcher, dict):
        return any(dependent_id.lower() == str(v).lower() for v in context_options.values())

    expected_ids: set[str] = set()
    if matcher.get("optionId"):
        expected_ids.add(str(matcher["optionId"]).lower())
    if matcher.get("optionIdentifier"):
        expected_ids.add(str(matcher["optionIdentifier"]).lower())
    if matcher.get("value"):
        expected_ids.add(str(matcher["value"]).lower())
    if isinstance(matcher.get("values"), list):
        for v in matcher["values"]:
            expected_ids.add(str(v).lower())
    if matcher.get("equals"):
        expected_ids.add(str(matcher["equals"]).lower())

    match_type = str(matcher.get("type") or "").upper()

    active_val = None
    for k, v in context_options.items():
        if k.lower() == dependent_id.lower():
            active_val = str(v).lower()
            break

    lowered_context_vals = {str(v).lower() for v in context_options.values()}

    if expected_ids:
        matched = bool(
            expected_ids & lowered_context_ids
            or expected_ids & lowered_context_vals
            or (active_val and active_val in expected_ids)
            or any(any(exp in val for exp in expected_ids) for val in lowered_context_vals)
        )
        if match_type == "NOT_EQUALS":
            return not matched
        return matched

    return True


def _extract_dimension_keywords(text: str) -> set[str]:
    """Extract standard dimension keywords (sizes, types) from a label or ID."""
    tokens = set(re.findall(r"[a-zA-Z0-9]+", text.lower()))
    size_keywords = {
        "throw", "twin", "full", "queen", "king", "single", "double",
        "baby", "pet", "lap", "small", "medium", "large", "xl",
    }
    type_keywords = {"quilt", "fleece", "sherpa", "comforter", "duvet", "blanket"}
    return (tokens & size_keywords) | (tokens & type_keywords)


def _is_group_applicable_to_base(
    group: dict[str, Any],
    base_options: dict[str, Any],
    conditional_rules: list[dict[str, Any]],
    component_parent: dict[str, str],
) -> bool:
    """Determine if a paid option group is applicable to a specific base variant."""
    group_id = str(group.get("id") or "")
    group_label = str(group.get("label") or "")
    group_opt_text = " ".join(str(o.get("label") or "") for o in group.get("options", []))
    group_text = f"{group_id} {group_label} {group.get('instructions', '')} {group_opt_text}".lower()

    # 1. Check explicit conditional rules for this group
    group_rules = [r for r in conditional_rules if r.get("ownerComponentId") == group_id]
    context_options = {str(k): str(v) for k, v in base_options.items()}
    context_ids = {str(k) for k in base_options.keys()} | {str(v) for v in base_options.values()}

    for rule in group_rules:
        if not _evaluate_rule_match(rule, context_options, context_ids):
            return False

    # 2. Check parent hierarchy: if component has a parent that is conditioned
    parent_id = component_parent.get(group_id)
    if parent_id:
        parent_rules = [r for r in conditional_rules if r.get("ownerComponentId") == parent_id]
        for rule in parent_rules:
            if not _evaluate_rule_match(rule, context_options, context_ids):
                return False

    # 3. Check semantic mutual exclusion with base variant dimensions
    base_text = " ".join(f"{k} {v}" for k, v in base_options.items()).lower()
    base_kw = _extract_dimension_keywords(base_text)
    group_kw = _extract_dimension_keywords(group_text)

    sizes = {"throw", "twin", "full", "queen", "king", "single", "double"}
    base_sizes = base_kw & sizes
    group_sizes = group_kw & sizes

    if base_sizes and group_sizes and not (base_sizes & group_sizes):
        return False

    types = {"quilt", "fleece", "sherpa", "comforter", "duvet"}
    base_types = base_kw & types
    group_types = group_kw & types

    if base_types and group_types and not (base_types & group_types):
        return False

    return True


def _deduplicate_paid_groups(
    groups: list[dict[str, Any]],
    base_options: dict[str, Any],
) -> list[dict[str, Any]]:
    """
    If multiple groups share the exact same label (e.g. 5 groups named 'Thicker Quilt Upgrade'),
    they represent mutually exclusive groups for different tiers/sizes.
    Keep only the one most specifically matching the current base options, or at most one.
    """
    by_label: dict[str, list[dict[str, Any]]] = {}
    for g in groups:
        label = str(g.get("label") or "Option").strip()
        by_label.setdefault(label, []).append(g)

    result: list[dict[str, Any]] = []
    base_text = " ".join(f"{k} {v}" for k, v in base_options.items()).lower()
    base_kw = _extract_dimension_keywords(base_text)

    for group_list in by_label.values():
        if len(group_list) == 1:
            result.append(group_list[0])
            continue

        best_group = group_list[0]
        best_score = -1
        for g in group_list:
            g_opt_text = " ".join(str(o.get("label") or "") for o in g.get("options", []))
            g_text = f"{g.get('id', '')} {g.get('label', '')} {g.get('instructions', '')} {g_opt_text}".lower()
            g_kw = _extract_dimension_keywords(g_text)
            overlap = len(g_kw & base_kw)
            if overlap > best_score:
                best_score = overlap
                best_group = g

        result.append(best_group)

    return result


def expand_paid_variants(
    base_variants: list[dict[str, Any]],
    customization: dict[str, Any] | None,
    max_variants: int = MAX_EXPANDED_VARIANTS,
    warnings: list[str] | None = None,
    *,
    customization_by_asin: dict[str, dict[str, Any] | None] | None = None,
    sync_blockers: list[str] | None = None,
) -> list[dict[str, Any]]:
    forms = ([customization] if customization_by_asin is None else list(customization_by_asin.values()))
    if any((form or {}).get("pricing", {}).get("designSelection") for form in forms):
        try:
            return _expand_design_variants(base_variants, customization, customization_by_asin, max_variants)
        except ValueError as error:
            if sync_blockers is None:
                raise
            sync_blockers.append(str(error))
            return []
    if not base_variants or (customization_by_asin is None and not _paid_groups(customization)):
        return deepcopy(base_variants)

    # 1. Pre-calculate applicable groups and estimated variants for each base variant
    applicable_per_base: list[list[dict[str, Any]]] = []
    total_estimated = 0
    for base in base_variants:
        base_options = base.get("options", {})
        form = customization if customization_by_asin is None else customization_by_asin[base["sourceAsin"]]
        applicable = [
            g for g in _paid_groups(form)
            if _is_group_applicable_to_base(g, base_options, form.get("conditionalRules", []), form.get("componentParent", {}))
        ]
        applicable = _deduplicate_paid_groups(applicable, base_options)
        applicable_per_base.append(applicable)

        branch_count = 1
        for g in applicable:
            opts = g.get("options", [])
            branch_count *= max(1, len(opts))
        total_estimated += branch_count

    # 2. Circuit breaker check against safety limit (Shopify limit: 100 variants)
    if total_estimated > max_variants:
        warning_msg = (
            f"Customization variant explosion prevented: estimated {total_estimated} variants "
            f"exceeds maximum limit of {max_variants}. Preserved {len(base_variants)} base variants without paid options expansion."
        )
        if warnings is not None:
            warnings.append(warning_msg)
        if isinstance(customization, dict):
            custom_warnings = customization.setdefault("warnings", [])
            if isinstance(custom_warnings, list) and warning_msg not in custom_warnings:
                custom_warnings.append(warning_msg)
        return deepcopy(base_variants)

    # A personalization control may have the same label as an Amazon dimension (e.g. both are "Size").
    option_names = _variant_option_names(base_variants, applicable_per_base)

    # 3. Generate expanded variants per base variant
    expanded: list[dict[str, Any]] = []
    for base, applicable_groups in zip(base_variants, applicable_per_base):
        if not applicable_groups:
            expanded.append(deepcopy(base))
            continue

        option_sets = [group.get("options", []) for group in applicable_groups]
        if any(not options for options in option_sets):
            expanded.append(deepcopy(base))
            continue

        for selected_tuple in itertools.product(*option_sets):
            if len(expanded) >= max_variants:
                if warnings is not None:
                    warnings.append(f"Variants capped at safety limit of {max_variants}.")
                break
            expanded.append(_priced_variant(base, list(zip(applicable_groups, selected_tuple)), option_names, Decimal(0)))

    return expanded


def _variant_option_names(bases: list[dict], groups_per_base: list[list[dict]]) -> dict[str, str]:
    source_names = {name.casefold() for base in bases for name in base.get("options", {})}
    labels = dict.fromkeys(str(group["label"]) for groups in groups_per_base for group in groups)
    used_names = source_names | {label.casefold() for label in labels}
    names = {}
    for label in labels:
        name = label
        if label.casefold() in source_names:
            name = f"{label} (Customize)"
            sequence = 2
            while name.casefold() in used_names:
                name = f"{label} (Customize {sequence})"
                sequence += 1
            used_names.add(name.casefold())
        names[label] = name
    return names


def _priced_variant(base: dict, path: list[tuple[dict, dict]], names: dict[str, str], fixed: Decimal) -> dict:
    surcharge = sum((Decimal(str(option["price"]["amount"])) for _, option in path), fixed)
    variant = deepcopy(base)
    if path:
        signature = "|".join(f"{group['id']}:{option['id']}" for group, option in path)
        suffix = hashlib.sha1(signature.encode("utf-8")).hexdigest()[:10].upper()
        variant.update(id=f"{base['id']}-{suffix}", sku=f"{base['sku']}-{suffix}")
    variant.setdefault("options", {}).update({names[group["label"]]: option["label"] for group, option in path})
    variant["price"] = _add_money(base.get("price"), surcharge)
    variant["surcharge"] = money(surcharge)
    variant["metadata"] = {**variant.get("metadata", {}), "customization": True, "paidOptions": [
        {"groupId": group["id"], "groupLabel": group["label"], "optionId": option["id"],
         "label": option["label"], "price": deepcopy(option["price"])} for group, option in path]}
    return variant


def _expand_design_variants(bases: list[dict], customization: dict | None, by_asin: dict | None, limit: int) -> list[dict]:
    forms = [customization if by_asin is None else by_asin[base["sourceAsin"]] for base in bases]
    names = _variant_option_names(bases, [_paid_groups(form) for form in forms])
    expanded = []
    for base, form in zip(bases, forms):
        selection = (form or {}).get("pricing", {}).get("designSelection")
        if not selection:
            # Other sizes of the same product can have a regular form or no customization.
            notes: list[str] = []
            expanded.extend(expand_paid_variants([base], form, limit, notes))
            if notes:
                raise ValueError(notes[0])
        else:
            if selection.get("blockers"):
                raise ValueError(f"{base['sourceAsin']}: {' '.join(selection['blockers'])}")
            inference = (base.get("metadata") or {}).get("priceInference") or {}
            if not base.get("price") or base["price"].get("currency", "USD") != "USD" or inference.get("isInferred"):
                raise ValueError(f"{base['sourceAsin']}: chưa xác minh được giá gốc USD của mẫu có thiết kế.")
            fixed = sum((Decimal(str(choice["amount"])) for choice in selection["fixedChoices"]), Decimal(0))
            for path in priced_selections(form):
                if len({group["label"].casefold() for group, _ in path}) != len(path):
                    raise ValueError(f"{base['sourceAsin']}: hai mục tính phí cùng hiển thị và trùng tên.")
                expanded.append(_priced_variant(base, path, names, fixed))
                if len(expanded) > limit:
                    break
        if len(expanded) > limit:
            raise ValueError(f"Mẫu có thiết kế vượt giới hạn {limit} tổ hợp biến thể. Cần kiểm tra trước khi đồng bộ.")
    axes = list(dict.fromkeys(name for variant in expanded for name in variant["options"]))
    combinations = set()
    for variant in expanded:
        for axis in axes:
            variant["options"].setdefault(axis, "Not applicable")
        values = tuple(variant["options"][axis].casefold() for axis in axes)
        if values in combinations:
            raise ValueError("Hai biến thể của mẫu có thiết kế trùng tổ hợp lựa chọn trên Shopify.")
        combinations.add(values)
    return expanded


def detect_preaureum_background_customization(customization: dict[str, Any] | None) -> str | None:
    """Detect bag-background selector or photo background-removal option choosers unsupported by PreAureum."""
    if not isinstance(customization, dict):
        return None
    groups: list[dict[str, Any]] = []
    for key in ("optionGroups", "pricingGroups"):
        entries = customization.get(key)
        if isinstance(entries, list):
            groups.extend(entry for entry in entries if isinstance(entry, dict))
    pricing = customization.get("pricing")
    if isinstance(pricing, dict) and isinstance(pricing.get("paidOptionGroups"), list):
        groups.extend(entry for entry in pricing["paidOptionGroups"] if isinstance(entry, dict))
    for control in groups:
        label = str(control.get("label") or "").strip()
        if _PREAUREM_BACKGROUND_RE.search(label) and not is_customization_color(label):
            return label
        for option in control.get("options") or []:
            if not isinstance(option, dict):
                continue
            option_label = str(option.get("label") or "").strip()
            if _PREAUREM_BACKGROUND_RE.search(option_label):
                return f"{label}: {option_label}" if label else option_label
    return None


def _contains_string_value(node: Any, needles: set[str]) -> bool:
    if not needles:
        return False
    if isinstance(node, str):
        return node in needles
    if isinstance(node, dict):
        return any(_contains_string_value(value, needles) for value in node.values())
    if isinstance(node, list):
        return any(_contains_string_value(item, needles) for item in node)
    return False


def _is_preaureum_variant_option_group(group: dict[str, Any]) -> bool:
    label = str(group.get("label") or "").strip()
    if _PREAUREM_NON_VARIANT_SIZE_RE.search(label):
        return False
    if _PREAUREM_VARIANT_CHOOSER_LABEL_RE.search(label):
        return True
    option_labels = [
        str(option.get("label") or "").strip()
        for option in group.get("options") or []
        if isinstance(option, dict) and str(option.get("label") or "").strip()
    ]
    if _PREAUREM_TYPE_CHOOSER_LABEL_RE.search(label):
        return bool(option_labels) and any(_PREAUREM_VARIANT_CHOOSER_OPTION_RE.search(opt) for opt in option_labels)
    if option_labels and all(_PREAUREM_VARIANT_CHOOSER_OPTION_RE.search(opt) for opt in option_labels):
        return True
    return False


def _remove_selected_option_choosers(
    customization: dict[str, Any] | None,
    *,
    remove_free_group: Callable[[dict[str, Any]], bool],
    allowed_colors: dict[str, set[str]] | None = None,
) -> dict[str, Any] | None:
    if customization is None:
        return None
    filtered = deepcopy(customization)
    kept_free_groups: list[dict[str, Any]] = []
    removed_groups: list[dict[str, Any]] = []
    for candidate in filtered.get("optionGroups") or []:
        if not isinstance(candidate, dict):
            continue
        if remove_free_group(candidate) and not is_customization_color(str(candidate.get("label") or "")):
            removed_groups.append(candidate)
        else:
            kept_free_groups.append(candidate)
    pricing = filtered.get("pricing")
    if isinstance(pricing, dict):
        for candidate in pricing.get("paidOptionGroups") or []:
            if isinstance(candidate, dict):
                removed_groups.append(candidate)
    for candidate in filtered.get("pricingGroups") or []:
        if isinstance(candidate, dict):
            removed_groups.append(candidate)

    kept_free_ids: set[str] = {
        str(group.get("id")) for group in kept_free_groups if isinstance(group.get("id"), str) and group.get("id")
    }
    removed_ids: set[str] = {
        str(group.get("id")) for group in removed_groups if isinstance(group.get("id"), str) and group.get("id")
    }
    component_types = filtered.get("componentTypes")
    if isinstance(component_types, dict):
        for component_id, component_type in list(component_types.items()):
            if component_type == OPTION_CHOOSER and str(component_id) not in kept_free_ids:
                removed_ids.add(str(component_id))

    removed_choice_ids: set[str] = set()
    removed_asset_urls: set[str] = set()
    removed_options = []
    for group in kept_free_groups:
        allowed = (allowed_colors or {}).get(group.get("id"))
        if allowed is None:
            continue
        removed_options.extend(option for option in group["options"] if option["id"] not in allowed)
        group["options"] = [option for option in group["options"] if option["id"] in allowed]
        if group.get("defaultOptionId") and group["defaultOptionId"] not in allowed:
            group["defaultOptionId"] = group["options"][0]["id"]
    if removed_options:
        removed_groups.append({"options": removed_options})
    for group in removed_groups:
        for option in group.get("options") or []:
            if not isinstance(option, dict):
                continue
            option_id = option.get("id")
            if isinstance(option_id, str) and option_id:
                removed_choice_ids.add(option_id)
            for asset_field in ("overlayImage", "thumbnailImage"):
                asset = option.get(asset_field)
                if isinstance(asset, dict) and isinstance(asset.get("url"), str) and asset.get("url"):
                    removed_asset_urls.add(asset["url"])

    filtered["optionGroups"] = kept_free_groups
    filtered["controlOrder"] = [
        entry
        for entry in filtered.get("controlOrder", [])
        if isinstance(entry, dict)
        and entry.get("id") not in removed_ids
        and (entry.get("type") != "option" or entry.get("id") in kept_free_ids)
    ]
    if isinstance(pricing, dict):
        pricing["paidOptionGroups"] = []
        pricing.pop("designSelection", None)
    filtered.pop("pricingGroups", None)

    if isinstance(component_types, dict) and removed_ids:
        for removed_id in removed_ids:
            component_types.pop(removed_id, None)

    component_parent = filtered.get("componentParent")
    if isinstance(component_parent, dict) and removed_ids:
        filtered["componentParent"] = {
            child_id: parent_id
            for child_id, parent_id in component_parent.items()
            if child_id not in removed_ids
            and parent_id not in removed_ids
            and (
                not isinstance(component_types, dict)
                or not component_types
                or (child_id in component_types and parent_id in component_types)
            )
        }

    conditional_rules = filtered.get("conditionalRules")
    if isinstance(conditional_rules, list):
        has_types = isinstance(component_types, dict) and bool(component_types)
        kept_rules: list[dict[str, Any]] = []
        for rule in conditional_rules:
            if not isinstance(rule, dict):
                continue
            owner_id = str(rule.get("ownerComponentId") or "")
            dependent_id = str(rule.get("dependentId") or "")
            if owner_id in removed_ids or dependent_id in removed_ids:
                continue
            if has_types and ((owner_id and owner_id not in component_types) or (dependent_id and dependent_id not in component_types)):
                continue
            matcher = rule.get("matcher")
            if isinstance(matcher, dict):
                matcher_component = str(matcher.get("componentIdentifier") or "")
                if matcher_component in removed_ids:
                    continue
                if has_types and matcher_component and matcher_component not in component_types:
                    continue
                matcher_choices: set[str] = set()
                if isinstance(matcher.get("choiceIds"), list):
                    matcher_choices.update(str(choice_id) for choice_id in matcher["choiceIds"])
                for key in ("optionId", "optionIdentifier"):
                    if matcher.get(key):
                        matcher_choices.add(str(matcher[key]))
                if matcher_choices & removed_choice_ids:
                    continue
            kept_rules.append(rule)
        filtered["conditionalRules"] = kept_rules

    if removed_ids:
        for control_key in ("textInputs", "imageInputs", "fontGroups", "colorGroups"):
            controls = filtered.get(control_key)
            if not isinstance(controls, list):
                continue
            for control in controls:
                if isinstance(control, dict) and isinstance(control.get("ancestors"), list):
                    control["ancestors"] = [ancestor for ancestor in control["ancestors"] if ancestor not in removed_ids]

    if removed_asset_urls and isinstance(filtered.get("assets"), list):
        existing_assets = filtered.pop("assets")
        filtered["assets"] = [
            asset
            for asset in existing_assets
            if not isinstance(asset, dict)
            or asset.get("url") not in removed_asset_urls
            or _contains_string_value(filtered, {str(asset.get("url"))})
        ]

    if (removed_ids or removed_options) and "fingerprint" in filtered:
        fingerprint_payload = {key: value for key, value in filtered.items() if key != "fingerprint"}
        filtered["fingerprint"] = hashlib.sha256(
            json.dumps(fingerprint_payload, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")
        ).hexdigest()[:16]

    return filtered


def _is_chillgen_variant_option_group(group: dict[str, Any]) -> bool:
    label = str(group.get("label") or "").strip()
    if _PREAUREM_NON_VARIANT_SIZE_RE.search(label):
        return False
    if _CHILLGEN_VARIANT_CHOOSER_LABEL_RE.search(label):
        return True
    option_labels = [
        str(option.get("label") or "").strip()
        for option in group.get("options") or []
        if isinstance(option, dict) and str(option.get("label") or "").strip()
    ]
    if _CHILLGEN_TYPE_CHOOSER_LABEL_RE.search(label):
        return bool(option_labels) and any(_CHILLGEN_VARIANT_CHOOSER_OPTION_RE.search(opt) for opt in option_labels)
    if option_labels and all(_CHILLGEN_VARIANT_CHOOSER_OPTION_RE.search(opt) for opt in option_labels):
        return True
    return False


def remove_option_choosers(customization: dict[str, Any] | None) -> dict[str, Any] | None:
    return _remove_selected_option_choosers(customization, remove_free_group=lambda _group: True)


def is_profile_photo_axis(group: dict[str, Any]) -> bool:
    # Match complete selector names only. A photo's print size or an add-on is not a blanket variant.
    label = " ".join(str(group.get("label") or "").split())
    return bool(re.fullmatch(
        r"(?:(?:please )?(?:select|choose) (?:your )?)?(?:blanket )?(?:size|material)\s*[:?]?", label, re.I,
    ))


def project_photo_form(form: dict[str, Any], allowed_colors: dict[str, set[str]]) -> dict[str, Any] | None:
    return _remove_selected_option_choosers(
        form, allowed_colors=allowed_colors, remove_free_group=is_profile_photo_axis,
    )


def _cover_variant_group(group: dict[str, Any]) -> bool:
    label = str(group.get("label") or "").strip()
    if is_customization_color(label) or _PREAUREM_NON_VARIANT_SIZE_RE.search(label) or re.search(r"\b(font|letter|text|monogram|image)\s*size\b", label, re.I):
        return False
    return bool(re.search(r"\b(?:sizes?|dimensions?|(?:leather\s+)?straps?|note[\s-]?books?)\b", label, re.I))


def prepare_cover_form(form: dict[str, Any] | None) -> tuple[dict[str, Any] | None, str | None]:
    """Keep independent personalization. A conditional field cannot safely become unconditional."""
    if not form:
        return form, None
    paid = [*(form.get("pricing") or {}).get("paidOptionGroups", []), *(form.get("pricingGroups") or [])]
    removed = [g for g in [*paid, *(form.get("optionGroups") or [])]
               if isinstance(g, dict) and _cover_variant_group(g)]
    removed_ids = {str(g["id"]) for g in removed if g.get("id")}
    removed_ids.update(str(choice["id"]) for g in removed for choice in (g.get("options") or [])
                       if isinstance(choice, dict) and choice.get("id"))
    retained = [control for key in ("textInputs", "imageInputs", "optionGroups", "fontGroups", "colorGroups")
                for control in form.get(key) or [] if isinstance(control, dict) and control not in removed]
    retained_ids = {str(field["id"]) for field in retained if field.get("id")}
    parents = form.get("componentParent") or {}
    conditional = any(str(parents.get(key)) in removed_ids for key in retained_ids)
    for rule in form.get("conditionalRules") or []:
        if isinstance(rule, dict) and _contains_string_value(rule, removed_ids) and _contains_string_value(rule, retained_ids):
            conditional = True
    if conditional or any(_contains_string_value(field.get("ancestors"), removed_ids) for field in retained):
        return None, "Cá nhân hóa phụ thuộc vào lựa chọn size, dây hoặc sổ. Cần kiểm tra form Bible Cover."
    if any(isinstance(g, dict) and g not in removed for g in paid):
        return None, "Form Bible Cover có tùy chọn tính phí ngoài bảng giá. Cần kiểm tra trước khi đồng bộ."
    clean = _remove_selected_option_choosers(form, remove_free_group=_cover_variant_group)
    if clean and isinstance(clean.get("pricing"), dict):
        clean["pricing"].pop("paidOptionGroups", None)
    return clean, None


def cover_form_evidence(source: dict[str, Any] | None, current: dict[str, Any] | None) -> dict[str, Any]:
    form, issue = prepare_cover_form(source)
    if issue:
        return {"coverFormIssue": issue}
    return {"coverCustomization": form} if form != current else {}


def remove_preaureum_variant_option_choosers(customization: dict[str, Any] | None) -> dict[str, Any] | None:
    """Remove paid/variant option choosers for PreAureum while preserving free personalization choices."""
    return _remove_selected_option_choosers(customization, remove_free_group=_is_preaureum_variant_option_group)


def remove_chillgen_variant_option_choosers(customization: dict[str, Any] | None) -> dict[str, Any] | None:
    """Remove paid/variant size, shape, backing, and set choosers for Chillgen while preserving free personalization."""
    return _remove_selected_option_choosers(customization, remove_free_group=_is_chillgen_variant_option_group)

"""Repair a source form that gates verified handbag controls on an unrelated paid selector."""

from copy import deepcopy
from decimal import Decimal, InvalidOperation
import hashlib
from itertools import product as combinations
import json
import re
from typing import Any


_HANDBAG = re.compile(r"\b(?:hand\s*bags?|purses?|crossbody bags?|shoulder bags?)\b", re.I)
_BAG_SIZE = re.compile(r"\b(?:bags?|handbags?|purses?)\b.*\bsize\b|\bsize\b.*\b(?:bags?|handbags?|purses?)\b", re.I)
_WALLET = re.compile(r"\bwallets?\b", re.I)
_SOCKS = re.compile(r"\bsocks\b", re.I)
_NAME = re.compile(r"\bname\b", re.I)

CUSTOMIZER_REPAIR_BLOCKERS = {
    "MAIN_IMAGE_UNVERIFIED": "Ảnh chính chưa xác nhận ô nhập tên cho túi. Kiểm tra lại Customize trước khi đồng bộ.",
    "SOURCE_CONTROLS_UNVERIFIED": "Chưa xác minh được ô nhập tên, lựa chọn size túi, ví hoặc điều kiện hiển thị từ nguồn Amazon.",
    "VARIANT_PRICE_UNVERIFIED": "Chưa đối chiếu được giá gốc và phụ phí từng size túi, tùy chọn ví với dữ liệu nguồn Amazon.",
}


def _records(value: Any) -> list[dict]:
    return value if isinstance(value, list) and all(isinstance(entry, dict) for entry in value) else []


def _record(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _amount(value: Any, currency: str) -> Decimal | None:
    value = _record(value)
    if value.get("currency") != currency or not isinstance(value.get("amount"), (int, float, str)):
        return None
    try:
        amount = Decimal(str(value["amount"]))
        return amount if amount.is_finite() and amount >= 0 else None
    except InvalidOperation:
        return None


def _groups(graph: dict) -> list[dict]:
    return _records(_record(graph.get("pricing")).get("paidOptionGroups"))


def _foreign_selector(groups: list[dict]) -> dict | None:
    matches = []
    for group in groups:
        choices = _records(group.get("options"))
        if len(choices) == 2 and all(_SOCKS.search(str(choice.get("label"))) for choice in choices):
            matches.append(group)
    return matches[0] if len(matches) == 1 else None


def has_handbag_selector_mismatch(customization: Any) -> bool:
    groups = _groups(_record(customization))
    return bool(_foreign_selector(groups) and any(_BAG_SIZE.search(str(group.get("label"))) for group in groups))


def _descends_from(component_id: str, parent_id: str, parents: dict) -> bool:
    visited = set()
    while component_id and component_id not in visited:
        if component_id == parent_id:
            return True
        visited.add(component_id)
        component_id = str(parents.get(component_id) or "")
    return False


def _references(value: Any, choice_ids: set[str]) -> bool:
    if isinstance(value, str):
        return value in choice_ids
    if isinstance(value, dict):
        return bool(choice_ids.intersection(value)) or any(_references(entry, choice_ids) for entry in value.values())
    return isinstance(value, list) and any(_references(entry, choice_ids) for entry in value)


def _repair_graph(graph: dict, source: dict, foreign: dict, retained: list[dict], design_id: str) -> dict | None:
    foreign_id = foreign["id"]
    parents = _record(graph.get("componentParent"))
    types = _record(graph.get("componentTypes"))
    if (graph.get("schemaVersion") != 1 or source.get("schemaVersion") != 1
            or types.get(foreign_id) != "OptionChooserComponent" or foreign_id in parents.values()):
        return None
    names = [control for control in _records(graph.get("textInputs"))
             if _NAME.search(str(control.get("label"))) and control in _records(source.get("textInputs"))]
    if len(names) != 1 or types.get(names[0].get("id")) != "TextInputComponent":
        return None
    rules = _records(graph.get("conditionalRules"))
    source_rules = _records(source.get("conditionalRules"))
    remove, keep = [], []
    for rule in rules:
        matcher = _record(rule.get("matcher"))
        if matcher.get("componentIdentifier") == foreign_id:
            if (matcher.get("matcherType") != "ChoiceMatcher" or set(matcher) != {"matcherType", "componentIdentifier", "choiceIds"}
                    or matcher.get("choiceIds") != [design_id] or rule not in source_rules):
                return None
            remove.append(rule)
        else:
            keep.append(rule)
    dependents = {rule.get("dependentId") for rule in remove}
    retained_ids = {group["id"] for group in retained}
    name_id = names[0]["id"]
    if not retained_ids.issubset(dependents) or not any(
            isinstance(dependent, str) and _descends_from(name_id, dependent, parents) for dependent in dependents):
        return None
    if any(dependent not in types or (
            dependent not in retained_ids and not _descends_from(name_id, dependent, parents)
    ) for dependent in dependents):
        return None
    repaired = deepcopy(graph)
    repaired["pricing"]["paidOptionGroups"] = deepcopy(retained)
    repaired["controlOrder"] = [entry for entry in _records(graph.get("controlOrder")) if entry.get("id") != foreign_id]
    repaired["componentTypes"].pop(foreign_id)
    repaired["componentParent"].pop(foreign_id, None)
    repaired["conditionalRules"] = deepcopy(keep)
    removed_ids = {choice["id"] for choice in foreign["options"]} | {foreign_id}
    if _references(repaired, removed_ids):
        return None
    assets = repaired.pop("assets", [])
    foreign_urls = {url for choice in _records(foreign.get("options")) for field in ("overlayImage", "thumbnailImage")
                    if isinstance(url := _record(choice.get(field)).get("url"), str) and url}
    repaired["assets"] = [asset for asset in _records(assets)
                          if asset.get("url") not in foreign_urls or _references(repaired, {asset["url"]})]
    repaired.pop("fingerprint", None)
    repaired["fingerprint"] = hashlib.sha256(json.dumps(repaired, sort_keys=True).encode()).hexdigest()[:16]
    return repaired


def _select_verified_variants(product: dict, original: dict, groups: list[dict], foreign: dict, design_id: str) -> list[dict] | None:
    pricing = _record(_record(original.get("customization")).get("pricing"))
    currency = pricing.get("currencyCode")
    if not isinstance(currency, str) or not currency:
        return None
    options_by_group = {}
    raw_groups = {group.get("id"): group for group in _groups(_record(original.get("customizationAuditSource")))}
    for group in [foreign, *groups]:
        group_id = group.get("id")
        options = _records(group.get("options"))
        source = {choice.get("id"): choice for choice in _records(raw_groups.get(group_id, {}).get("options"))}
        if not group_id or len(options) < 2 or group_id in options_by_group:
            return None
        verified = {}
        for choice in options:
            option_id = choice.get("id")
            amount = _amount(choice.get("price"), currency)
            if (not option_id or option_id in verified or amount is None
                    or choice.get("isAvailable") is not True or source.get(option_id, {}).get("isAvailable") is not True
                    or _amount(source.get(option_id, {}).get("price"), currency) != amount):
                return None
            verified[option_id] = amount
        options_by_group[group_id] = verified
    foreign_id = foreign["id"]
    foreign_label = foreign.get("label")
    base_prices = {}
    for variant in _records(original.get("sourceVariants")):
        asin = variant.get("asin")
        price = _amount(variant.get("price"), currency)
        if not asin or asin in base_prices or price is None or _record(variant.get("priceInference")).get("isInferred") is not False:
            return None
        base_prices[asin] = price
    if not base_prices:
        return None
    expected_choices = set(combinations(*(options_by_group[group["id"]] for group in groups)))
    projected, seen, storefront_options = [], set(), set()
    for variant in _records(product.get("variants")):
        metadata = _record(variant.get("metadata"))
        paid = _records(metadata.get("paidOptions"))
        choices = {choice.get("groupId"): choice for choice in paid}
        if set(choices) != set(options_by_group) or len(choices) != len(paid):
            return None
        if choices[foreign_id].get("optionId") != design_id:
            if choices[foreign_id].get("optionId") not in options_by_group[foreign_id]:
                return None
            continue
        asin = variant.get("sourceAsin")
        base = base_prices.get(asin)
        if base is None:
            return None
        surcharge = Decimal("0")
        options = dict(_record(variant.get("options")))
        for group in [foreign, *groups]:
            group_id = group["id"]
            selection = choices[group_id]
            amount = options_by_group[group_id].get(selection.get("optionId"))
            if (amount is None or _amount(selection.get("price"), currency) != amount
                    or selection.get("groupLabel") != group.get("label")
                    or not selection.get("label") or options.get(group.get("label")) != selection.get("label")):
                return None
            surcharge += amount
        if (_amount(variant.get("price"), currency) != base + surcharge
                or _amount(variant.get("surcharge"), currency) != surcharge):
            return None
        options.pop(foreign_label)
        identity = (asin, tuple(choices[group["id"]]["optionId"] for group in groups))
        signature = json.dumps(options, sort_keys=True)
        if identity in seen or signature in storefront_options:
            return None
        seen.add(identity)
        storefront_options.add(signature)
        projected.append({**variant, "options": options, "metadata": {
            **metadata, "paidOptions": [choices[group["id"]] for group in groups],
        }})
    return projected if seen == set(combinations(base_prices, expected_choices)) else None


def repair_handbag_customizer(product: dict, seo_job: dict) -> tuple[dict | None, str | None]:
    """Keep the design branch's price and expose the source-backed name, size and wallet controls."""
    execution = _record(seo_job.get("execution"))
    original = _record(execution.get("originalSnapshot"))
    graph = _record(original.get("customization"))
    checkpoints = _record(seo_job.get("checkpoints"))
    analysis = _record(checkpoints.get("analysis"))
    if not has_handbag_selector_mismatch(graph):
        return None, None
    if (execution.get("source") != "amazon" or original.get("sourceKey") != product.get("sourceKey")
            or seo_job.get("status") not in {"REVIEW_READY", "SYNCED"}):
        return None, "SOURCE_CONTROLS_UNVERIFIED"
    if not _HANDBAG.search(str(analysis.get("physicalProductIdentity"))):
        return None, None
    audit = _record(_record(checkpoints.get("submission")).get("customizerAudit"))
    images = _records(_record(seo_job.get("input")).get("images"))
    evidence = _records(audit.get("imageEvidence"))
    if (audit.get("hasVisibleCustomizationEvidence") is not True or not images or not images[0].get("id")
            or len(evidence) != 1 or evidence[0].get("imageId") != images[0]["id"]):
        return None, "MAIN_IMAGE_UNVERIFIED"
    paid_groups = _groups(graph)
    foreign = _foreign_selector(paid_groups)
    if not foreign or not foreign.get("id"):
        return None, "SOURCE_CONTROLS_UNVERIFIED"
    retained = [group for group in paid_groups if group is not foreign]
    if (len(retained) != 2 or sum(bool(_BAG_SIZE.search(str(group.get("label")))) for group in retained) != 1
            or sum(bool(_WALLET.search(str(group.get("label")))) for group in retained) != 1
            or any(not group.get("id") for group in retained)):
        return None, "SOURCE_CONTROLS_UNVERIFIED"
    currency = _record(graph.get("pricing")).get("currencyCode")
    foreign_choices = _records(foreign.get("options"))
    no_design = [choice for choice in foreign_choices if _amount(choice.get("price"), currency) == 0]
    design = [choice for choice in foreign_choices if (amount := _amount(choice.get("price"), currency)) is not None and amount > 0]
    if len(no_design) != 1 or len(design) != 1 or not all(choice.get("id") for choice in foreign_choices):
        return None, "VARIANT_PRICE_UNVERIFIED"
    design_id = design[0]["id"]
    repaired = _repair_graph(graph, _record(original.get("customizationAuditSource")), foreign, retained,
                             design_id)
    if repaired is None:
        return None, "SOURCE_CONTROLS_UNVERIFIED"
    variants = _select_verified_variants(product, original, retained, foreign, design_id)
    if variants is None:
        return None, "VARIANT_PRICE_UNVERIFIED"
    return {**product, "customization": repaired, "customizerAuditStatus": "verified_custom", "variants": variants}, None

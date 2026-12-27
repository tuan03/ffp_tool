"""Resolve Amazon's blank versus designed offer before exporting its seller form."""

from __future__ import annotations

import re
from copy import deepcopy
from math import isfinite
from typing import Any, Callable

from .customization_colors import is_customization_color


_BLANK = re.compile(r"\b(?:no[-\s]+(?:design|print|personalization)|without (?:a )?(?:design|print)|unprinted|blank)\b", re.I)
_DESIGN = re.compile(r"\b(?:design(?:ed)?|printed|custom(?:ized?)?|personalize[ds]?|personalised)\b", re.I)
_CONFIRMATION = re.compile(r"\b(?:choose again|go back|confirm|keep it blank)\b", re.I)
_ANCILLARY = re.compile(r"\b(?:gift (?:wrap|bag|box|message)|packaging|greeting card|add[- ]on)\b", re.I)


def component_type(component: dict) -> str:
    return str(component.get("type") or component.get("componentType") or component.get("__typename") or "UnknownComponent")


def identifier(value: dict, fallback: str = "") -> str:
    return str(value.get("identifier") or value.get("id") or value.get("componentId") or fallback)


def label(value: dict, fallback: str) -> str:
    return str(value.get("label") or value.get("name") or value.get("displayName") or value.get("title") or fallback).strip()


def option_cost(option: dict) -> Any:
    return next((option[key] for key in ("additionalCost", "cost", "priceDelta", "price", "additionalPrice") if key in option), None)


def _usd_amount(choice: dict) -> float | None:
    cost = option_cost(choice)
    if isinstance(cost, dict):
        if str(cost.get("currency") or cost.get("currencyCode") or "USD").upper() != "USD":
            return None
        cost = next((cost[key] for key in ("amount", "value", "formattedPrice", "raw", "price") if key in cost), None)
    match = re.fullmatch(r"\s*\+?\s*\$?(\d+(?:\.\d{1,2})?)\s*", str(cost))
    if not match:
        return None
    amount = float(match[1])
    return amount if isfinite(amount) else None


def _choices(node: dict) -> tuple[str, list]:
    key = next((key for key in ("options", "choices", "values") if node.get(key)), "options")
    choices = node.get(key, [])
    return key, list(choices.values()) if isinstance(choices, dict) else choices if isinstance(choices, list) else []


def _design_alternatives(node: dict) -> tuple[str, list[dict]] | None:
    if component_type(node) != "OptionChooserComponent" or _ANCILLARY.search(label(node, "")):
        return None
    key, choices = _choices(node)
    if not choices or not all(isinstance(choice, dict) for choice in choices):
        return None
    labels = [label(choice, "").replace("_", " ") for choice in choices]
    if any(_CONFIRMATION.search(name) or _ANCILLARY.search(name) for name in labels):
        return None
    retained = [choice for choice, name in zip(choices, labels) if not _BLANK.search(name)]
    if len(retained) == len(choices) or not any(_DESIGN.search(label(choice, "")) for choice in retained):
        return None
    return key, retained


def needs_design_source(form: dict | None) -> bool:
    if not form:
        return False
    pricing = form.get("pricing") or {}
    if pricing.get("designSelection"):
        return False
    groups = [*form.get("optionGroups", []), *pricing.get("paidOptionGroups", form.get("pricingGroups", []))]
    return any(isinstance(g, dict) and _design_alternatives({**g, "type": "OptionChooserComponent"}) for g in groups)


def _components(tree: Any, parent: str = ""):
    if isinstance(tree, list):
        for child in tree:
            yield from _components(child, parent)
    elif isinstance(tree, dict):
        if component_type(tree).endswith("Component") and component_type(tree) != "UnknownComponent":
            yield tree, parent
            parent = identifier(tree, parent)
        for child in tree.values():
            yield from _components(child, parent)


def _expose_inline_choices(tree: Any, nodes: list, gate_ids: set[str]) -> Any:
    """Express option-owned children as the same conditional containers as Amazon's flat seller schema."""
    used = {identifier(node) for node, _ in nodes}
    panels = {}
    def new_panel_id(key: str) -> str:
        key = f"ffp-layout-{key}"
        while key in used:
            key += "-"
        used.add(key)
        return key

    def expose(value: Any) -> Any:
        if isinstance(value, list):
            return [expose(child) for child in value]
        if not isinstance(value, dict):
            return value
        node = {k: expose(v) for k, v in value.items()}
        key = identifier(node)
        if key not in gate_ids or component_type(node) != "OptionChooserComponent":
            return node
        field, choices = _choices(node)
        branches, rules = [], []
        for choice in choices:
            child_keys = [k for k, v in choice.items() if next(_components(v), None)]
            if child_keys:
                panel = new_panel_id(f"{key}-{identifier(choice)}")
                branches.append({"type": "FlatContainerComponent", "identifier": panel,
                                 "children": [choice.pop(k) for k in child_keys]})
                rules.append({"dependentId": panel, "matcher": {"matcherType": "ChoiceMatcher",
                              "componentIdentifier": key, "choiceIds": [identifier(choice)]}})
        child_keys = [k for k, v in node.items() if k != field and next(_components(v), None)]
        if not branches and not child_keys:
            return node
        panels[key] = new_panel_id(key)
        children = [node.pop(k) for k in child_keys]
        return {"type": "FlatContainerComponent", "identifier": panels[key],
                "children": [node, *children, *branches], "conditionalDisplayRules": rules}

    result = expose(tree)
    for node, _ in _components(result):
        for rule in node.get("conditionalDisplayRules", []):
            if isinstance(rule, dict) and rule.get("dependentId") in panels:
                rule["dependentId"] = panels[rule["dependentId"]]
    return result


def project_design_choices(tree: Any, is_unavailable: Callable[[dict, str], bool]) -> tuple[Any, dict | None]:
    nodes = list(_components(tree))
    gates = {identifier(node): alternatives for node, _ in nodes if (alternatives := _design_alternatives(node))}
    if not gates:
        return tree, None
    if "" in gates:
        return tree, {"version": 1, "fixedChoices": [], "choiceGroupIds": [],
                      "blockers": ["Thiếu ID của trường chọn thiết kế trong form Amazon."]}
    if any(next(_components(child), None) for node, _ in nodes if identifier(node) in gates for child in node.values()):
        tree = _expose_inline_choices(tree, nodes, set(gates))
        nodes = list(_components(tree))
        gates = {identifier(n): alternatives for n, _ in nodes if (alternatives := _design_alternatives(n))}
    parents = {identifier(node): parent for node, parent in nodes if identifier(node)}
    by_id = {identifier(node): node for node, _ in nodes}
    allowed = {key: {identifier(c) for c in choices if not is_unavailable(c, label(c, ""))}
               for key, (_, choices) in gates.items()}
    rules = [(identifier(owner), rule, rule["matcher"] if isinstance(rule.get("matcher"), dict) else {})
             for owner, _ in nodes for rule in owner.get("conditionalDisplayRules", []) if isinstance(rule, dict)]
    by_target: dict[str, list] = {}
    for _, rule, matcher in rules:
        by_target.setdefault(rule.get("dependentId"), []).append(matcher)
    removed: set[str] = set()

    def possible(matcher: dict) -> bool:
        source = matcher.get("componentIdentifier")
        return source not in removed and (source not in allowed or matcher.get("matcherType") != "ChoiceMatcher"
                or not isinstance(matcher.get("choiceIds"), list) or bool(allowed[source].intersection(matcher["choiceIds"])))

    # Rules are commonly stored on a shared container, and a blank-only chooser can gate a sibling.
    while True:
        excluded = {key for key, parent in parents.items() if parent in removed}
        excluded.update(key for key, matchers in by_target.items() if not any(possible(m) for m in matchers))
        if excluded.issubset(removed):
            break
        removed.update(excluded)

    always_visible = {""}

    def guaranteed(matcher: dict) -> bool:
        source = matcher.get("componentIdentifier")
        return (source in always_visible and source in allowed and bool(allowed[source])
                and matcher.get("matcherType") == "ChoiceMatcher" and isinstance(matcher.get("choiceIds"), list)
                and allowed[source].issubset(matcher["choiceIds"]))

    while True:
        visible = {key for key, parent in parents.items() if key not in removed and parent in always_visible
                   and (key not in by_target or any(guaranteed(m) for m in by_target[key]))}
        if visible.issubset(always_visible):
            break
        always_visible.update(visible)

    def ancestors(key: str):
        seen = set()
        while key and key not in seen:
            seen.add(key)
            yield key
            key = parents.get(key, "")

    active = set(gates) - removed
    pinned = {key for key in active if len(allowed[key]) == 1 and key in always_visible}
    fixed_choices = []
    blockers = []
    overlays = {}
    for key in gates:
        if key not in active:
            continue
        _, choices = gates[key]
        selectable = [c for c in choices if identifier(c) in allowed[key]]
        if not selectable or "" in allowed[key] or len(selectable) != len(allowed[key]):
            blockers.append(f"Chưa xác định được lựa chọn thiết kế còn bán trong mục '{label(by_id[key], key)}'.")
        if selectable and not any(_DESIGN.search(label(choice, "")) for choice in selectable):
            blockers.append(f"Chưa xác minh được mẫu thiết kế còn bán trong mục '{label(by_id[key], key)}'.")
        for choice in selectable:
            amount = _usd_amount(choice)
            if amount is None:
                blockers.append(f"Chưa xác minh được phụ phí cho '{label(choice, key)}'.")
            elif key in pinned:
                fixed_choices.append({"componentId": key, "optionId": identifier(choice), "amount": amount})
                surface = next((p for p in ancestors(key) if component_type(by_id[p]) == "PreviewContainerComponent"), None)
                if surface and choice.get("overlayImage"):
                    overlays[surface] = choice["overlayImage"]

    # Keep surviving conditions even when the original owner is the chooser being folded.
    excluded = removed | pinned
    unconditional = {key for key, matchers in by_target.items() if any(guaranteed(m) for m in matchers)}
    by_owner: dict[str, list] = {}
    for owner, rule, matcher in rules:
        target, source = rule.get("dependentId"), matcher.get("componentIdentifier")
        if target in excluded or target in unconditional or not possible(matcher):
            continue
        projected = rule
        if source in active:
            if matcher.get("matcherType") != "ChoiceMatcher" or not isinstance(matcher.get("choiceIds"), list):
                blockers.append(f"Chưa đọc được điều kiện thiết kế của trường '{target}'.")
                continue
            ids = [value for value in matcher["choiceIds"] if value in allowed[source]]
            projected = {**rule, "matcher": {**matcher, "choiceIds": ids}}
        by_owner.setdefault(owner if owner not in excluded else target, []).append(projected)

    def project(value: Any) -> Any:
        if isinstance(value, list):
            return [project(v) for v in value if not is_excluded(v)]
        if not isinstance(value, dict):
            return value
        key = identifier(value)
        out = {k: project(v) for k, v in value.items() if k != "conditionalDisplayRules" and not is_excluded(v)}
        if key in active and key not in pinned:
            field, choices = gates[key]
            kept = [project(c) for c in choices if identifier(c) in allowed[key]]
            out[field] = kept
            out["isRequired"] = True
            for default_key in ("defaultOptionIdentifier", "defaultOptionId", "initialOptionId",
                                "initialOptionIdentifier", "selectedOptionIdentifier", "selectedOptionId"):
                if out.get(default_key) not in allowed[key]:
                    out.pop(default_key, None)
        if component_type(value) == "OptionChooserComponent" and key not in active and not is_customization_color(label(value, "")):
            for choice in _choices(value)[1]:
                if (isinstance(choice, dict) and option_cost(choice) is not None and not is_unavailable(choice, label(choice, ""))
                        and _usd_amount(choice) is None):
                    blockers.append(f"Chưa xác minh được phụ phí cho '{label(choice, key)}'.")
        if key in by_owner and component_type(value) != "UnknownComponent":
            out["conditionalDisplayRules"] = deepcopy(by_owner[key])
        if key in overlays:
            overlay = overlays[key]
            # Amazon's fully opaque selected design replaces the blank preview at the same surface size.
            if (isinstance(overlay, dict) and re.search(r"\.jpe?g(?:$|[?#])", str(overlay.get("imageUrl") or overlay.get("url")), re.I)
                    and overlay.get("dimension") == (value.get("baseImage") or {}).get("dimension")):
                out["baseImage"] = deepcopy(overlay)
        return out

    def is_excluded(value: Any) -> bool:
        return isinstance(value, dict) and component_type(value) != "UnknownComponent" and identifier(value) in excluded

    return ([] if is_excluded(tree) else project(tree)), {
        "version": 1, "fixedChoices": fixed_choices, "choiceGroupIds": sorted(active - pinned),
        **({"blockers": list(dict.fromkeys(blockers))} if blockers else {}),
    }


def choice_dependencies(form: dict, group_id: str) -> list[dict]:
    ancestry = {group_id}
    parents = form["componentParent"]
    while group_id in parents and parents[group_id] not in ancestry:
        group_id = parents[group_id]
        ancestry.add(group_id)
    return [rule for rule in form["conditionalRules"] if rule["dependentId"] in ancestry]


def priced_selections(form: dict):
    """Enumerate valid paths. A rule on an ancestor also controls every child of that ancestor."""
    groups = form["pricing"]["paidOptionGroups"]
    requirements = {g["id"]: choice_dependencies(form, g["id"]) for g in groups}
    ordered = []
    remaining = {g["id"]: g for g in groups}
    while remaining:
        group_id = next((key for key in remaining if all(r["matcher"].get("componentIdentifier") not in remaining
                                                         for r in requirements[key])), None)
        if group_id is None:
            raise ValueError("Các lựa chọn giá trong form phụ thuộc vòng vào nhau.")
        ordered.append(remaining.pop(group_id))
    all_ids = set(requirements)
    conditions = {key: {} for key in requirements}
    for key, rules in requirements.items():
        for rule in rules:
            matcher = rule["matcher"]
            if (matcher.get("matcherType") != "ChoiceMatcher" or not isinstance(matcher.get("choiceIds"), list)
                    or matcher.get("componentIdentifier") not in all_ids):
                raise ValueError("Chưa xác minh được điều kiện hiển thị của một lựa chọn có tính phí.")
            conditions[key].setdefault(rule["dependentId"], []).append(matcher)
    selected = {}
    path = []

    def visit(index):
        if index == len(ordered):
            yield list(path)
            return
        group = ordered[index]
        key = group["id"]
        if not all(any(selected.get(m["componentIdentifier"]) in m["choiceIds"] for m in alternatives)
                   for alternatives in conditions[key].values()):
            yield from visit(index + 1)
            return
        if not group.get("options"):
            raise ValueError(f"Mục '{group['label']}' không còn lựa chọn hợp lệ.")
        for choice in group["options"]:
            selected[key] = choice["id"]
            path.append((group, choice))
            yield from visit(index + 1)
            path.pop()
        selected.pop(key, None)

    yield from visit(0)

"""One intact photo form per design when the store profile supplies the sizes and prices."""

import re
from typing import Any

from .customization_colors import is_customization_color
from .customization_converter import is_profile_photo_axis, project_photo_form

# Allow rounding and minor alignment differences on Amazon's 400px previews.
_MAX_PREVIEW_DRIFT = 0.025
_CONTROLS = ("imageInputs", "textInputs", "fontGroups", "colorGroups", "optionGroups")
_RAW_IMAGE = re.compile(r"raw image(?:\s*[-–—:]\s*i confirm (?:the|my) image is clear[.!]?)?")


def _label(control: dict[str, Any]) -> str:
    return " ".join(control["label"].casefold().split())


def needs_photo_projection(variants: list[dict[str, Any]]) -> bool:
    forms = [variant.get("customization") or {} for variant in variants]
    if not any(form.get("imageInputs") for form in forms):
        return False
    return len({variant.get("customizationFingerprint") for variant in variants}) > 1 or any(
        _label(group) == "image beautification options"
        for form in forms for group in form.get("pricing", {}).get("paidOptionGroups", [])
    )


def _inspect(form: dict[str, Any]) -> tuple:
    # IDs are scoped to one seller configuration. Compare the controls affected by
    # each rule, including controls nested below a conditional container.
    controls = form["componentTypes"]
    parents = form.get("componentParent", {})
    verified = set()
    for child in parents:
        path = set()
        while child not in verified:
            if child not in controls or child in path:
                raise ValueError("Broken component hierarchy")
            path.add(child)
            if child not in parents:
                break
            child = parents[child]
        verified.update(path)
    roles = {}
    fields = []
    layout = []
    colors = {}
    groups = {}
    surfaces = {surface["id"]: (index, surface["previewSize"]) for index, surface in enumerate(form["surfaces"])}
    placements = {placement["id"]: placement for placement in form["placements"]}
    if not form["imageInputs"] or not surfaces or form.get("pricingGroups"):
        raise ValueError("Missing photo form or unsupported pricing")
    for service in form.get("pricing", {}).get("paidOptionGroups", []):
        # Profile variants replace seller axes, including paid ones. A rule depending
        # on a removed axis still fails the retained-controller check below.
        if is_profile_photo_axis(service):
            continue
        if _label(service) != "image beautification options" or not any(
            _RAW_IMAGE.fullmatch(_label(choice)) and choice.get("isAvailable") is not False and choice["price"]["amount"] == 0
            for choice in service["options"]
        ):
            raise ValueError("Cannot safely omit paid service")

    for kind in _CONTROLS:
        for index, field in enumerate(form.get(kind, [])):
            identifier = field["id"]
            if identifier not in controls or identifier in roles or any(
                ancestor not in controls for ancestor in field.get("ancestors", [])
            ):
                raise ValueError("Invalid control")
            role = (kind, index)
            roles[identifier] = role
            fields.append((role, field.get("required")))
            if kind in ("textInputs", "imageInputs"):
                regex = form["regexChoices"][field["regexChoice"]]["pattern"] if field.get("regexChoice") else None
                fields.append((_label(field), field.get("minLength"), field.get("maxLength"),
                               field.get("maxLines"), regex, bool(field.get("placementId"))))
                if field.get("placementId") or kind == "imageInputs":
                    box = placements[field["placementId"]]
                    surface, scale = surfaces[box["surfaceId"]]
                    fields.append((surface, box.get("isFreePlacement")))
                    if scale <= 0 or min(box["dimension"]["width"], box["dimension"]["height"]) <= 0:
                        raise ValueError("Invalid preview dimensions")
                    layout.extend(value / scale for value in (
                        box["position"]["x"], box["position"]["y"], box["dimension"]["width"], box["dimension"]["height"],
                    ))
            elif kind == "optionGroups":
                available = [o for o in field["options"] if o.get("isAvailable") is not False]
                choices = {o["id"]: _label(o) for o in available}
                if (not choices or len(choices) != len(available) or len(set(choices.values())) != len(available)
                        or any((o.get("price") or {}).get("amount") for o in available)):
                    raise ValueError("Ambiguous or paid option")
                groups[identifier] = choices
                fields.append(_label(field))
                if is_customization_color(field["label"]):
                    colors[role] = set(choices.values())
                else:
                    fields.append(sorted(choices.values()))
            elif kind == "colorGroups":
                fields.append(sorted(o["value"] for o in field["options"]))
            else:
                # Fonts are rendered by the selected form, not joined by seller-specific names.
                fields.append(len(field["options"]))

    def affected(identifier: str) -> tuple:
        if identifier not in controls:
            raise ValueError("Unknown rule target")
        targets = tuple(roles[field["id"]] for kind in _CONTROLS for field in form.get(kind, [])
                        if identifier == field["id"] or identifier in field.get("ancestors", []))
        if not targets:
            raise ValueError("Empty rule target")
        return targets

    rules = []
    for rule in form.get("conditionalRules", []):
        matcher = rule["matcher"]
        controller = matcher["componentIdentifier"]
        if (matcher["matcherType"] != "ChoiceMatcher" or not matcher["choiceIds"]
                or set(matcher) != {"matcherType", "componentIdentifier", "choiceIds"}
                or roles[controller] in colors or parents[rule["dependentId"]] != rule["ownerComponentId"]):
            raise ValueError("Unsupported choice rule")
        rules.append((roles[controller], sorted(groups[controller][choice] for choice in matcher["choiceIds"]),
                      affected(rule["dependentId"])))
    return (fields, sorted(rules)), layout, colors


def resolve_profile_photo_form(
    variants: list[dict[str, Any]], requested_asin: str | None,
) -> tuple[dict[str, Any], dict[str, Any]] | None:
    """Fail closed if any size cannot safely use the same personalization controls."""
    inspections = []
    try:
        for variant in variants:
            form = variant["customization"]
            if (not variant.get("customizationRaw") or variant.get("customizationComplete") is not True
                    or variant.get("customizationNeedsReview") or form["source"]["asin"] != variant["asin"]):
                return None
            inspections.append(_inspect(form))
        signature, _, shared = inspections[0]
        for other, _, colors in inspections[1:]:
            if other != signature:
                return None
            for role, labels in shared.items():
                labels.intersection_update(colors[role])
                if not labels:
                    return None
        for coordinates in zip(*(layout for _, layout, _ in inspections), strict=True):
            if max(coordinates) - min(coordinates) > _MAX_PREVIEW_DRIFT:
                return None

        representative = min(variants, key=lambda v: (v["asin"] != requested_asin, v["asin"]))
        form = representative["customization"]
        allowed = {}
        for (kind, index), labels in shared.items():
            group = form[kind][index]
            allowed[group["id"]] = {o["id"] for o in group["options"]
                                    if o.get("isAvailable") is not False and _label(o) in labels}
        projected = project_photo_form(form, allowed)
        if not projected or projected.get("conditionalRules", []) != form.get("conditionalRules", []):
            return None
        return representative, projected
    except (KeyError, TypeError, ValueError, AttributeError, IndexError):
        # Missing or broken references in one seller graph must not stop sibling designs.
        return None

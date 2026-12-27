"""Color selectors in a buyer's customization form do not set the product price."""

import re


_COLOR = re.compile(r"\bcolou?r(?:way)?s?\b|\bmàu\b", re.I)
_OTHER_CHARGE = re.compile(
    r"\b(?:sizes?|dimensions?|quantity|pack|bundle|add|upgrade|extra|remove|removal|full\s+colou?r|"
    r"colou?r\s+print(?:ing)?|print(?:ing)?\s+side|set\s+options?)\b", re.I,
)
_MIXED_FIELD = re.compile(
    r"(?:\b(?:and|with|or|plus)\b|[&/+])\s*(?:material|style|type|pen|wallet|strap|set)\b"
    r"|\b(?:material|style|type)\s*(?:and|or|[&/+])\s*colou?r", re.I,
)
_FEE_SUFFIX = re.compile(r"(?:[(\[]\s*)?\+\s*(?:US)?\$\s*\d+(?:[.,]\d+)?\s*[)\]]?\s*$", re.I)


def is_customization_color(label: str) -> bool:
    # Match the question, not the option values or the listing's actual variation axes.
    name = label.replace("_", " ").replace("-", " ")
    return bool(_COLOR.search(name) and not _OTHER_CHARGE.search(name) and not _MIXED_FIELD.search(name))


def without_color_fee(label: str) -> str:
    return _FEE_SUFFIX.sub("", label).strip() or label

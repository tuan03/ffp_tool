"""Jeminise variant presets for Bedding and Blanket ported from the production store."""

from __future__ import annotations

import re
from decimal import Decimal
from typing import Any

BEDDING_PRESET_ID = "jeminise_bedding_v3"
BLANKET_PRESET_ID = "jeminise_blanket_v2"
PREAUREUM_HANDBAG_PRESET_ID = "preaureum_handbag_v1"
PREAUREUM_HANDBAG_WALLET_PRESET_ID = "preaureum_handbag_wallet_v1"
PRESET_ID = BEDDING_PRESET_ID

# Standardized PreAureum Handbag Option Names & Values matching PreAureum store
PREAUREUM_SIZE_OPTION = "Size"
PREAUREUM_WALLET_OPTION = "Would you like to purchase a matching Leather Long Wallet?"
PREAUREUM_NO_WALLET = "No, thank you"
PREAUREUM_ADD_WALLET = "Yes, I want to"
PREAUREUM_WALLET_SURCHARGE = Decimal("26.00")

PREAUREUM_HANDBAG_SIZES: list[tuple[str, str, Decimal]] = [
    ('Medium (11.4" W x 7.9" H x 4.7" D)', "MD", Decimal("48.90")),
    ('Large (13.8" W x 10.6" H x 5.5" D)', "LG", Decimal("68.90")),
    ('X-Large (16.1" W x 13.4" H x 7.5" D)', "XL", Decimal("99.90")),
]

PREAUREUM_WALLET_VALUES: list[tuple[str, str, Decimal]] = [
    (PREAUREUM_NO_WALLET, "NW", Decimal("0.00")),
    (PREAUREUM_ADD_WALLET, "WW", PREAUREUM_WALLET_SURCHARGE),
]

# Standardized Bedding Option Names & Values matching Jeminise store
BEDDING_TYPE_OPTION = "Bedding Type"
BEDDING_SIZE_OPTION = "Size"
BEDDING_SET_OPTION = "Set Options"
NO_PILLOWS = "No Pillowcases"

# Backward compatibility aliases
TYPE_OPTION = BEDDING_TYPE_OPTION
SIZE_OPTION = BEDDING_SIZE_OPTION
PILLOW_OPTION = BEDDING_SET_OPTION

BEDDING_TYPES: list[dict[str, Any]] = [
    {
        "name": "Duvet Cover",
        "code": "DV",
        "pillowPrices": {"P0": Decimal("0"), "P1": Decimal("10"), "P2": Decimal("20")},
        "sizes": [
            ('US Twin (68" x 88")', "TW", Decimal("34.90")),
            ('US Full (78" x 88")', "FU", Decimal("44.90")),
            ('US Queen (88" x 88")', "QU", Decimal("49.90")),
            ('US King (104" x 88")', "KI", Decimal("59.90")),
        ],
    },
    {
        "name": "Quilt",
        "code": "QT",
        "pillowPrices": {"P0": Decimal("0"), "P1": Decimal("10"), "P2": Decimal("20")},
        "sizes": [
            ('Throw (60" x 70")', "TH", Decimal("46.90")),
            ('Twin (68" x 86")', "TW", Decimal("61.90")),
            ('Full (80" x 90")', "FU", Decimal("71.90")),
            ('Queen (90" x 90")', "QU", Decimal("81.90")),
            ('King (102" x 91")', "KI", Decimal("91.90")),
        ],
    },
    {
        "name": "Comforter",
        "code": "CF",
        "pillowPrices": {
            "P0": Decimal("0"),
            "P1": Decimal("10"),
            "P2": Decimal("15"),
            "P2S": Decimal("45"),
            "P4": Decimal("25"),
        },
        "sizes": [
            ("Twin (173 x 218 cm)", "TW", Decimal("64.90")),
            ("Full (200 x 230 cm)", "FU", Decimal("79.90")),
            ("Queen (228 x 228 cm)", "QU", Decimal("94.90")),
            ("King (228 x 264 cm)", "KI", Decimal("109.90")),
        ],
    },
]

PILLOW_VALUES = [
    (NO_PILLOWS, "P0"),
    ('1 Pillowcase (20" x 30")', "P1"),
    ('2 Pillowcases (20" x 30")', "P2"),
    ("2 Pillowcases + 1 Sheet", "P2S"),
    ('4 Pillowcases (20" x 30")', "P4"),
]

# Standardized Blanket Option Names & Values matching Jeminise store
BLANKET_MATERIAL_OPTION = "Material"
BLANKET_SIZE_OPTION = "Size"

BLANKET_MATERIALS: list[dict[str, Any]] = [
    {
        "name": "Fleece",
        "code": "FL",
        "sizes": [
            ('40" x 30"', "4030", Decimal("26.90")),
            ('50" x 40"', "5040", Decimal("36.90")),
            ('60" x 50"', "6050", Decimal("46.90")),
            ('80" x 60"', "8060", Decimal("56.90")),
        ],
    },
    {
        "name": "Sherpa",
        "code": "SH",
        "sizes": [
            ('40" x 30"', "4030", Decimal("41.90")),
            ('50" x 40"', "5040", Decimal("51.90")),
            ('60" x 50"', "6050", Decimal("66.90")),
            ('80" x 60"', "8060", Decimal("76.90")),
        ],
    },
]


def _source_token(value: str) -> str:
    return (re.sub(r"[^A-Za-z0-9]+", "-", value.strip()).strip("-").upper()[:64] or "SOURCE")


def build_jeminise_variants(source_id: str) -> list[dict[str, Any]]:
    """Build standardized 47 variants for Jeminise Bedding (Duvet Cover, Quilt, Comforter)."""
    variants: list[dict[str, Any]] = []
    for bedding_type in BEDDING_TYPES:
        for size_name, size_code, base_price in bedding_type["sizes"]:
            for pillow_name, pillow_code in PILLOW_VALUES:
                pillow_prices = bedding_type["pillowPrices"]
                if pillow_code not in pillow_prices:
                    continue
                amount = base_price + pillow_prices[pillow_code]
                variant_id = f"{BEDDING_PRESET_ID}:{bedding_type['code']}:{size_code}:{pillow_code}"
                variants.append({
                    "id": variant_id,
                    "sku": f"AMZ-{_source_token(source_id)}-{bedding_type['code']}-{size_code}-{pillow_code}",
                    "sourceAsin": None,
                    "options": {
                        BEDDING_TYPE_OPTION: bedding_type["name"],
                        BEDDING_SIZE_OPTION: size_name,
                        BEDDING_SET_OPTION: pillow_name,
                    },
                    "price": {"raw": f"${amount:.2f}", "amount": float(amount), "currency": "USD"},
                    "surcharge": None,
                    "metadata": {
                        "preset": BEDDING_PRESET_ID,
                        "inventoryPolicy": "DENY",
                        "tracked": False,
                        "requiresShipping": True,
                    },
                })
    if len(variants) != 47:
        raise RuntimeError("Jeminise bedding preset must contain exactly 47 variants")
    return variants


def build_jeminise_blanket_variants(source_id: str) -> list[dict[str, Any]]:
    """Build standardized 8 variants for Jeminise Blanket (Fleece, Sherpa x 4 sizes)."""
    variants: list[dict[str, Any]] = []
    for material in BLANKET_MATERIALS:
        mat_code = material["code"]
        for size_name, size_code, price in material["sizes"]:
            variant_id = f"{BLANKET_PRESET_ID}:{mat_code}:{size_code}"
            variants.append({
                "id": variant_id,
                "sku": f"AMZ-{_source_token(source_id)}-BL-{mat_code}-{size_code}",
                "sourceAsin": None,
                "options": {
                    BLANKET_MATERIAL_OPTION: material["name"],
                    BLANKET_SIZE_OPTION: size_name,
                },
                "price": {"raw": f"${price:.2f}", "amount": float(price), "currency": "USD"},
                "surcharge": None,
                "metadata": {
                    "preset": BLANKET_PRESET_ID,
                    "inventoryPolicy": "DENY",
                    "tracked": False,
                    "requiresShipping": True,
                },
            })
    if len(variants) != 8:
        raise RuntimeError("Jeminise blanket preset must contain exactly 8 variants")
    return variants


_BEDDING_FORMAT = re.compile(r"\b(?:bedding sets?|bed sets?|duvet covers?|comforters?|quilts?)\b", re.I)
_BLANKET_FORMAT = re.compile(r"\b(?:throw blankets?|(?:fleece|sherpa|hooded|wearable|plush) (?:blankets?|throws?))\b", re.I)


def _type_label(value: str) -> str | None:
    label = " ".join(re.findall(r"[a-z]+", value.casefold()))
    if re.fullmatch(r"(?:blankets?|throws?|throw blankets?|(?:fleece|sherpa|hooded) blankets?)", label):
        return BLANKET_PRESET_ID
    if label in {"bedding", "bedspreads", "bedspread", "duvet", "duvets"} or _BEDDING_FORMAT.fullmatch(label):
        return BEDDING_PRESET_ID
    return None


def build_jeminise_preset_variants(
    source_id: str,
    product_type: str = "",
    title: str = "",
    categories: list[str] | None = None,
    *,
    source_types: list[str] | None = None,
) -> tuple[list[dict[str, Any]], str | None]:
    """Use the operator's selection or clear evidence of the source's sold format."""
    preset = _type_label(product_type)
    if preset is None:
        evidence = {label for value in source_types or [] if (label := _type_label(value))}
        if _BEDDING_FORMAT.search(title) or _type_label(title) == BEDDING_PRESET_ID:
            evidence.add(BEDDING_PRESET_ID)
        if _BLANKET_FORMAT.search(title):
            evidence.add(BLANKET_PRESET_ID)
        if not evidence:
            evidence = {label for category in categories or [] if (label := _type_label(category))}
        if len(evidence) != 1:
            return [], None
        preset = evidence.pop()
    if preset == BLANKET_PRESET_ID:
        return build_jeminise_blanket_variants(source_id), BLANKET_PRESET_ID
    return build_jeminise_variants(source_id), BEDDING_PRESET_ID


_WALLET_TERM_RE = re.compile(r"\bwallets?\b", re.I)
_HANDBAG_OR_SIZE_RE = re.compile(
    r"\b(?:hand\s*bags?|bags?|purses?|satchels?|totes?|medium|large|x[\s-]*large|small|combo|set)\b|\+",
    re.I,
)
_NEGATED_WALLET_RE = re.compile(
    r"\b(?:no|none|without|exclude|excluding|don't|do\s+not)\b.{0,24}\bwallets?\b"
    r"|\b(?:hand)?bags?\s+only\b"
    r"|\bno\s*,?\s*thank\s+you\b"
    r"|\bno\s+thanks?\b"
    r"|^\s*(?:no|none)\s*$",
    re.I,
)
_POSITIVE_WALLET_CHOICE_RE = re.compile(
    r"\b(?:yes|add|with|include|including|want|matching|wallets?|combo|bundle|set)\b|\+",
    re.I,
)


def _iter_customization_option_groups(customization: dict[str, Any] | None) -> list[dict[str, Any]]:
    if not isinstance(customization, dict):
        return []
    groups: list[dict[str, Any]] = []
    for candidate in customization.get("optionGroups") or []:
        if isinstance(candidate, dict):
            groups.append(candidate)
    pricing = customization.get("pricing")
    if isinstance(pricing, dict):
        for candidate in pricing.get("paidOptionGroups") or []:
            if isinstance(candidate, dict):
                groups.append(candidate)
    for candidate in customization.get("pricingGroups") or []:
        if isinstance(candidate, dict):
            groups.append(candidate)
    return groups


def is_wallet_only_option_set(
    options: dict[str, Any] | None,
    excluded_option_names: set[str] | None = None,
) -> bool:
    """Return True when a source variant represents a standalone wallet without a handbag."""
    if not isinstance(options, dict):
        return False
    excluded = {name.casefold() for name in (excluded_option_names or set()) if name}
    values = [
        str(value).strip()
        for key, value in options.items()
        if str(key).casefold() not in excluded and str(value or "").strip()
    ]
    if not values:
        return False
    combined = " ".join(values)
    return (
        bool(_WALLET_TERM_RE.search(combined))
        and not bool(_NEGATED_WALLET_RE.search(combined))
        and not bool(_HANDBAG_OR_SIZE_RE.search(combined))
    )


def detect_preaureum_wallet_option(
    source_variants: list[dict[str, Any]],
    customization: dict[str, Any] | None = None,
    *,
    excluded_option_names: set[str] | None = None,
) -> bool:
    """Detect whether an Amazon handbag listing offers a matching wallet add-on option."""
    customizations: list[dict[str, Any]] = []
    if isinstance(customization, dict):
        customizations.append(customization)
    for variant in source_variants:
        if isinstance(variant, dict) and isinstance(variant.get("customization"), dict):
            customizations.append(variant["customization"])

    for form in customizations:
        for group in _iter_customization_option_groups(form):
            group_label = str(group.get("label") or "").strip()
            option_labels = [
                str(option.get("label") or "").strip()
                for option in group.get("options") or []
                if isinstance(option, dict) and str(option.get("label") or "").strip()
            ]
            if _WALLET_TERM_RE.search(group_label):
                if any(
                    not _NEGATED_WALLET_RE.search(label) and _POSITIVE_WALLET_CHOICE_RE.search(label)
                    for label in option_labels
                ):
                    return True
            for label in option_labels:
                if _WALLET_TERM_RE.search(label) and not _NEGATED_WALLET_RE.search(label):
                    return True

    excluded = {name.casefold() for name in (excluded_option_names or set()) if name}
    for variant in source_variants:
        options = variant.get("options") if isinstance(variant, dict) else None
        if not isinstance(options, dict):
            continue
        for key, raw_value in options.items():
            option_name = str(key).strip()
            if option_name.casefold() in excluded:
                continue
            option_value = str(raw_value or "").strip()
            if not option_value:
                continue
            if _WALLET_TERM_RE.search(option_name):
                if not _NEGATED_WALLET_RE.search(option_value) and _POSITIVE_WALLET_CHOICE_RE.search(option_value):
                    return True
            elif _WALLET_TERM_RE.search(option_value) and not _NEGATED_WALLET_RE.search(option_value):
                return True

    return False


def build_preaureum_handbag_variants(
    source_id: str,
    *,
    include_wallet: bool = False,
) -> tuple[list[dict[str, Any]], str]:
    """Build standardized 3-variant (size only) or 6-variant (size x wallet) PreAureum handbag preset."""
    token = _source_token(source_id)
    variants: list[dict[str, Any]] = []
    if not include_wallet:
        preset_id = PREAUREUM_HANDBAG_PRESET_ID
        for size_name, size_code, base_price in PREAUREUM_HANDBAG_SIZES:
            variants.append({
                "id": f"{preset_id}:{size_code}",
                "sku": f"AMZ-{token}-HB-{size_code}",
                "sourceAsin": None,
                "options": {
                    PREAUREUM_SIZE_OPTION: size_name,
                },
                "price": {"raw": f"${base_price:.2f}", "amount": float(base_price), "currency": "USD"},
                "surcharge": None,
                "metadata": {
                    "preset": preset_id,
                    "inventoryPolicy": "DENY",
                    "tracked": False,
                    "requiresShipping": True,
                },
            })
        if len(variants) != 3:
            raise RuntimeError("PreAureum handbag preset must contain exactly 3 variants")
        return variants, preset_id

    preset_id = PREAUREUM_HANDBAG_WALLET_PRESET_ID
    for size_name, size_code, base_price in PREAUREUM_HANDBAG_SIZES:
        for wallet_name, wallet_code, wallet_surcharge in PREAUREUM_WALLET_VALUES:
            amount = base_price + wallet_surcharge
            variants.append({
                "id": f"{preset_id}:{size_code}:{wallet_code}",
                "sku": f"AMZ-{token}-HB-{size_code}-{wallet_code}",
                "sourceAsin": None,
                "options": {
                    PREAUREUM_SIZE_OPTION: size_name,
                    PREAUREUM_WALLET_OPTION: wallet_name,
                },
                "price": {"raw": f"${amount:.2f}", "amount": float(amount), "currency": "USD"},
                "surcharge": None,
                "metadata": {
                    "preset": preset_id,
                    "inventoryPolicy": "DENY",
                    "tracked": False,
                    "requiresShipping": True,
                },
            })
    if len(variants) != 6:
        raise RuntimeError("PreAureum handbag + wallet preset must contain exactly 6 variants")
    return variants, preset_id

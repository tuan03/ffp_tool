"""Jeminise variant presets for Bedding and Blanket ported from the production store."""

from __future__ import annotations

import re
from decimal import Decimal
from typing import Any

BEDDING_PRESET_ID = "jeminise_bedding_v3"
BLANKET_PRESET_ID = "jeminise_blanket_v2"
PREAUREUM_HANDBAG_PRESET_ID = "preaureum_handbag_v1"
PREAUREUM_HANDBAG_WALLET_PRESET_ID = "preaureum_handbag_wallet_v1"
CHILLGEN_RECT_RUG_PRESET_ID = "chillgen_rect_rug_v1"
CHILLGEN_ROUND_RUG_PRESET_ID = "chillgen_round_rug_v1"
CHILLGEN_SHAPED_RUG_PRESET_ID = "chillgen_shaped_rug_v1"
CHILLGEN_KITCHEN_RUNNER_PRESET_ID = "chillgen_kitchen_runner_v1"
CHILLGEN_HALLWAY_RUNNER_PRESET_ID = "chillgen_hallway_runner_v1"
CHILLGEN_COIR_PRESET_ID = "chillgen_coir_doormat_v1"
CHILLGEN_DOORMAT_PRESET_ID = "chillgen_doormat_v1"
PRESET_ID = BEDDING_PRESET_ID

CHILLGEN_SIZE_OPTION = "Choose Your Size"

CHILLGEN_PRESETS: dict[str, dict[str, Any]] = {
    CHILLGEN_RECT_RUG_PRESET_ID: {
        "label": "DES-01 Rectangular Area Rug",
        "code": "RR",
        "productType": "Area Rug",
        "sizes": [
            ("X-Small: 2x3ft", "XS", Decimal("31.90")),
            ("Small: 3x5ft", "SM", Decimal("66.90")),
            ("Medium: 4x6ft", "MD", Decimal("101.90")),
            ("Large: 5x8ft", "LG", Decimal("136.90")),
        ],
    },
    CHILLGEN_ROUND_RUG_PRESET_ID: {
        "label": "DES-02 Round Area Rug",
        "code": "RD",
        "productType": "Area Rug",
        "sizes": [
            ("2x2 ft - XS", "2X2", Decimal("30.90")),
            ("3x3 ft - S", "3X3", Decimal("54.90")),
            ("4x4 ft - M", "4X4", Decimal("64.90")),
            ("5x5 ft - L", "5X5", Decimal("94.90")),
            ("6x6 ft - XL", "6X6", Decimal("124.90")),
        ],
    },
    CHILLGEN_SHAPED_RUG_PRESET_ID: {
        "label": "DES-03 Shaped / Die-Cut Area Rug",
        "code": "SH",
        "productType": "Area Rug",
        "sizes": [
            ('XS (18"x18")', "XS", Decimal("24.90")),
            ('S (24"x24")', "SM", Decimal("31.90")),
            ('M (36"x36")', "MD", Decimal("53.90")),
            ('L (48"x48")', "LG", Decimal("63.90")),
            ('XL (60"x60")', "XL", Decimal("93.90")),
            ('2XL (72"x72")', "2XL", Decimal("123.90")),
        ],
    },
    CHILLGEN_KITCHEN_RUNNER_PRESET_ID: {
        "label": "DES-04A Kitchen / Entryway Runner",
        "code": "KR",
        "productType": "Runner Rug",
        "sizes": [
            ('XS - 20"x31"', "XS", Decimal("30.90")),
            ('S - 20"x48"', "SM", Decimal("38.90")),
            ('M - 20"x60"', "MD", Decimal("44.90")),
            ('L - 24"x60"', "LG", Decimal("50.90")),
            ("Rug Set 1 (XS + M)", "SET1", Decimal("71.90")),
            ("Rug Set 2 (XS + L)", "SET2", Decimal("76.90")),
        ],
    },
    CHILLGEN_HALLWAY_RUNNER_PRESET_ID: {
        "label": "DES-04B Hallway Runner",
        "code": "HR",
        "productType": "Runner Rug",
        "sizes": [
            ("2x6 ft (Runner)", "2X6", Decimal("54.90")),
            ("2x8 ft (Runner)", "2X8", Decimal("69.90")),
            ("2x10 ft (Runner)", "2X10", Decimal("84.90")),
        ],
    },
    CHILLGEN_COIR_PRESET_ID: {
        "label": "DES-05B Coir Doormat",
        "code": "CDM",
        "productType": "Doormat",
        "sizes": [
            ('Small: 24"x16"', "SM", Decimal("35.90")),
            ('Medium: 32"x20"', "MD", Decimal("50.90")),
            ('Large: 36"x24"', "LG", Decimal("65.90")),
        ],
    },
    CHILLGEN_DOORMAT_PRESET_ID: {
        "label": "DES-05 Doormat",
        "code": "DM",
        "productType": "Doormat",
        "sizes": [
            ('Small: 24"x16"', "SM", Decimal("25.90")),
            ('Medium: 32"x20"', "MD", Decimal("29.90")),
            ('Large: 36"x24"', "LG", Decimal("34.90")),
        ],
    },
}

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
_JEMINISE_EXCLUDED_BLANKET_RE = re.compile(
    r"\b(?:"
    r"picnic\s+(?:blankets?|mats?|rugs?|towels?)"
    r"|camping\s+(?:mats?|pads?|sleeping\s+pads?|ground\s+sheets?)"
    r"|beach\s+(?:blankets?|mats?)"
    r"|(?:outdoor|foldable|portable)\s+(?:picnic|camping|beach|ground)\s+(?:blankets?|mats?)"
    r"|waterproof\s+(?:picnic|camping|outdoor|beach|ground)\s+(?:blankets?|mats?)"
    r"|sand[\s-]*proof"
    r"|waterproof\s+backing"
    r"|carry(?:ing)?\s+(?:bag|strap|handle|tote)"
    r"|fold(?:s|able)?\s+(?:into\s+a\s+)?(?:tote|bag|carry)"
    r"|sleeping\s+bags?"
    r"|(?:heated|electric|weighted)\s+blankets?"
    r"|pet\s+(?:mats?|pads?|beds?)"
    r")\b",
    re.I,
)


def detect_jeminise_excluded_blanket_signal(
    *,
    title: str = "",
    categories: list[str] | None = None,
    bullets: list[str] | None = None,
    description: str = "",
) -> str | None:
    """Return the matched signal when a source product is an outdoor/picnic mat or specialty non-throw blanket."""
    haystacks = [title, *(categories or []), *(bullets or []), description]
    for text in haystacks:
        if not text:
            continue
        match = _JEMINISE_EXCLUDED_BLANKET_RE.search(str(text))
        if match:
            return match.group(0).strip()
    return None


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
    bullets: list[str] | None = None,
    description: str = "",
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
        if detect_jeminise_excluded_blanket_signal(
            title=title,
            categories=categories,
            bullets=bullets,
            description=description,
        ):
            return [], None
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


_CHILLGEN_OPERATOR_TYPE_MAP: dict[str, str] = {
    "rectangular area rug": CHILLGEN_RECT_RUG_PRESET_ID,
    "rectangle area rug": CHILLGEN_RECT_RUG_PRESET_ID,
    "rectangular rug": CHILLGEN_RECT_RUG_PRESET_ID,
    "des-01": CHILLGEN_RECT_RUG_PRESET_ID,
    "des 01": CHILLGEN_RECT_RUG_PRESET_ID,
    "round area rug": CHILLGEN_ROUND_RUG_PRESET_ID,
    "round rug": CHILLGEN_ROUND_RUG_PRESET_ID,
    "circle rug": CHILLGEN_ROUND_RUG_PRESET_ID,
    "des-02": CHILLGEN_ROUND_RUG_PRESET_ID,
    "des 02": CHILLGEN_ROUND_RUG_PRESET_ID,
    "shaped area rug": CHILLGEN_SHAPED_RUG_PRESET_ID,
    "custom-shaped area rug": CHILLGEN_SHAPED_RUG_PRESET_ID,
    "custom shaped area rug": CHILLGEN_SHAPED_RUG_PRESET_ID,
    "die-cut area rug": CHILLGEN_SHAPED_RUG_PRESET_ID,
    "die cut area rug": CHILLGEN_SHAPED_RUG_PRESET_ID,
    "shaped rug": CHILLGEN_SHAPED_RUG_PRESET_ID,
    "des-03": CHILLGEN_SHAPED_RUG_PRESET_ID,
    "des 03": CHILLGEN_SHAPED_RUG_PRESET_ID,
    "kitchen runner": CHILLGEN_KITCHEN_RUNNER_PRESET_ID,
    "kitchen / entryway runner": CHILLGEN_KITCHEN_RUNNER_PRESET_ID,
    "kitchen rug": CHILLGEN_KITCHEN_RUNNER_PRESET_ID,
    "kitchen mat": CHILLGEN_KITCHEN_RUNNER_PRESET_ID,
    "entryway runner": CHILLGEN_KITCHEN_RUNNER_PRESET_ID,
    "des-04a": CHILLGEN_KITCHEN_RUNNER_PRESET_ID,
    "des 04a": CHILLGEN_KITCHEN_RUNNER_PRESET_ID,
    "hallway runner": CHILLGEN_HALLWAY_RUNNER_PRESET_ID,
    "hallway runner rug": CHILLGEN_HALLWAY_RUNNER_PRESET_ID,
    "long runner": CHILLGEN_HALLWAY_RUNNER_PRESET_ID,
    "des-04b": CHILLGEN_HALLWAY_RUNNER_PRESET_ID,
    "des 04b": CHILLGEN_HALLWAY_RUNNER_PRESET_ID,
    "coir doormat": CHILLGEN_COIR_PRESET_ID,
    "des-05b": CHILLGEN_COIR_PRESET_ID,
    "doormat": CHILLGEN_DOORMAT_PRESET_ID,
    "door mat": CHILLGEN_DOORMAT_PRESET_ID,
    "welcome mat": CHILLGEN_DOORMAT_PRESET_ID,
    "des-05": CHILLGEN_DOORMAT_PRESET_ID,
    "des 05": CHILLGEN_DOORMAT_PRESET_ID,
}

_CHILLGEN_DOORMAT_RE = re.compile(
    r"\b(?:door\s*mats?|welcome\s+mats?|front\s+door\s+mats?|entrance\s+mats?|entry\s+mats?|coir\s+mats?)\b",
    re.I,
)
_CHILLGEN_KITCHEN_RUNNER_RE = re.compile(
    r"\b(?:kitchen\s+(?:rugs?|mats?|runners?|floor\s+mats?|rug\s+sets?|mat\s+sets?)"
    r"|anti[\s-]*fatigue\s+(?:kitchen\s+)?mats?"
    r"|sink\s+(?:rugs?|mats?)"
    r"|2[\s-]*(?:piece|pcs?)\s+kitchen)\b",
    re.I,
)
_CHILLGEN_HALLWAY_RUNNER_RE = re.compile(
    r"\b(?:hallway\s+runners?|corridor\s+(?:rugs?|runners?)|stair\s+runners?|long\s+runners?)\b",
    re.I,
)
_CHILLGEN_GENERIC_RUNNER_RE = re.compile(
    r"\b(?:runner\s+rugs?|rug\s+runners?|entryway\s+runners?|floor\s+runners?)\b",
    re.I,
)
_CHILLGEN_ROUND_RE = re.compile(r"\b(?:round|circle|circular|diameter)\b", re.I)
_CHILLGEN_SHAPED_RE = re.compile(
    r"\b(?:die[\s-]*cut|custom[\s-]*shaped?|irregular(?:\s+shape)?|shaped\s+(?:area\s+)?rugs?"
    r"|contour(?:ed)?\s+rugs?|cut[\s-]*out\s+rugs?|novelty\s+shape)\b",
    re.I,
)
_CHILLGEN_AREA_RUG_RE = re.compile(r"\b(?:area\s+rugs?|rugs?|carpets?|floor\s+rugs?)\b", re.I)
_CHILLGEN_SHAPED_DETAIL_VALUES = {
    "irregular",
    "novelty",
    "specialty",
    "custom",
    "heart",
    "star",
    "cloud",
    "flower",
    "leaf",
    "animal",
    "semicircular",
    "half circle",
    "octagon",
    "hexagon",
}
_CHILLGEN_DIM_PAIR_RE = re.compile(
    r"(?P<a>\d+(?:\.\d+)?)\s*(?P<ua>\"|''|in(?:ch(?:es)?)?|'|ft|feet|foot|cm)?\s*(?:x|×|by)\s*"
    r"(?P<b>\d+(?:\.\d+)?)\s*(?P<ub>\"|''|in(?:ch(?:es)?)?|'|ft|feet|foot|cm)?",
    re.I,
)


def chillgen_operator_preset(product_type: str) -> str | None:
    normalized = " ".join(str(product_type or "").strip().casefold().split())
    if not normalized:
        return None
    if normalized in CHILLGEN_PRESETS:
        return normalized
    return _CHILLGEN_OPERATOR_TYPE_MAP.get(normalized)


def _to_inches(value: float, unit: str) -> float:
    u = unit.casefold()
    if u in {"'", "ft", "feet", "foot"}:
        return value * 12.0
    if u == "cm":
        return value / 2.54
    return value


def _extract_chillgen_size_signals(
    source_variants: list[dict[str, Any]] | None,
) -> tuple[bool, bool, bool, bool, bool]:
    """Return (has_round_label, has_kitchen_size, has_hallway_size, has_rect_size, square_only)."""
    has_round_label = False
    has_kitchen_size = False
    has_hallway_size = False
    has_rect_size = False
    parsed_dims: list[tuple[float, float]] = []

    for variant in source_variants or []:
        if not isinstance(variant, dict):
            continue
        options = variant.get("options")
        if not isinstance(options, dict):
            continue
        for key, raw_value in options.items():
            value = str(raw_value or "").strip()
            if not value:
                continue
            # Color and artwork names can contain "round" or dimensions that describe the print.
            if not re.search(r"\b(?:size|sizes|shape|diameter|dimensions?)\b", str(key), re.I):
                continue
            combined = f"{key} {value}"
            if _CHILLGEN_ROUND_RE.search(combined):
                has_round_label = True
            for match in _CHILLGEN_DIM_PAIR_RE.finditer(value):
                a_raw = float(match.group("a"))
                b_raw = float(match.group("b"))
                ua = (match.group("ua") or "").strip()
                ub = (match.group("ub") or "").strip()
                effective_ua = ua or ub
                effective_ub = ub or ua
                # Bare small numbers like 2x3, 3x5, 4x6, 5x8, 2x8 are feet; >= 12 are inches.
                if not effective_ua and not effective_ub:
                    if max(a_raw, b_raw) <= 12.0:
                        effective_ua = effective_ub = "ft"
                    else:
                        effective_ua = effective_ub = "in"
                a_in = _to_inches(a_raw, effective_ua)
                b_in = _to_inches(b_raw, effective_ub)
                short_side, long_side = (min(a_in, b_in), max(a_in, b_in))
                parsed_dims.append((short_side, long_side))
                if 16.0 <= short_side <= 32.0 and long_side >= 70.0 and (long_side / max(short_side, 1.0)) >= 2.4:
                    has_hallway_size = True
                elif 16.0 <= short_side <= 25.0 and 44.0 <= long_side <= 64.0 and (long_side / max(short_side, 1.0)) >= 2.0:
                    has_kitchen_size = True
                elif short_side >= 22.0 and long_side >= 34.0 and abs(long_side - short_side) >= 6.0 and (long_side / max(short_side, 1.0)) < 2.1:
                    has_rect_size = True

    square_only = bool(parsed_dims) and all(abs(long_s - short_s) <= 2.0 for short_s, long_s in parsed_dims)
    return has_round_label, has_kitchen_size, has_hallway_size, has_rect_size, square_only


def build_chillgen_variants(source_id: str, preset_id: str) -> list[dict[str, Any]]:
    """Build standardized Chillgen rug/doormat variants for a DES preset."""
    spec = CHILLGEN_PRESETS.get(preset_id)
    if spec is None:
        raise ValueError(f"Unsupported Chillgen preset: {preset_id}")
    token = _source_token(source_id)
    sku_code = spec["code"]
    variants: list[dict[str, Any]] = []
    for size_name, size_code, price in spec["sizes"]:
        variants.append({
            "id": f"{preset_id}:{size_code}",
            "sku": f"AMZ-{token}-{sku_code}-{size_code}",
            "sourceAsin": None,
            "options": {
                CHILLGEN_SIZE_OPTION: size_name,
            },
            "price": {"raw": f"${price:.2f}", "amount": float(price), "currency": "USD"},
            "surcharge": None,
            "metadata": {
                "preset": preset_id,
                "inventoryPolicy": "DENY",
                "tracked": False,
                "requiresShipping": True,
            },
        })
    if len(variants) != len(spec["sizes"]):
        raise RuntimeError(f"Chillgen preset {preset_id} variant count mismatch")
    return variants


CHILLGEN_BATH_REVIEW = "Thảm tắm (Bath Mat) chưa có bộ size và giá trong profile Chillgen."


def _corroborated_rug_identity(title: str, bullets: str, candidates: set[str]) -> str | None:
    """A use list can mention other rug types. Require independent evidence before resolving a conflict."""
    head = re.split(r"[,;|]|\bsuitable for\b|\bideal for\b|\bfor (?:the )?(?:living room|bedroom|kitchen)\b",
                    title, maxsplit=1, flags=re.I)[0]
    if re.search(r"\b(?:and|with)\s+(?:a\s+)?(?:round|door|welcome|area|shaped)|[&/+]\s*(?:a\s+)?(?:round|door|welcome|area|shaped)", head, re.I):
        return None
    round_rug = r"\b(?:round|circular)\s+(?:area\s+)?(?:rugs?|carpets?)\b"
    radial_sizes = re.search(r"\b(?:diameters?|sizes?)\s*(?:to|:|of)?\s*\d+(?:\s*,\s*\d+){2,}\s*(?:ft|feet)\b", bullets, re.I)
    if (re.search(round_rug, head, re.I) and not _CHILLGEN_DOORMAT_RE.search(head)
            and (re.search(round_rug, bullets, re.I) or radial_sizes)):
        choice = CHILLGEN_ROUND_RUG_PRESET_ID
    elif _CHILLGEN_DOORMAT_RE.match(head.strip()) and _CHILLGEN_DOORMAT_RE.search(bullets):
        choice = CHILLGEN_DOORMAT_PRESET_ID
    elif (re.search(r"\barea rugs?\b", head, re.I) and not _CHILLGEN_DOORMAT_RE.search(head)
          and _extract_chillgen_size_signals([{"options": {"Size": bullets}}])[3]):
        choice = CHILLGEN_RECT_RUG_PRESET_ID
    else:
        return None
    return choice if choice in candidates else None


def build_chillgen_preset_variants(
    source_id: str,
    product_type: str = "",
    title: str = "",
    categories: list[str] | None = None,
    *,
    source_variants: list[dict[str, Any]] | None = None,
    product_details: dict[str, Any] | None = None,
    bullet_points: list[str] | None = None,
) -> tuple[list[dict[str, Any]], str | None, list[str]]:
    """Resolve Chillgen DES-01..DES-05 preset from operator selection or fail-closed multi-signal evidence."""
    explicit_preset = chillgen_operator_preset(product_type)
    if explicit_preset is not None:
        return build_chillgen_variants(source_id, explicit_preset), explicit_preset, []

    category_text = " ".join(str(cat or "") for cat in (categories or []))
    title_text = str(title or "")
    combined_text = f"{title_text} {category_text}".strip()

    shape_value = ""
    if isinstance(product_details, dict):
        for key, value in product_details.items():
            if str(key).strip().casefold() in {"shape", "rug shape", "item shape"}:
                shape_value = str(value or "").strip().casefold()
                break

    has_round_size, has_kitchen_size, has_hallway_size, has_rect_size, square_only = (
        _extract_chillgen_size_signals(source_variants)
    )

    evidence: set[str] = set()

    if _CHILLGEN_DOORMAT_RE.search(combined_text):
        evidence.add(CHILLGEN_DOORMAT_PRESET_ID)

    has_kitchen_text = bool(_CHILLGEN_KITCHEN_RUNNER_RE.search(combined_text))
    has_hallway_text = bool(_CHILLGEN_HALLWAY_RUNNER_RE.search(combined_text))
    has_generic_runner_text = bool(_CHILLGEN_GENERIC_RUNNER_RE.search(combined_text)) or shape_value == "runner"

    if has_kitchen_text:
        evidence.add(CHILLGEN_KITCHEN_RUNNER_PRESET_ID)
    if has_hallway_text or (has_generic_runner_text and has_hallway_size):
        evidence.add(CHILLGEN_HALLWAY_RUNNER_PRESET_ID)
    elif has_generic_runner_text and has_kitchen_size and not has_hallway_size:
        evidence.add(CHILLGEN_KITCHEN_RUNNER_PRESET_ID)
    elif has_generic_runner_text and not has_kitchen_text:
        # Generic "Runner Rug" without kitchen or 6-10ft hallway evidence is ambiguous between 4A and 4B.
        evidence.add(CHILLGEN_KITCHEN_RUNNER_PRESET_ID)
        evidence.add(CHILLGEN_HALLWAY_RUNNER_PRESET_ID)

    if _CHILLGEN_ROUND_RE.search(title_text) or _CHILLGEN_ROUND_RE.search(shape_value) or has_round_size:
        evidence.add(CHILLGEN_ROUND_RUG_PRESET_ID)

    if _CHILLGEN_SHAPED_RE.search(combined_text) or shape_value in _CHILLGEN_SHAPED_DETAIL_VALUES:
        evidence.add(CHILLGEN_SHAPED_RUG_PRESET_ID)

    # Check if an explicit area-rug signal conflicts with doormat (e.g. "Doormat Area Rug").
    if CHILLGEN_DOORMAT_PRESET_ID in evidence and re.search(r"\barea\s+rugs?\b", title_text, re.I):
        evidence.add(CHILLGEN_RECT_RUG_PRESET_ID)

    if not evidence:
        if square_only:
            # Square-only source sizes without explicit Round or Shaped wording are ambiguous between DES-02 and DES-03.
            return [], None, [
                CHILLGEN_PRESETS[CHILLGEN_ROUND_RUG_PRESET_ID]["label"],
                CHILLGEN_PRESETS[CHILLGEN_SHAPED_RUG_PRESET_ID]["label"],
            ]
        is_explicit_rect = shape_value in {"rectangular", "rectangle"} or has_rect_size
        if is_explicit_rect or _CHILLGEN_AREA_RUG_RE.search(combined_text):
            evidence.add(CHILLGEN_RECT_RUG_PRESET_ID)

    bullets = " ".join(str(point) for point in bullet_points or [])
    bath_mat = r"\b(?:bath|bathroom)\s+(?:mats?|rugs?)\b"
    bath_construction = r"\b(?:diatomaceous|absorben\w*|quick[ -]dry|shower)\b"
    if (re.search(bath_mat, title_text, re.I) and re.search(bath_mat, bullets, re.I)
            and re.search(bath_construction, bullets, re.I)):
        return [], None, [CHILLGEN_BATH_REVIEW]

    # Vendor shape and actual size options constrain any textual tie-break.
    round_shape = shape_value in {"circle", "circular", "round"} or has_round_size
    rect_shape = shape_value in {"rectangle", "rectangular"} or has_rect_size
    if round_shape:
        evidence.add(CHILLGEN_ROUND_RUG_PRESET_ID)
    if rect_shape and CHILLGEN_ROUND_RUG_PRESET_ID in evidence:
        evidence.add(CHILLGEN_RECT_RUG_PRESET_ID)

    # A confirmed sold shape can disambiguate location keywords when the product name agrees.
    if round_shape and not rect_shape and evidence == {CHILLGEN_ROUND_RUG_PRESET_ID, CHILLGEN_DOORMAT_PRESET_ID}:
        primary = re.split(r"[,;|]|\bsuitable for\b|\bideal for\b", title_text, maxsplit=1, flags=re.I)[0]
        if _CHILLGEN_ROUND_RE.search(primary) and not _CHILLGEN_DOORMAT_RE.search(primary):
            evidence = {CHILLGEN_ROUND_RUG_PRESET_ID}

    if len(evidence) > 1 and evidence <= {
        CHILLGEN_RECT_RUG_PRESET_ID, CHILLGEN_DOORMAT_PRESET_ID, CHILLGEN_ROUND_RUG_PRESET_ID,
    }:
        choice = _corroborated_rug_identity(title_text, bullets, evidence)
        if choice and not (
            (choice == CHILLGEN_ROUND_RUG_PRESET_ID and rect_shape)
            or (choice != CHILLGEN_ROUND_RUG_PRESET_ID and round_shape)
            or (choice == CHILLGEN_RECT_RUG_PRESET_ID and square_only)
        ):
            evidence = {choice}

    if len(evidence) != 1:
        ordered_candidates = [
            CHILLGEN_PRESETS[pid]["label"]
            for pid in CHILLGEN_PRESETS
            if pid in evidence
        ]
        return [], None, ordered_candidates

    chosen = evidence.pop()
    if chosen == CHILLGEN_DOORMAT_PRESET_ID:
        details = product_details if isinstance(product_details, dict) else {}
        materials = [str(value) for key, value in details.items()
                     if str(key).strip().casefold() in {"material", "material type", "surface material", "fabric type"}]
        coir = r"\b(?:coir|coconut[- ]+fib(?:er|re)s?)\b"
        if (any(re.search(coir, value, re.I) for value in materials)
                or re.search(coir + r"(?![- ]+(?:brush|cleaner|accessor|design|motif|print|pattern))", title_text, re.I)
                or re.search(r"\b(?:made (?:from|of|with)|material:|faux|natural|imitation)\s+" + coir, bullets, re.I)):
            chosen = CHILLGEN_COIR_PRESET_ID
    return build_chillgen_variants(source_id, chosen), chosen, []

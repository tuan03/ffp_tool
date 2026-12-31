"""Post-sync review. Only the operator endpoint may consume a saved proposal."""

from decimal import Decimal, InvalidOperation
from difflib import SequenceMatcher
import json
import os
import re
import time
import uuid

from fastapi import HTTPException
from sqlalchemy import and_, func, select, String, Integer
from sqlalchemy.orm import Mapped, mapped_column

from ..variant_presets import (
    BEDDING_PRESET_ID,
    BLANKET_PRESET_ID,
    CHILLGEN_PRESETS,
    PREAUREUM_HANDBAG_PRESET_ID,
    PREAUREUM_HANDBAG_WALLET_PRESET_ID,
    build_chillgen_variants,
    build_jeminise_blanket_variants,
    build_jeminise_variants,
    build_preaureum_handbag_variants,
)
from .coordinator_models import Base, JSON_VALUE, CrawlJob, CrawlProductItem
from .seo_cli_gateway import GatewayError
from .seo_cli_models import SeoCliReservation


class Draft(Base):
    __tablename__ = "ffp_draft_audits"
    store: Mapped[str] = mapped_column(String(100), primary_key=True)
    gid: Mapped[str] = mapped_column(String(100), primary_key=True)
    item: Mapped[str] = mapped_column(String(100))
    source: Mapped[str] = mapped_column(String(500))
    title: Mapped[str] = mapped_column(String)
    synced: Mapped[str] = mapped_column(String(50))
    status: Mapped[str] = mapped_column(String(30), default="waiting")
    revision: Mapped[int] = mapped_column(Integer, default=0)
    snapshot: Mapped[dict] = mapped_column(JSON_VALUE, default=dict, deferred=True)
    report: Mapped[dict] = mapped_column(JSON_VALUE, default=dict)
    intent: Mapped[dict] = mapped_column(JSON_VALUE, default=dict)


class AuditEvent(Base):
    __tablename__ = "ffp_draft_audit_events"
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    store: Mapped[str] = mapped_column(String(100), index=True)
    gid: Mapped[str] = mapped_column(String(100), index=True)
    at: Mapped[int] = mapped_column(Integer)
    kind: Mapped[str] = mapped_column(String(30))
    payload: Mapped[dict] = mapped_column(JSON_VALUE)


def event(db, row, kind, **payload):
    db.add(
        AuditEvent(
            id=str(uuid.uuid4()), store=row.store, gid=row.gid, at=int(time.time()), kind=kind, payload=payload
        )
    )


def register(db, store, item, product_id, synced):
    match = re.fullmatch(r"(?:gid://shopify/Product/)?([0-9]+)", str(product_id or ""))
    if not match or not store or not synced:
        return
    gid = "gid://shopify/Product/" + match[1]
    product = (item.raw_payload or {}).get("product") or item.normalized_payload or item.raw_payload or {}
    values = dict(
        store=store,
        gid=gid,
        item=item.id,
        source=item.source_key[:500],
        title=str(product.get("title") or item.source_key)[:500],
        synced=str(synced),
    )
    insert_drafts(db, [values])
    if item.source_key.startswith("amazon:"):
        from .amazon_sales_sources import remember_link
        remember_link(db, store, gid, item)


def insert_drafts(db, values):
    if db.get_bind().dialect.name == "postgresql":
        from sqlalchemy.dialects.postgresql import insert
    else:
        from sqlalchemy.dialects.sqlite import insert
    db.execute(insert(Draft).on_conflict_do_nothing(index_elements=["store", "gid"]), values)


def import_synced(db, store):
    result = CrawlProductItem.shopify_result
    query = (
        select(
            CrawlProductItem.id,
            result["productId"].as_string(),
            result["review"]["syncedAt"].as_string(),
            CrawlProductItem.completed_at,
            CrawlProductItem.source_key,
            func.coalesce(
                CrawlProductItem.raw_payload["product"]["title"].as_string(),
                CrawlProductItem.raw_payload["title"].as_string(),
                CrawlProductItem.normalized_payload["title"].as_string(),
            ),
        )
        .join(CrawlJob, CrawlJob.id == CrawlProductItem.job_id)
        .where(
            func.coalesce(
                func.nullif(result["review"]["storeId"].as_string(), ""), CrawlJob.settings["storeId"].as_string()
            )
            == store,
            CrawlProductItem.status == "completed",
            result["noOp"].as_boolean().is_not(True),
            result["productId"].as_string().is_not(None),
            result["skippedExistingShopify"].as_boolean().is_not(True),
            result["skippedExistingPipeline"].as_boolean().is_not(True),
        )
        .order_by(CrawlProductItem.completed_at.desc())
    )
    known = set(db.scalars(select(Draft.gid).where(Draft.store == store)))
    pending = []
    for key, product_id, synced, completed, source, title in db.execute(query):
        gid = "gid://shopify/Product/" + str(product_id).split("/")[-1]
        if gid in known or not completed or not re.fullmatch(r"gid://shopify/Product/[0-9]+", gid):
            continue
        pending.append(
            dict(
                store=store,
                gid=gid,
                item=key,
                source=source,
                title=str(title or source)[:500],
                synced=synced or completed.isoformat(),
            )
        )
        known.add(gid)
    for offset in range(0, len(pending), 250):
        insert_drafts(db, pending[offset : offset + 250])
    return len(pending)


def gateway_call(gateway, payload):
    secret = os.getenv("GATEWAY_AUTH_TOKEN")
    if not secret:
        raise GatewayError("GATEWAY_AUTH_UNAVAILABLE")
    return gateway.request(
        "/internal/draft-audit",
        "Bearer " + secret,
        payload,
    )


def shop(gateway, row, write=None):
    return gateway_call(gateway, {"store": row.store, "id": row.gid, **({"write": write} if write else {})})


def checks(snapshot):
    fields = snapshot["fields"]
    hints = []
    for key, value in fields.items():
        if not value.strip():
            hints.append("EMPTY " + key)
    if not snapshot.get("variants"):
        hints.append("MISSING_VARIANTS")
    if not snapshot.get("images"):
        hints.append("MISSING_GALLERY")
    if snapshot.get("channels") != "none":
        hints.append("CHANNELS_" + str(snapshot.get("channels")))
    limits = (snapshot.get("profile") or {}).get("seoConstraints", {})
    for key, value in fields.items():
        limit = limits.get(
            "maxAltCharacters"
            if key.startswith("alt:")
            else {"seoTitle": "maxTitleCharacters", "seoDescription": "maxDescriptionCharacters"}.get(key, "")
        )
        if limit and len(value) > limit:
            hints.append("TOO_LONG " + key)
    variants = snapshot.get("variants", [])
    names = [v.get("title") for v in variants]
    if len(names) != len(set(names)):
        hints.append("DUPLICATE_VARIANT")
    if snapshot.get("customize"):
        try:
            json.loads(snapshot["customize"])
        except ValueError:
            hints.append("INVALID_CUSTOMIZE_JSON")
    return hints


def critical_structural_findings(snapshot):
    structural = []
    if not snapshot.get("variants"):
        structural.append({
            "id": str(uuid.uuid4()),
            "code": "MISSING_VARIANTS",
            "field": "variants",
            "severity": "critical",
            "evidence": "Sản phẩm trên Shopify chưa có biến thể nào.",
            "suggestion": "Chọn bộ preset biến thể chuẩn của store hoặc đồng bộ lại sản phẩm.",
        })
    if not snapshot.get("images"):
        structural.append({
            "id": str(uuid.uuid4()),
            "code": "MISSING_GALLERY",
            "field": "gallery",
            "severity": "critical",
            "evidence": "Sản phẩm trên Shopify chưa có ảnh nào.",
            "suggestion": "Kiểm tra và đồng bộ lại hình ảnh sản phẩm trên Shopify.",
        })
    if snapshot.get("customize"):
        try:
            json.loads(snapshot["customize"])
        except ValueError:
            structural.append({
                "id": str(uuid.uuid4()),
                "code": "INVALID_CUSTOMIZE_JSON",
                "field": "customize",
                "severity": "critical",
                "evidence": "Dữ liệu JSON cá nhân hóa trên Shopify bị lỗi cú pháp.",
                "suggestion": "Kiểm tra và đồng bộ lại cấu hình cá nhân hóa.",
            })
    return structural


READ_ONLY = {"customize", "price", "variants", "category", "collections", "tags", "gallery", "channels", "other"}
LEVELS = ("critical", "high", "medium", "suggestion")


def _store_preset_family(store):
    lowered = str(store or "").strip().lower()
    if "preaureum" in lowered or "preaurem" in lowered:
        return "preaureum"
    if "jeminise" in lowered:
        return "jeminise"
    if "chillgen" in lowered:
        return "chillgen"
    return None


def _summarize_preset(preset_id, label, raw_variants):
    option_map = {}
    variants = []
    prices = []
    for variant in raw_variants:
        opts = variant.get("options") or {}
        option_values = []
        for name, value in opts.items():
            option_map.setdefault(name, [])
            if value not in option_map[name]:
                option_map[name].append(value)
            option_values.append({"optionName": name, "name": value})
        amount = Decimal(str((variant.get("price") or {}).get("amount") or "0"))
        price_str = f"{amount:.2f}"
        prices.append(amount)
        variants.append({
            "title": " / ".join(opts.values()),
            "price": price_str,
            "optionValues": option_values,
        })
    price_range = f"${min(prices):.2f}–${max(prices):.2f}" if prices else ""
    return {
        "id": preset_id,
        "label": label,
        "variantCount": len(variants),
        "priceRange": price_range,
        "productOptions": [{"name": k, "values": v} for k, v in option_map.items()],
        "variants": variants,
    }


COVER_PROFILE = "preaureum_bible_cover_v1"
NIV_PROFILE = "preaureum_niv_engraved_bible_v1"
NOTEBOOK_PROFILE = "preaureum_notebook_v1"
NOTEBOOK_SET_PROFILE = "preaureum_notebook_set_v1"


def _fixed_profile_presets(product, *, family="bible_cover"):
    # Only the server-compiled table used for this sync may be proposed for repair.
    if family == "niv_engraved_bible":
        key, label, counts = NIV_PROFILE, "NIV Engraved Bible", (2,)
        rule = ("Sách NIV có hai lựa chọn khắc theo hồ sơ. Khắc mặt sau chỉ áp dụng với Front & Back. "
                "Ô nội dung mặt sau là tùy chọn nếu nguồn có. Không yêu cầu thêm lựa chọn mặt khắc trong Customize.")
    elif family == "notebook":
        key = NOTEBOOK_SET_PROFILE if product.get("profileKey") == NOTEBOOK_SET_PROFILE else NOTEBOOK_PROFILE
        label = "Notebook"
        counts = (2, 2) if key == NOTEBOOK_SET_PROFILE else (2,)
        rule = ("Notebook luôn có hai kiểu in. Chỉ thêm lựa chọn bộ có bút khi ảnh chính cho thấy sổ và bút cùng hộp. "
                "Màu sổ và màu thiết kế thuộc Customize. Không áp dụng bảng túi hoặc ví.")
    else:
        key, label, counts = COVER_PROFILE, "Bible Cover", (2, 4, 2)
        rule = "Bible Cover dùng đúng bảng biến thể đã đồng bộ từ hồ sơ. Dây da và sổ là tùy chọn trả phí, kể cả khi ảnh không có phụ kiện. Không áp dụng bảng túi hoặc ví."
    context = {"family": family, "presets": [], "normalizationRules": [rule]}
    expected = 1
    for count in counts:
        expected *= count
    order, variants = product.get("optionOrder"), product.get("variants")
    if (product.get("profileKey") != key or not isinstance(order, list) or len(order) != len(counts)
            or not all(isinstance(name, str) and name for name in order) or len(set(order)) != len(order)
            or not isinstance(variants, list) or len(variants) != expected):
        return context
    ordered = []
    for row in variants:
        if not isinstance(row, dict) or not isinstance(row.get("metadata"), dict) or row["metadata"].get("profileKey") != key:
            return context
        opts, price = row.get("options"), row.get("price")
        if (not isinstance(opts, dict) or set(opts) != set(order)
                or not all(isinstance(value, str) and value for value in opts.values())
                or not isinstance(price, dict) or price.get("currency") != "USD"
                or not isinstance(price.get("amount"), (int, float)) or not 0 < price["amount"] < 1_000_000):
            return context
        ordered.append({"options": {name: opts[name] for name in order}, "price": price})
    if key == NIV_PROFILE and (order != ["Where do you want to custom?"]
                               or [row["options"][order[0]] for row in ordered] != ["Just The Front", "Front & Back"]):
        return context
    if (len({tuple(row["options"].values()) for row in ordered}) == expected
            and all(len({row["options"][name] for row in ordered}) == count for name, count in zip(order, counts))):
        context["presets"] = [_summarize_preset(key, label, ordered)]
    return context


def review_presets(db, row):
    item = db.get(CrawlProductItem, row.item) if db is not None and getattr(row, "item", None) else None
    payload = (item.normalized_payload or {}) if item else {}
    return store_variant_presets(row.store, payload.get("product") or payload, getattr(row, "snapshot", None))


def store_variant_presets(store, product=None, snapshot=None):
    family = _store_preset_family(store)
    product = product or {}
    if family == "preaureum" and (product.get("profileKey") == NIV_PROFILE
                                   or product.get("productType") == "NIV Engraved Bible"
                                   or (snapshot or {}).get("type") == "NIV Engraved Bible"):
        return _fixed_profile_presets(product, family="niv_engraved_bible")
    if family == "preaureum" and (product.get("profileKey") in (NOTEBOOK_PROFILE, NOTEBOOK_SET_PROFILE)
                                   or product.get("productType") == "Notebook"
                                   or (snapshot or {}).get("type") == "Notebook"):
        return _fixed_profile_presets(product, family="notebook")
    if family == "preaureum" and (product.get("profileKey") == COVER_PROFILE
                                   or product.get("productType") == "Bible Cover"
                                   or (snapshot or {}).get("type") == "Bible Cover"):
        return _fixed_profile_presets(product)
    if family == "preaureum":
        bag_only, _ = build_preaureum_handbag_variants("SAMPLE", include_wallet=False)
        bag_wallet, _ = build_preaureum_handbag_variants("SAMPLE", include_wallet=True)
        return {
            "family": "preaureum",
            "normalizationRules": [
                'PreAureum chủ động chuẩn hóa nhãn kích thước trên ảnh nguồn (Small/Medium/Large) sang Medium (11.4" W x 7.9" H x 4.7" D), Large (13.8" W x 10.6" H x 5.5" D), X-Large (16.1" W x 13.4" H x 7.5" D).',
                "Chủ động bỏ lựa chọn Choose Material (PU Leather / Twill Faux Leather) và không tách màu quai đen/trắng. KHÔNG báo lỗi về các chuẩn hóa này.",
                "Bảng giá cố định PreAureum: Túi riêng (preaureum_handbag_v1) 48.90 / 68.90 / 99.90 USD; Túi + Ví (preaureum_handbag_wallet_v1) thêm tùy chọn ví +26.00 USD -> 48.90 / 74.90 / 68.90 / 94.90 / 99.90 / 125.90 USD.",
                "Chỉ cần kiểm tra ảnh sản phẩm có ví đi kèm hay không để chọn đúng preset: nếu ảnh có ví mà Shopify chỉ có 3 biến thể túi riêng -> đề xuất field='variants' với after='preaureum_handbag_wallet_v1'; ngược lại nếu ảnh không có ví mà Shopify có 6 biến thể -> đề xuất after='preaureum_handbag_v1'.",
            ],
            "presets": [
                _summarize_preset(PREAUREUM_HANDBAG_PRESET_ID, "Túi riêng (3 biến thể · $48.90–$99.90)", bag_only),
                _summarize_preset(PREAUREUM_HANDBAG_WALLET_PRESET_ID, "Túi + Ví (6 biến thể · $48.90–$125.90)", bag_wallet),
            ],
        }
    if family == "jeminise":
        bedding = build_jeminise_variants("SAMPLE")
        blanket = build_jeminise_blanket_variants("SAMPLE")
        return {
            "family": "jeminise",
            "normalizationRules": [
                "Jeminise dùng bảng giá và tổ hợp cố định theo preset Bedding (47 biến thể: Duvet Cover / Quilt / Comforter) hoặc Blanket (8 biến thể: Fleece / Sherpa); chủ động bỏ các lựa chọn nguồn không thuộc preset.",
                "Nếu sản phẩm áp nhầm preset giữa Bedding và Blanket, đề xuất field='variants' với after là đúng presetId tương ứng.",
            ],
            "presets": [
                _summarize_preset(BEDDING_PRESET_ID, "Bedding Set (47 biến thể · Duvet/Quilt/Comforter)", bedding),
                _summarize_preset(BLANKET_PRESET_ID, "Blanket (8 biến thể · Fleece/Sherpa)", blanket),
            ],
        }
    if family == "chillgen":
        presets = [
            _summarize_preset(
                preset_id,
                f"{spec['label']} ({len(spec['sizes'])} biến thể)",
                build_chillgen_variants("SAMPLE", preset_id),
            )
            for preset_id, spec in CHILLGEN_PRESETS.items()
        ]
        return {
            "family": "chillgen",
            "normalizationRules": [
                "Chillgen dùng bảng giá cố định 6 loại thảm (DES-01 đến DES-05) với tùy chọn duy nhất Choose Your Size; chủ động bỏ các kích thước/lựa chọn ngoài bảng giá preset.",
                "Nếu sản phẩm áp nhầm loại thảm so với ảnh/mô tả, đề xuất field='variants' với after là đúng presetId của loại thảm đó.",
            ],
            "presets": presets,
        }
    return {"family": None, "normalizationRules": [], "presets": []}


def find_store_variant_preset(store, preset_id, context=None):
    if not isinstance(preset_id, str) or not preset_id.strip():
        return None
    clean = preset_id.strip()
    for preset in (context or store_variant_presets(store))["presets"]:
        if preset["id"] == clean:
            return preset
    return None


def _variant_signature(variants):
    pairs = []
    for variant in variants or []:
        if not isinstance(variant, dict):
            continue
        title = str(variant.get("title") or "").strip()
        try:
            price = f"{Decimal(str(variant.get('price') or '0')):.2f}"
        except (InvalidOperation, ValueError):
            price = str(variant.get("price") or "").strip()
        pairs.append((title, price))
    return sorted(pairs)


def _describe_variants(variants):
    if not variants:
        return "Trống"
    lines = [f"{v.get('title', '')} — ${v.get('price', '')}" for v in variants[:12]]
    if len(variants) > 12:
        lines.append(f"… (+{len(variants) - 12} biến thể)")
    return "\n".join(lines)


def _extract_source_identity(row):
    raw_source = str(row.source or "").strip()
    if raw_source.startswith("manual:"):
        return "manual", raw_source[7:]
    if raw_source.lower().startswith("etsy:"):
        listing_id = raw_source.split(":", 1)[1].strip()
        if re.fullmatch(r"\d{6,20}", listing_id):
            return "etsy", listing_id
    for variant in (row.snapshot or {}).get("variants") or []:
        sku = str(variant.get("sku") or "").strip()
        etsy_match = re.match(r"^ETSY-(\d{6,20})(?:-|$)", sku, re.I)
        if etsy_match:
            return "etsy", etsy_match.group(1)
        amz_match = re.match(r"^AMZ-([A-Z0-9]{6,20})(?:-|$)", sku, re.I)
        if amz_match:
            return "amazon", amz_match.group(1).upper()
    if raw_source.lower().startswith("amazon:"):
        asin = raw_source.split(":", 1)[1].strip().upper()
        if asin:
            return "amazon", asin
    token = re.sub(r"[^A-Za-z0-9]", "", raw_source.split(":")[-1]).upper()
    return "amazon", token or row.gid.split("/")[-1]


def build_variant_set_payload(row, preset_id, db=None):
    preset = find_store_variant_preset(row.store, preset_id, review_presets(db, row))
    if not preset:
        raise HTTPException(422, "Bộ preset biến thể không hợp lệ cho store này.")
    source_platform, source_id = _extract_source_identity(row)
    return {
        "presetId": preset["id"],
        "sourcePlatform": source_platform,
        "sourceId": source_id,
        "productOptions": preset["productOptions"],
        "variants": [
            {"price": v["price"], "optionValues": v["optionValues"]}
            for v in preset["variants"]
        ],
    }


def validate_aeo(value):
    bundle = json.loads(value)
    if not isinstance(bundle, dict) or set(bundle) != {"quickSummary", "faq", "jsonLd"}:
        raise ValueError("Invalid AEO keys")
    if not isinstance(bundle["quickSummary"], str) or not bundle["quickSummary"].strip():
        raise ValueError("Provide quickSummary")
    faq = bundle["faq"]
    if (
        not isinstance(faq, list)
        or not faq
        or not all(
            isinstance(pair, dict)
            and set(pair) == {"question", "answer"}
            and all(isinstance(v, str) and v.strip() for v in pair.values())
            for pair in faq
        )
    ):
        raise ValueError("Provide FAQ questions and answers")
    if not isinstance(bundle["jsonLd"], str) or "</script" in bundle["jsonLd"].lower():
        raise ValueError("Invalid JSON-LD")
    schema = json.loads(bundle["jsonLd"])
    graph = schema.get("@graph") if isinstance(schema, dict) else None
    if not isinstance(graph, list) or schema.get("@context") != "https://schema.org":
        raise ValueError("Use a schema.org @graph")
    for kind in ("Product", "FAQPage"):
        if not any(
            isinstance(node, dict)
            and (node.get("@type") == kind or isinstance(node.get("@type"), list) and kind in node["@type"])
            for node in graph
        ):
            raise ValueError("Include Product and FAQPage nodes")


def validate_report(report, fields, *, store=None, current_variants=None, presets=None):
    if not isinstance(report.get("summary"), str) or not report["summary"].strip():
        raise ValueError("Provide summary")
    findings = report.get("findings")
    if not isinstance(findings, list) or len(findings) > 300:
        raise ValueError("Provide findings array")
    result = []
    for finding in findings:
        if not isinstance(finding, dict) or not all(
            isinstance(finding.get(k), str) and finding[k].strip()
            for k in ("code", "field", "severity", "evidence", "suggestion")
        ):
            raise ValueError("Each issue needs code, field, severity, evidence, suggestion")
        field = finding["field"]
        if (field not in fields and field != "variants") or finding["severity"] not in LEVELS:
            raise ValueError("Only submit actionable findings for editable fields or variants preset; omit manual advisory findings")
        if not re.fullmatch("[A-Z][A-Z0-9_]{1,60}", finding["code"]):
            raise ValueError("Use stable UPPER_CASE issue codes")
        entry = {k: finding[k][:2000] for k in ("code", "field", "severity", "evidence", "suggestion")}
        entry["id"] = str(uuid.uuid4())
        after = finding.get("after")
        if after is None:
            raise ValueError("Every finding must include a valid after replacement; omit manual advisory findings")
        if field == "variants":
            preset = find_store_variant_preset(store, after, presets) if isinstance(after, str) else None
            if not preset:
                raise ValueError("Invalid or protected replacement")
            if current_variants is not None and _variant_signature(current_variants) == _variant_signature(preset["variants"]):
                continue
            entry.update(before=_describe_variants(current_variants or []), after=preset["id"])
        else:
            if field not in fields or not isinstance(after, str) or not after.strip() or len(after) > 100000:
                raise ValueError("Invalid or protected replacement")
            if after == fields[field]:
                continue
            if field == "descriptionHtml" and re.search(
                "[<>]",
                re.sub(r"</?(?:p|ul|li|ol|br|strong|b|em|i|h[2-6]|div|section)\s*/?>", "", after, flags=re.I),
            ):
                raise ValueError("Use simple HTML without attributes")
            if field == "aeo":
                validate_aeo(after)
            if field == "title" and len(after) > 255:
                raise ValueError("Title exceeds 255 characters")
            if field == "seoTitle" and fields.get("seoTitle", "") == "" and after.strip() == fields.get("title", "").strip():
                raise ValueError("SEO title must differ from product title when seoTitle is empty")
            entry.update(before=fields[field], after=after)
        if any(x["field"] == field and x["code"] == entry["code"] for x in result):
            raise ValueError("Merge duplicate findings")
        result.append(entry)
    return result


def _resolve_feedback_field(field, row):
    if isinstance(field, str) and field.startswith("gallery-position-"):
        return next(
            (
                f["field"]
                for f in row.report.get("findings", [])
                if f["field"].startswith("alt:") and field == "gallery-position-" + str(f.get("position"))
            ),
            None,
        )
    return field


def feedback_field(feedback, row):
    return _resolve_feedback_field(feedback.get("field"), row)


def feedback_entries(feedback, row):
    if not isinstance(feedback, dict):
        return []
    raw_items = feedback.get("items")
    if isinstance(raw_items, list):
        resolved = []
        for entry in raw_items:
            if not isinstance(entry, dict):
                continue
            target = _resolve_feedback_field(entry.get("field"), row)
            text = str(entry.get("text") or "").strip()
            if target and text:
                resolved.append({"field": target, "text": text})
        return resolved
    target = feedback_field(feedback, row)
    text = str(feedback.get("text") or "").strip()
    return [{"field": target, "text": text}] if target and text else []


def classify(findings):
    if any("after" not in x or x["severity"] in ("critical", "high") for x in findings):
        return "attention"
    return "proposed" if findings else "passed"


def merge_feedback(old, new, field):
    if not field:
        return new
    allowed = {field} if isinstance(field, str) else set(field)
    if not allowed:
        return new
    if any(x["field"] not in allowed for x in new):
        raise ValueError("Revise the requested field only")
    return [x for x in old if x["field"] not in allowed] + new


def legacy_etsy_id(variants):
    ids = {match[1] for variant in (variants or []) if isinstance(variant, dict)
           if (match := re.match(r"^ETSY-([0-9]{6,20})(?:-|$)", str(variant.get("sku")), re.I))}
    return ids.pop() if len(ids) == 1 else None


def draft_sources(store):
    from .amazon_sales_sources import SalesLink, display_asin_fields

    return (
        select(Draft, *display_asin_fields(), SalesLink.asins[0].as_string())
        .outerjoin(CrawlProductItem, and_(Draft.item == CrawlProductItem.id,
                                         Draft.source == CrawlProductItem.source_key))
        .outerjoin(SalesLink, and_(SalesLink.store == Draft.store, SalesLink.gid == Draft.gid,
                                   SalesLink.item == Draft.item, SalesLink.source == Draft.source))
        .where(Draft.store == store)
    )


def public_row(row, *asins):
    from .amazon_sales_sources import display_asin

    child = display_asin(row.source.split(":")[1], *asins) if row.source.lower().startswith("amazon:") else None
    return dict(
        gid=row.gid,
        title=row.title,
        source=row.source,
        **({"sourceAsin": child} if child else {}),
        synced=row.synced,
        status=row.status,
        revision=row.revision,
        report=row.report,
        deleting=row.intent.get("action") == "delete",
        publishing=row.intent.get("action") == "queued_publish",
    )


def row_for(db, batch):
    return db.get(Draft, (batch.store, batch.state["jobIds"][batch.state["cursor"]]), with_for_update=True)


def neighbors(db, row):
    candidates = db.execute(
        select(
            Draft.gid,
            Draft.title,
            Draft.report["seoTitle"].as_string().label("seoTitle"),
            Draft.report["type"].as_string().label("type"),
            Draft.status,
        ).where(Draft.store == row.store, Draft.gid != row.gid, Draft.status != "excluded")
    )

    def score(record):
        return (
            SequenceMatcher(None, row.title.lower(), record.title.lower()).ratio()
            + 0.2 * bool(record.type and record.type == row.snapshot.get("type"))
            + 0.1 * (record.status == "passed")
        )

    return [
        dict(gid=r.gid, title=r.title, seoTitle=r.seoTitle, status=r.status)
        for r in sorted(candidates, key=score, reverse=True)[:5]
    ]


def record_snapshot(row, live):
    row.snapshot = live
    row.revision += 1
    if live.get("status") != "DRAFT":
        row.status, row.report = "excluded", {"summary": str(live.get("status"))}
        return False
    row.title = live["fields"]["title"]
    return True


def gallery_order(snapshot):
    return [image.get("mediaGid") for image in snapshot.get("images", [])]


def same_content(left, right):
    return gallery_order(left) == gallery_order(right) and all(
        left.get(key) == right.get(key)
        for key in (
            "hash",
            "updatedAt",
            "status",
            "variants",
            "customize",
            "channels",
            "tags",
            "category",
            "collections",
        )
    )


def prepare_review(db, batch, gateway):
    row = row_for(db, batch)
    feedback = batch.state.get("feedback")
    live = shop(gateway, row)
    unchanged = same_content(row.snapshot, live)
    if not record_snapshot(row, live):
        return False
    if feedback and not unchanged:
        row.status, row.report = "stale", {"summary": "Dữ liệu Shopify đã thay đổi. Cần kiểm tra lại."}
        return False
    if not feedback:
        row.report = {"summary": "Đã tải Draft, đang chờ báo cáo."}
        row.status = "waiting"
    return True


def _field_matches(key, target, actual, fields, snapshot, live, *, write_confirmed=False):
    if key == "aeo" and actual:

        def canonical(value):
            parsed = json.loads(value)
            parsed["jsonLd"] = json.loads(parsed["jsonLd"])
            return parsed

        try:
            return canonical(actual) == canonical(target), False
        except (TypeError, ValueError, KeyError):
            return False, False
    if actual == target:
        return True, False
    default_title = (
        key == "seoTitle"
        and actual == ""
        and fields.get("title") == target
        and (
            snapshot["fields"].get("title") == target
            or fields.get("title") == target
        )
        and (write_confirmed or live.get("updatedAt") != snapshot.get("updatedAt"))
    )
    return default_title, default_title


def settle_write(db, row, live, *, write_confirmed=False):
    intent = row.intent
    if intent.get("action") == "delete":
        if live.get("status") == "DELETED":
            record_snapshot(row, live)
            row.intent = {}
            event(db, row, "deleted", **intent)
        return
    if intent.get("action") == "publish":
        # ACTIVE alone does not prove that the channel policy was applied.
        row.status = "uncertain"
        return
    if intent.get("action") == "queued_publish":
        return
    if live.get("status") != "DRAFT":
        row.status = "uncertain"
        return
    fields = live["fields"]
    items = intent.get("items") if intent.get("action") == "apply_batch" and isinstance(intent.get("items"), list) else [intent]
    default_title_ids = set()
    for item in items:
        if item["field"] == "variants":
            preset = find_store_variant_preset(row.store, item["after"], review_presets(db, row))
            if not preset or _variant_signature(live.get("variants") or []) != _variant_signature(preset["variants"]):
                row.status = "uncertain"
                return
            continue
        matched, is_default_title = _field_matches(
            item["field"], item["after"], fields.get(item["field"]), fields, row.snapshot, live,
            write_confirmed=write_confirmed,
        )
        if not matched:
            row.status = "uncertain"
            return
        if is_default_title:
            default_title_ids.add(item["id"])
    written_keys = {item["field"] for item in items}
    others_changed = any(fields.get(k) != v for k, v in row.snapshot["fields"].items() if k not in written_keys)
    others_changed |= gallery_order(row.snapshot) != gallery_order(live)
    other_top_keys = [k for k in ("variants", "customize", "channels", "tags", "category", "collections") if k not in written_keys]
    others_changed |= any(
        live.get(k) != row.snapshot.get(k)
        for k in other_top_keys
    )
    record_snapshot(row, live)
    applied_ids = {item["id"] for item in items}
    cleared_fields = {"variants"} if "variants" in written_keys else set()
    findings = [
        f for f in row.report.get("findings", [])
        if f["id"] not in applied_ids and f.get("field") not in cleared_fields
    ]
    row.status = "stale" if others_changed else classify(findings)
    all_default_title = bool(items) and len(default_title_ids) == len(items)
    row.report = {
        **row.report,
        "findings": [] if others_changed else findings,
        "summary": "Cần kiểm tra lại vì có trường khác thay đổi."
        if others_changed
        else (
            "Tiêu đề sản phẩm đã khớp đề xuất. Ô SEO riêng vẫn trống."
            if all_default_title
            else f"Đã xác minh {len(items)} thay đổi trên Shopify." if len(items) > 1 else "Đã xác minh thay đổi trên Shopify."
        ),
        "seoTitle": fields["seoTitle"],
    }
    for item in items:
        item_payload = {**item, "requestId": intent.get("requestId"), "actor": intent.get("actor")}
        if item["id"] in default_title_ids:
            event(db, row, "default_title", **item_payload)
        else:
            event(db, row, "verified", **item_payload)
    row.intent = {}


def delete_draft(service, store, body, actor):
    gid = body.get("gid")
    if not isinstance(gid, str) or not re.fullmatch("gid://shopify/Product/[0-9]+", gid):
        raise HTTPException(422, "Mã sản phẩm không hợp lệ.")
    request_id = str(uuid.uuid4())
    with service.sessions.begin() as db:
        row = db.get(Draft, (store, gid), with_for_update=True)
        if (
            not row
            or row.revision != body.get("revision")
            or row.intent
            or db.get(SeoCliReservation, (store, gid))
        ):
            raise HTTPException(409, "Sản phẩm đã thay đổi, đang được giao hoặc chờ đối chiếu.")
        live = shop(service.gateway, row)
        expected_updated_at = body.get("updatedAt")
        if (
            live.get("status") != "DRAFT"
            or not live.get("updatedAt")
            or (expected_updated_at is not None and live["updatedAt"] != expected_updated_at)
        ):
            raise HTTPException(409, "Sản phẩm đã thay đổi hoặc không còn là Draft. Hãy làm mới.")
        removal = {"updatedAt": live["updatedAt"], "hash": live["hash"], "requestId": request_id}
        row.intent = {**removal, "action": "delete", "actor": actor}
        row.revision += 1
        row.status = "uncertain"
        event(db, row, "delete_requested", **row.intent)
    # Persist first. Recovery only reads Shopify, even if the connection fails during deletion.
    with service.sessions.begin() as db:
        row = db.get(Draft, (store, gid), with_for_update=True)
        if row.intent.get("requestId") != request_id:
            raise HTTPException(409)
        try:
            gateway_call(service.gateway, {"store": store, "id": gid, "remove": removal})
        except GatewayError as exc:
            if str(exc) == "DRAFT_CHANGED":
                row.status, row.intent = "stale", {}
                event(db, row, "delete_rejected", actor=actor)
                return public_row(row)
        settle_write(db, row, shop(service.gateway, row))
        return public_row(row)


def delete_drafts_batch(service, store, body, actor):
    raw_gids = body.get("gids")
    updated_map = body.get("updatedAtByGid") if isinstance(body.get("updatedAtByGid"), dict) else {}
    if not isinstance(raw_gids, list) or not raw_gids:
        raise HTTPException(422, "Chưa chọn sản phẩm nào để xóa.")
    gids = list(dict.fromkeys(str(g).strip() for g in raw_gids if isinstance(g, str) and g.strip()))
    if not gids or len(gids) > 200:
        raise HTTPException(422, "Mỗi lần xóa hàng loạt tối đa 200 sản phẩm.")

    deleted = []
    skipped = []
    failed = []
    for gid in gids:
        with service.sessions() as db:
            row = db.get(Draft, (store, gid))
            reserved = db.get(SeoCliReservation, (store, gid))
            if not row:
                skipped.append({"gid": gid, "reason": "Không tìm thấy sản phẩm."})
                continue
            if reserved or row.intent or row.status == "excluded":
                skipped.append({"gid": gid, "reason": "Sản phẩm đang bận hoặc không còn là Draft."})
                continue
            revision = row.revision
        try:
            payload = {"gid": gid, "revision": revision}
            if isinstance(updated_map.get(gid), str) and updated_map[gid].strip():
                payload["updatedAt"] = updated_map[gid].strip()
            result = delete_draft(service, store, payload, actor)
            if result["status"] == "excluded":
                deleted.append(gid)
            elif result["status"] == "stale":
                failed.append({"gid": gid, "reason": "Sản phẩm đã thay đổi trên Shopify."})
            else:
                failed.append({"gid": gid, "reason": "Chưa xác nhận được kết quả xóa trên Shopify."})
        except HTTPException as exc:
            failed.append({"gid": gid, "reason": str(exc.detail or "Không xóa được sản phẩm.")})
        except GatewayError as exc:
            failed.append({"gid": gid, "reason": str(exc)})
    return {"deleted": deleted, "skipped": skipped, "failed": failed}


def publish_draft(service, store, body, actor):
    gid = body.get("gid")
    if not isinstance(gid, str) or not re.fullmatch("gid://shopify/Product/[0-9]+", gid):
        raise HTTPException(422, "Mã sản phẩm không hợp lệ.")
    request_id = str(uuid.uuid4())
    with service.sessions.begin() as db:
        row = db.get(Draft, (store, gid), with_for_update=True)
        if (
            not row
            or row.revision != body.get("revision")
            or row.intent
            or db.get(SeoCliReservation, (store, gid))
        ):
            raise HTTPException(409, "Sản phẩm đã thay đổi, đang được giao hoặc chờ đối chiếu.")
        live = shop(service.gateway, row)
        expected_updated_at = body.get("updatedAt")
        if (
            live.get("status") != "DRAFT"
            or not live.get("updatedAt")
            or (expected_updated_at is not None and live["updatedAt"] != expected_updated_at)
        ):
            raise HTTPException(409, "Sản phẩm đã thay đổi hoặc không còn là Draft. Hãy làm mới.")
        publish_req = {"updatedAt": live["updatedAt"], "hash": live["hash"], "requestId": request_id}
        row.intent = {**publish_req, "action": "publish", "actor": actor}
        row.revision += 1
        row.status = "uncertain"
        event(db, row, "publish_requested", **row.intent)

    with service.sessions.begin() as db:
        row = db.get(Draft, (store, gid), with_for_update=True)
        if row.intent.get("requestId") != request_id:
            raise HTTPException(409)
        try:
            resp = gateway_call(service.gateway, {"store": store, "id": gid, "publish": publish_req})
        except GatewayError as exc:
            if str(exc) == "DRAFT_CHANGED":
                row.status, row.intent = "stale", {}
                event(db, row, "publish_rejected", actor=actor)
                return public_row(row)
            settle_write(db, row, shop(service.gateway, row))
            return public_row(row)
        if resp.get("published") or resp.get("publicationStatus") == "partial":
            has_customize = bool(resp.get("hasCustomize"))
            published_channels = resp.get("publishedChannels") or []
            excluded_channels = resp.get("excludedChannels") or []
            failed_channels = resp.get("failedChannels") or []
            pub_status = str(resp.get("publicationStatus") or "completed")
            rule_text = "trừ Shop app" if has_customize else "gồm Shop app"
            summary = f"Đã đăng bán Active ({len(published_channels)} kênh, {rule_text})."
            if failed_channels:
                summary += f" {len(failed_channels)} kênh lỗi."
            row.status = "excluded"
            row.intent = {}
            row.revision += 1
            row.report = {**row.report, "summary": summary}
            event(
                db,
                row,
                "published" if pub_status == "completed" else "publication_partial",
                requestId=request_id,
                actor=actor,
                hasCustomize=has_customize,
                publicationStatus=pub_status,
                publishedChannels=published_channels,
                excludedChannels=excluded_channels,
                failedChannels=failed_channels,
            )
            return {**public_row(row), "publishResult": resp}
        settle_write(db, row, shop(service.gateway, row))
        return public_row(row)


def publish_drafts_batch(service, store, body, actor):
    raw_gids = body.get("gids")
    revisions = body.get("revisions")
    updated_map = body.get("updatedAtByGid") if isinstance(body.get("updatedAtByGid"), dict) else {}
    if not isinstance(raw_gids, list) or not raw_gids:
        raise HTTPException(422, "Chưa chọn sản phẩm nào để đăng bán.")
    gids = list(dict.fromkeys(str(g).strip() for g in raw_gids if isinstance(g, str) and g.strip()))
    if not gids or len(gids) > 200:
        raise HTTPException(422, "Mỗi lần đăng bán hàng loạt tối đa 200 sản phẩm.")

    published = []
    skipped = []
    failed = []
    with_customize = 0
    without_customize = 0
    partial_channels = []
    for gid in gids:
        with service.sessions() as db:
            row = db.get(Draft, (store, gid))
            reserved = db.get(SeoCliReservation, (store, gid))
            if not row:
                skipped.append({"gid": gid, "reason": "Không tìm thấy sản phẩm."})
                continue
            if reserved or row.intent or row.status == "excluded":
                skipped.append({"gid": gid, "reason": "Sản phẩm đang bận hoặc không còn là Draft."})
                continue
            if revisions is not None and (not isinstance(revisions, dict) or revisions.get(gid) != row.revision
                                          or not isinstance(updated_map.get(gid), str) or not updated_map[gid].strip()):
                skipped.append({"gid": gid, "reason": "Bản kiểm duyệt đã thay đổi. Hãy làm mới trước khi đăng."})
                continue
            revision = row.revision
        try:
            payload = {"gid": gid, "revision": revision}
            if isinstance(updated_map.get(gid), str) and updated_map[gid].strip():
                payload["updatedAt"] = updated_map[gid].strip()
            result = publish_draft(service, store, payload, actor)
            if result["status"] == "excluded":
                published.append(gid)
                pub_res = result.get("publishResult") or {}
                if pub_res.get("hasCustomize"):
                    with_customize += 1
                else:
                    without_customize += 1
                if pub_res.get("failedChannels"):
                    partial_channels.append({"gid": gid, "failedChannels": pub_res["failedChannels"]})
            elif result["status"] == "stale":
                failed.append({"gid": gid, "reason": "Sản phẩm đã thay đổi trên Shopify."})
            else:
                failed.append({"gid": gid, "reason": "Chưa xác nhận được kết quả đăng bán trên Shopify."})
        except HTTPException as exc:
            failed.append({"gid": gid, "reason": str(exc.detail or "Không đăng bán được sản phẩm.")})
        except GatewayError as exc:
            failed.append({"gid": gid, "reason": str(exc)})
    return {
        "published": published,
        "skipped": skipped,
        "failed": failed,
        "withCustomize": with_customize,
        "withoutCustomize": without_customize,
        "partialChannels": partial_channels,
    }


def reconcile_legacy_publication(db, gateway, row, actor):
    # A request from the old synchronous flow might have lost its response after activation.
    cards = gateway_call(gateway, {"store": row.store, "ids": [row.gid]}).get("products", [])
    if len(cards) != 1 or cards[0].get("id") != row.gid or cards[0].get("status") != "ACTIVE":
        return
    card = cards[0]
    plan = gateway_call(gateway, {"store": row.store, "salesPlan": True}).get("channels")
    if not plan or not card.get("updatedAt") or type(card.get("hasCustomize")) is not bool:
        return
    verified = gateway_call(gateway, {"store": row.store, "id": row.gid, "channelAction": "check",
                                      "channels": plan, "hasCustomize": card["hasCustomize"],
                                      "updatedAt": card["updatedAt"]})
    if (verified.get("status") != "ACTIVE" or verified.get("publicationStatus") != "completed"
            or not verified.get("publishedChannels") or verified.get("failedChannels")):
        return
    record_snapshot(row, verified)
    event(db, row, "published", requestId=row.intent.get("requestId"), actor=actor,
          publishedChannels=verified["publishedChannels"], excludedChannels=verified.get("excludedChannels", []))
    row.intent = {}


def decide(service, store, body, actor):
    gid, action = body.get("gid"), body.get("action")
    with service.sessions.begin() as db:
        row = db.get(Draft, (store, gid), with_for_update=True)
        if not row or row.revision != body.get("revision") or db.get(SeoCliReservation, (store, gid)):
            raise HTTPException(409, "Sản phẩm đang được giao hoặc đã thay đổi. Hãy tải lại.")
        if action == "reconcile" and row.intent:
            if row.intent.get("action") == "publish":
                reconcile_legacy_publication(db, service.gateway, row, actor)
            elif row.intent.get("action") != "queued_publish":
                settle_write(db, row, shop(service.gateway, row))
            return public_row(row)
        if row.intent or row.status in ("excluded", "stale"):
            raise HTTPException(409, "Cần đối chiếu Shopify trước.")
        findings = row.report.get("findings", [])
        if action == "restore":
            prior = db.get(AuditEvent, body.get("eventId"))
            if not prior or (prior.store, prior.gid, prior.kind) != (store, gid, "verified"):
                raise HTTPException(404)
            key = prior.payload["field"]
            if row.snapshot["fields"].get(key) != prior.payload["after"] or not prior.payload["before"]:
                raise HTTPException(409, "Phiên bản không còn khớp hoặc giá trị cũ trống.")
            proposal = validate_report(
                {
                    "summary": "Restore",
                    "findings": [
                        {
                            "code": "RESTORE",
                            "field": key,
                            "severity": "medium",
                            "evidence": "Phiên bản trước đã lưu",
                            "suggestion": "Khôi phục nội dung trước khi sửa",
                            "after": prior.payload["before"],
                        }
                    ],
                },
                row.snapshot["fields"],
            )
            if any(f["field"] == key for f in findings):
                raise HTTPException(409, "Cần giải quyết đề xuất hiện có trước khi khôi phục.")
            row.report = {**row.report, "findings": findings + proposal}
            row.status = classify(row.report["findings"])
            row.revision += 1
            event(db, row, "restore_proposed", actor=actor, proposal=proposal)
            return public_row(row)
        variant_set_to_write = None
        if action == "batch":
            raw_apply = body.get("apply") or []
            raw_keep = body.get("keep") or []
            raw_variant_preset = str(body.get("variantPreset") or "").strip() or None
            if not isinstance(raw_apply, list) or not isinstance(raw_keep, list):
                raise HTTPException(422, "Danh sách thay đổi không hợp lệ.")
            apply_ids = list(dict.fromkeys(str(x) for x in raw_apply if isinstance(x, str) and x.strip()))
            keep_entries = []
            seen_keep = set()
            for entry in raw_keep:
                if isinstance(entry, str) and entry.strip():
                    fid, note = entry.strip(), ""
                elif isinstance(entry, dict) and isinstance(entry.get("id"), str) and entry["id"].strip():
                    fid, note = entry["id"].strip(), str(entry.get("note") or "").strip()[:2000]
                else:
                    raise HTTPException(422, "Mục giữ nguyên không hợp lệ.")
                if fid in seen_keep:
                    continue
                seen_keep.add(fid)
                keep_entries.append((fid, note))
            if not apply_ids and not keep_entries and not raw_variant_preset:
                raise HTTPException(422, "Chưa chọn mục nào để xử lý.")
            if set(apply_ids) & seen_keep:
                raise HTTPException(422, "Một mục không thể vừa duyệt sửa vừa giữ nguyên.")
            by_id = {x["id"]: x for x in findings}
            apply_findings = []
            for fid in apply_ids:
                item = by_id.get(fid)
                if not item:
                    raise HTTPException(409, "Đề xuất đã hết hiệu lực.")
                apply_findings.append(item)
            if raw_variant_preset:
                if any(item["field"] == "variants" for item in apply_findings):
                    raise HTTPException(409, "Không thể chọn đồng thời 2 bộ biến thể khác nhau.")
                preset = find_store_variant_preset(row.store, raw_variant_preset, review_presets(db, row))
                if not preset:
                    raise HTTPException(422, "Bộ preset biến thể không hợp lệ cho store này.")
                apply_findings.append({
                    "id": f"variant-preset:{preset['id']}",
                    "code": "VARIANT_PRESET_SWITCH",
                    "field": "variants",
                    "severity": "high",
                    "evidence": "Áp dụng bộ preset biến thể chuẩn của store",
                    "suggestion": preset["label"],
                    "before": _describe_variants((row.snapshot or {}).get("variants") or []),
                    "after": preset["id"],
                })
            keep_findings = []
            for fid, note in keep_entries:
                item = by_id.get(fid)
                if not item:
                    raise HTTPException(409, "Đề xuất đã hết hiệu lực.")
                if item["severity"] == "critical" and not note:
                    raise HTTPException(422, "Cần ghi rõ lý do giữ nguyên cho lỗi nghiêm trọng.")
                keep_findings.append((item, note))
            if apply_findings:
                if row.snapshot.get("versioned") or any("after" not in item for item in apply_findings):
                    raise HTTPException(409, "Chỉ cho phép duyệt sửa các mục có đề xuất và không khóa phiên bản SEO.")
                seen_fields = set()
                for item in apply_findings:
                    if item["field"] in seen_fields:
                        raise HTTPException(409, "Không thể duyệt cùng lúc 2 đề xuất trên cùng một trường.")
                    seen_fields.add(item["field"])
                remaining_unkept = [x for x in findings if x["id"] not in seen_keep]
                for item in apply_findings:
                    if item["field"] == "variants":
                        continue
                    if any(x["id"] != item["id"] and x["field"] == item["field"] for x in remaining_unkept):
                        raise HTTPException(409, "Hãy góp ý để AI gộp các lỗi cùng trường trước khi duyệt sửa.")
                if not same_content(row.snapshot, shop(service.gateway, row)):
                    row.status = "stale"
                    event(db, row, "stale", actor=actor)
                    return public_row(row)
            if keep_findings:
                kept_ids = {item["id"] for item, _ in keep_findings}
                rest = [x for x in findings if x["id"] not in kept_ids]
                row.report = {**row.report, "findings": rest}
                for item, note in keep_findings:
                    event(db, row, "kept", actor=actor, finding=item, note=note)
            row.revision += 1
            if not apply_findings:
                row.status = classify(row.report.get("findings", []))
                return public_row(row)
            request_id = str(uuid.uuid4())
            row.intent = {"action": "apply_batch", "requestId": request_id, "actor": actor, "items": apply_findings}
            row.status = "uncertain"
            event(db, row, "approved", requestId=request_id, actor=actor, fields=[f["field"] for f in apply_findings], items=apply_findings)
            changes_to_write = {item["field"]: item["after"] for item in apply_findings if item["field"] != "variants"}
            variant_item = next((item for item in apply_findings if item["field"] == "variants"), None)
            if variant_item:
                variant_set_to_write = build_variant_set_payload(row, variant_item["after"], db)
        else:
            finding = next((x for x in findings if x["id"] == body.get("finding")), None)
            if not finding:
                raise HTTPException(409, "Đề xuất đã hết hiệu lực.")
            row.revision += 1
            if action == "keep":
                note = str(body.get("note") or "").strip()[:2000]
                if finding["severity"] == "critical" and not note:
                    raise HTTPException(422, "Cần ghi rõ lý do giữ nguyên.")
                rest = [x for x in findings if x != finding]
                row.report = {**row.report, "findings": rest}
                row.status = classify(rest)
                event(db, row, "kept", actor=actor, finding=finding, note=note)
                return public_row(row)
            if action != "apply" or "after" not in finding or row.snapshot.get("versioned"):
                raise HTTPException(409, "Chỉ cho phép đề xuất hoặc cần quy trình quản lý phiên bản.")
            key = finding["field"]
            if key != "variants" and any(x != finding and x["field"] == key for x in findings):
                raise HTTPException(409, "Hãy gửi góp ý yêu cầu AI hợp nhất các lỗi cùng trường.")
            if not same_content(row.snapshot, shop(service.gateway, row)):
                row.status = "stale"
                event(db, row, "stale", actor=actor)
                return public_row(row)
            request_id = str(uuid.uuid4())
            row.intent = {**finding, "requestId": request_id, "actor": actor}
            row.status = "uncertain"
            event(db, row, "approved", **row.intent)
            if key == "variants":
                changes_to_write = {}
                variant_set_to_write = build_variant_set_payload(row, finding["after"], db)
            else:
                changes_to_write = {key: finding["after"]}
    # Commit the intent before doing I/O. A timeout must not trigger another write.
    with service.sessions.begin() as db:
        row = db.get(Draft, (store, gid), with_for_update=True)
        if row.intent.get("requestId") != request_id:
            raise HTTPException(409)
        write_confirmed = False
        try:
            write_payload = {
                "requestId": request_id,
                "updatedAt": row.snapshot["updatedAt"],
                "hash": row.snapshot["hash"],
                "changes": changes_to_write,
            }
            if variant_set_to_write is not None:
                write_payload["variantSet"] = variant_set_to_write
            shop(service.gateway, row, write_payload)
            write_confirmed = True
        except GatewayError as exc:
            if str(exc) in ("INVALID_DRAFT_PATCH", "DRAFT_CHANGED", "VERSIONED_PRODUCT_REQUIRES_REVIEW"):
                row.intent = {}
                row.status = "stale"
                event(db, row, "rejected", reason=str(exc))
                return public_row(row)
        settle_write(db, row, shop(service.gateway, row), write_confirmed=write_confirmed)
        return public_row(row)


def apply_proposals_batch(service, store, body, actor):
    raw_gids = body.get("gids")
    if not isinstance(raw_gids, list) or not raw_gids:
        raise HTTPException(422, "Chưa chọn sản phẩm nào để áp dụng đề xuất.")
    gids = list(dict.fromkeys(str(g).strip() for g in raw_gids if isinstance(g, str) and g.strip()))
    if not gids or len(gids) > 200:
        raise HTTPException(422, "Mỗi lần áp dụng hàng loạt tối đa 200 sản phẩm.")

    applied = []
    skipped = []
    failed = []
    updated_rows = []

    for gid in gids:
        with service.sessions() as db:
            row = db.get(Draft, (store, gid))
            reserved = db.get(SeoCliReservation, (store, gid))
            if not row:
                skipped.append({"gid": gid, "reason": "Không tìm thấy sản phẩm."})
                continue
            if reserved or row.intent or row.status not in ("proposed", "attention"):
                skipped.append({"gid": gid, "reason": "Sản phẩm đang bận hoặc không có đề xuất chờ áp dụng."})
                continue
            if (row.snapshot or {}).get("versioned"):
                skipped.append({"gid": gid, "reason": "Sản phẩm có khóa phiên bản SEO."})
                continue
            findings = row.report.get("findings") or []
            counts_by_field = {}
            for item in findings:
                key = item.get("field")
                counts_by_field[key] = counts_by_field.get(key, 0) + 1
            apply_ids = []
            seen_variant = False
            for item in findings:
                if "after" not in item:
                    continue
                key = item.get("field")
                if key == "variants":
                    if seen_variant:
                        continue
                    seen_variant = True
                    apply_ids.append(item["id"])
                elif counts_by_field.get(key, 0) == 1:
                    apply_ids.append(item["id"])
            if not apply_ids:
                skipped.append({"gid": gid, "reason": "Không có đề xuất hợp lệ để áp dụng tự động."})
                continue
            revision = row.revision

        try:
            updated = decide(
                service,
                store,
                {"action": "batch", "gid": gid, "revision": revision, "apply": apply_ids, "keep": []},
                actor,
            )
            updated_rows.append(updated)
            if updated["status"] == "stale":
                failed.append({"gid": gid, "reason": "Dữ liệu trên Shopify đã thay đổi, cần duyệt lại."})
            elif updated["status"] == "uncertain":
                failed.append({"gid": gid, "reason": "Chưa xác nhận được kết quả ghi Shopify."})
            else:
                applied.append(gid)
        except HTTPException as exc:
            failed.append({"gid": gid, "reason": str(exc.detail or "Không áp dụng được đề xuất.")})
        except GatewayError as exc:
            failed.append({"gid": gid, "reason": str(exc)})

    return {"applied": applied, "skipped": skipped, "failed": failed, "rows": updated_rows}


def rules(db, store):
    return [
        {"id": r.id, "scope": r.store, "text": r.payload["text"]}
        for r in db.scalars(
            select(AuditEvent).where(AuditEvent.store.in_([store, "*"]), AuditEvent.kind == "rule")
        )
    ]


def install_audit(router, service, operator):
    from fastapi import Depends

    @router.get("/{store}/drafts")
    def catalog(store: str, since: str = ""):
        with service.sessions() as db:
            # Revisions only increase. Avoid loading all saved HTML on idle polls.
            count, revision = db.execute(
                select(func.count(), func.sum(Draft.revision)).where(Draft.store == store)
            ).one()
            version = f"{count}-{revision or 0}"
            presets = store_variant_presets(store)["presets"]
            if since == version:
                return {"version": version, "rules": rules(db, store), "presets": presets}
            rows = db.execute(draft_sources(store).order_by(Draft.synced.desc(), Draft.gid))
            public = [public_row(*row) for row in rows]
            legacy = {row["gid"]: row for row in public
                      if not row["source"].lower().startswith(("amazon:", "etsy:", "manual:"))}
            if legacy:
                query = select(Draft.gid, Draft.snapshot["variants"]).where(
                    Draft.store == store, Draft.gid.in_(legacy.keys()))
                for gid, variants in db.execute(query):
                    if listing := legacy_etsy_id(variants):
                        legacy[gid]["source"] = f"etsy:{listing}"
            return {"version": version, "rows": public, "rules": rules(db, store), "presets": presets}

    @router.get("/{store}/drafts/shopify")
    def shopify_cards(store: str, after: str = ""):
        with service.sessions() as db:
            ids = list(
                db.scalars(
                    select(Draft.gid).where(Draft.store == store, Draft.gid > after).order_by(Draft.gid).limit(101)
                )
            )
        if not ids:
            return {"products": []}
        response = gateway_call(service.gateway, {"store": store, "ids": ids[:100]})
        return {"products": response["products"], "next": ids[99] if len(ids) > 100 else None}

    @router.post("/{store}/drafts/delete")
    def remove(store: str, body: dict, actor=Depends(operator)):
        return delete_draft(service, store, body, actor)

    @router.post("/{store}/drafts/delete-batch")
    def remove_batch(store: str, body: dict, actor=Depends(operator)):
        return delete_drafts_batch(service, store, body, actor)

    @router.post("/{store}/drafts/publish")
    def publish_one(store: str, body: dict, actor=Depends(operator)):
        return publish_draft(service, store, body, actor)

    @router.post("/{store}/drafts/publish-batch")
    def publish_batch(store: str, body: dict, actor=Depends(operator)):
        return publish_drafts_batch(service, store, body, actor)

    @router.post("/{store}/drafts/import")
    def backfill(store: str):
        with service.sessions.begin() as db:
            return {"added": import_synced(db, store)}

    @router.post("/{store}/drafts/rules")
    def save_rule(store: str, body: dict, actor=Depends(operator)):
        with service.sessions.begin() as db:
            scope = "*" if body.get("global") is True else store
            text = str(body.get("text", "")).strip()[:2000]
            if body.get("id"):
                old = db.get(AuditEvent, body["id"], with_for_update=True)
                if not old or old.store != scope or old.kind != "rule":
                    raise HTTPException(409)
                old.kind = "disabled"
            if text:
                db.add(
                    AuditEvent(
                        id=str(uuid.uuid4()),
                        store=scope,
                        gid="",
                        at=int(time.time()),
                        kind="rule",
                        payload={"text": text, "actor": actor},
                    )
                )
            return {"ok": True}

    @router.get("/{store}/drafts/detail")
    def detail(store: str, gid: str):
        with service.sessions() as db:
            record = db.execute(draft_sources(store).where(Draft.gid == gid)).one_or_none()
            if not record:
                raise HTTPException(404)
            row, *asins = record
            history = db.scalars(
                select(AuditEvent)
                .where(AuditEvent.store == store, AuditEvent.gid == gid)
                .order_by(AuditEvent.at.desc())
                .limit(100)
            )
            return {
                **public_row(row, *asins),
                "snapshot": row.snapshot,
                "history": [{"id": e.id, "kind": e.kind, "at": e.at, "payload": e.payload} for e in history],
            }

    @router.post("/{store}/drafts/decision")
    def decision(store: str, body: dict, actor=Depends(operator)):
        return decide(service, store, body, actor)

    @router.post("/{store}/drafts/apply-batch")
    def apply_batch(store: str, body: dict, actor=Depends(operator)):
        return apply_proposals_batch(service, store, body, actor)

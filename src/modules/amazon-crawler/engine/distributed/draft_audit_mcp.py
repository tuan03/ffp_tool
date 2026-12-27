"""Ticket-scoped review tools. No Shopify mutation or operator action is exposed."""

import base64
import json
import urllib.parse
import urllib.request

from fastapi import HTTPException
from sqlalchemy import select
from .client_credentials import _NoRedirect
from .coordinator_models import CrawlProductItem
from .draft_audit import (
    AuditEvent,
    checks,
    classify,
    critical_structural_findings,
    event,
    feedback_entries,
    merge_feedback,
    neighbors,
    row_for,
    rules,
    review_presets,
    store_variant_presets,
    validate_report,
)
from .seo_cli_models import SeoCliBatch


def tool(name, description, properties):
    return {
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": list(properties),
            "additionalProperties": False,
        },
    }


STRING = {"type": "string"}
TOOLS = [
    tool("review_get_context", "Read current product, checks, comparable products and feedback", {}),
    tool("review_get_image", "Read Shopify gallery by zero-based index", {"index": {"type": "integer"}}),
    tool(
        "review_submit_findings",
        "Submit final report. Every finding must include a valid after replacement (editable field or variant preset ID); omit advisory-only findings.",
        {
            "summary": STRING,
            "findings": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["code", "field", "severity", "evidence", "suggestion"],
                    "properties": {
                        key: STRING for key in ("code", "field", "severity", "evidence", "suggestion", "after")
                    },
                },
            },
        },
    ),
]


def image_block(image):
    url = urllib.parse.urlsplit(image["imageUrl"])
    if url.scheme != "https" or url.hostname != "cdn.shopify.com" or url.port not in (None, 443):
        raise ValueError("Unsupported image host")
    query = dict(urllib.parse.parse_qsl(url.query))
    query["width"] = "1000"
    with urllib.request.build_opener(_NoRedirect()).open(
        url._replace(query=urllib.parse.urlencode(query)).geturl(), timeout=12
    ) as response:
        mime = response.headers.get_content_type()
        content = response.read(4000001)
        if mime not in ("image/jpeg", "image/png", "image/webp") or len(content) > 4000000:
            raise ValueError("Unsupported image format")
    return {"type": "image", "mimeType": mime, "data": base64.b64encode(content).decode()}


def feedback_for(batch, row):
    feedback = batch.state.get("feedback")
    if not feedback:
        return None
    entries = feedback_entries(feedback, row)
    if not entries:
        return None
    if len(entries) == 1 and "items" not in feedback:
        return entries[0]
    return {
        "fields": [entry["field"] for entry in entries],
        "items": entries,
        "text": "\n".join(f"- {entry['field']}: {entry['text']}" for entry in entries),
    }


def context(db, row, batch):
    item = db.get(CrawlProductItem, row.item)
    original = (item.normalized_payload or {}) if item else {}
    product = original.get("product") or original
    source = {
        k: product[k]
        for k in ("title", "asin", "listingId", "description", "customization", "variants", "options")
        if k in product
    }
    hints = checks(row.snapshot)
    expected = {}
    for variant in source.get("variants") or []:
        if not isinstance(variant, dict) or not variant.get("sku"):
            continue
        price = variant.get("price")
        amount = price.get("amount") if isinstance(price, dict) else price
        if amount is not None:
            expected[variant["sku"]] = amount
    for variant in row.snapshot.get("variants") or []:
        sku = variant.get("sku")
        if sku in expected:
            try:
                if abs(float(expected[sku]) - float(variant["price"])) > 0.005:
                    hints.append(f"VERIFY_SYNC_PRICE {sku}: {expected[sku]} vs {variant['price']}")
            except (TypeError, ValueError, KeyError):
                hints.append(f"UNVERIFIED_PRICE {sku}")
    kept_events = db.scalars(
        select(AuditEvent)
        .where(AuditEvent.store == row.store, AuditEvent.gid == row.gid, AuditEvent.kind == "kept")
        .order_by(AuditEvent.at.desc())
        .limit(50)
    ).all()
    kept_findings = [
        {
            "field": (e.payload.get("finding") or {}).get("field"),
            "code": (e.payload.get("finding") or {}).get("code"),
            "evidence": (e.payload.get("finding") or {}).get("evidence"),
            "note": e.payload.get("note") or "",
        }
        for e in kept_events
        if isinstance(e.payload, dict) and isinstance(e.payload.get("finding"), dict)
    ]
    return {
        "store": row.store,
        "gid": row.gid,
        "sourceKey": row.source,
        "current": row.snapshot,
        "normalizedAtSync": source,
        "checks": hints,
        "rules": rules(db, row.store),
        "storeVariantPresets": store_variant_presets(row.store, product, row.snapshot),
        "keptFindings": kept_findings,
        "similar": neighbors(db, row),
        "feedback": feedback_for(batch, row),
        "previous": row.report if batch.state.get("feedback") else None,
    }


def review_rpc(service, batch_id, ticket, message=None):
    with service.sessions.begin() as db:
        batch = db.get(SeoCliBatch, batch_id, with_for_update=True)
        if not service.authorized(batch, ticket) or batch.state["mode"] != "audit":
            raise HTTPException(403)
        state = dict(batch.state)
        if message is None:
            return {"delivered": bool(state.get("submitted")), "mcpActive": bool(state.get("contextRead"))}
        method, params = message.get("method"), message.get("params", {})
        reply = {"jsonrpc": "2.0", "id": message.get("id")}
        if method == "initialize":
            reply["result"] = {
                "protocolVersion": params.get("protocolVersion", "2025-03-26"),
                "serverInfo": {"name": "ffp-draft-review", "version": "1"},
                "capabilities": {"tools": {}},
            }
        elif method == "tools/list":
            reply["result"] = {"tools": TOOLS}
        elif method == "ping":
            reply["result"] = {}
        elif method == "tools/call":
            name, args = params.get("name"), params.get("arguments") or {}
            row = row_for(db, batch)
            result = {"content": [{"type": "text", "text": "Recorded"}]}
            try:
                if state.get("submitted"):
                    raise ValueError("Already recorded. Stop.")
                if name == "review_get_context":
                    result["content"][0]["text"] = json.dumps(context(db, row, batch), ensure_ascii=False)
                    state["contextRead"] = True
                elif name == "review_get_image":
                    index = args["index"]
                    if type(index) is not int or not 0 <= index < len(row.snapshot["images"]):
                        raise ValueError("Invalid index")
                    result["content"] = [image_block(row.snapshot["images"][index])]
                    state["seen"] = sorted(set(state.get("seen", [])) | {index})
                elif name == "review_submit_findings":
                    if not state.get("contextRead"):
                        raise ValueError("Read context first")
                    feedback = feedback_for(batch, row) or {}
                    if not feedback and row.snapshot.get("images") and 0 not in state.get("seen", []):
                        raise ValueError("Inspect the main image first via review_get_image(index=0)")
                    presets = review_presets(db, row)
                    findings = validate_report(
                        args,
                        row.snapshot["fields"],
                        store=row.store, presets=presets,
                        current_variants=row.snapshot.get("variants") or [],
                    )
                    target_fields = feedback.get("fields") or feedback.get("field")
                    findings = merge_feedback(row.report.get("findings", []), findings, target_fields)
                    existing_codes = {x["code"] for x in findings}
                    has_variant_fix = any(x["field"] == "variants" and "after" in x for x in findings)
                    for structural in critical_structural_findings(row.snapshot):
                        if structural["code"] in existing_codes:
                            continue
                        if structural["code"] == "MISSING_VARIANTS" and has_variant_fix:
                            continue
                        findings.append(structural)
                        existing_codes.add(structural["code"])
                    for index, image in enumerate(row.snapshot["images"]):
                        for issue in findings:
                            if issue["field"] == "alt:" + image["mediaGid"]:
                                issue.update(image=image["imageUrl"], position=index + 1)
                    row.report = {
                        "findings": findings,
                        "summary": args["summary"][:3000],
                        "type": row.snapshot.get("type"),
                        **({"variantPresets": presets["presets"]} if presets["family"] in ("bible_cover", "notebook", "niv_engraved_bible") else {}),
                        "seoTitle": row.snapshot["fields"]["seoTitle"],
                        "image": next((i["imageUrl"] for i in row.snapshot["images"]), ""),
                        "collections": [x["title"] for x in row.snapshot.get("collections") or []],
                        "versioned": row.snapshot.get("versioned"),
                        "batch": batch_id,
                    }
                    row.status = classify(findings)
                    row.revision += 1
                    event(
                        db,
                        row,
                        "report",
                        report=row.report,
                        feedback=feedback,
                        agent=batch.agent,
                        runner=state["runner"],
                        model=state["model"],
                        hash=row.snapshot["hash"],
                    )
                    state["submitted"] = True
                else:
                    raise ValueError("Unsupported tool")
                batch.state = state
            except (ValueError, KeyError, TypeError, OSError, AttributeError) as exc:
                result = {
                    "isError": True,
                    "content": [
                        {
                            "type": "text",
                            "text": str(exc)[:180]
                            if isinstance(exc, ValueError)
                            else "Cannot read image or invalid input",
                        }
                    ],
                }
            reply["result"] = result
        else:
            reply["error"] = {"code": -32601, "message": "Unknown method"}
        return reply

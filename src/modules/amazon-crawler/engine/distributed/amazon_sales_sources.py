"""Resolve the exact Amazon child ASINs attached to one Shopify design."""

from collections import Counter, defaultdict

from sqlalchemy import and_, select

from .amazon_sales_models import SalesLink
from .coordinator_models import AmazonAsinRegistry, CrawlProductItem
from .helium_report import ASIN


def _code(value):
    code = str(value or "").strip().upper()
    return code if ASIN.fullmatch(code) else None


def display_asin_fields():
    # Select just the representative and the first child of this design, never the whole family.
    for payload in (CrawlProductItem.normalized_payload, CrawlProductItem.raw_payload):
        yield payload["asin"].as_string()
        yield payload["splitContext"]["sourceAsins"][0].as_string()
        yield payload["sourceVariants"][0]["asin"].as_string()


def display_asin(parent, *values):
    family = _code(parent)
    for value in values:
        code = _code(value)
        if code and code != family:
            return code
    return None


def _identity(source, payloads):
    parent = _code(source.split(":")[1])
    links = []
    incomplete = False
    for product in payloads:
        if not isinstance(product, dict):
            continue
        matrix = product.get("variantMatrix")
        incomplete |= isinstance(matrix, dict) and matrix.get("complete") is False
        family = _code(product.get("parentAsin"))
        if family and parent and family != parent:
            return parent, [], True
        parent = family or parent
        split = product.get("splitContext")
        children = split.get("sourceAsins") if isinstance(split, dict) else None
        variants = product.get("sourceVariants")
        if not children and isinstance(variants, list) and variants:
            children = [v.get("asin") if isinstance(v, dict) else None for v in variants]
        if not children and source.lower().endswith(":none:none") and parent and _code(product.get("asin")) == parent:
            children = [parent]
        if not children:
            continue
        if not isinstance(children, list):
            return parent, [], True
        codes = list(dict.fromkeys(_code(value) for value in children))
        if None in codes or (links and set(links) != set(codes)):
            return parent, [], True
        links = codes
    return parent, links, incomplete


def remember_link(db, store, gid, item):
    inputs = []
    for value in (item.normalized_payload, item.raw_payload):
        if isinstance(value, dict):
            inputs.extend((value, value.get("product")))
    parent, children, incomplete = _identity(item.source_key, inputs)
    if children:
        db.merge(SalesLink(store=store, gid=gid, item=item.id, source=item.source_key[:500],
                           parent=parent, asins=children, incomplete=incomplete))


def _fields(payload):
    return (payload["splitContext"]["sourceAsins"], payload["asin"].as_string(),
            payload["parentAsin"].as_string(), payload["variantMatrix"]["complete"].as_boolean())


def _registry_fallback(db, store, missing):
    # The family ledger includes the parent and other colours. Only a unique
    # Shopify product link for a child can establish ownership of that design.
    if not missing:
        return
    by_pair = defaultdict(list)
    for parent, asin, ids in db.execute(select(
        AmazonAsinRegistry.parent_asin, AmazonAsinRegistry.asin, AmazonAsinRegistry.shopify_product_ids,
    ).where(AmazonAsinRegistry.store_id == store, AmazonAsinRegistry.marketplace == "amazon-us",
            AmazonAsinRegistry.parent_asin.in_({p for p, _ in missing}), AmazonAsinRegistry.status == "synced",
            AmazonAsinRegistry.asin != AmazonAsinRegistry.parent_asin)):
        if not _code(asin) or not isinstance(ids, list):
            continue
        for gid in ids:
            key = (parent, str(gid))
            if key in missing:
                by_pair[key].append(asin if len(ids) == 1 else None)
    for key, children in by_pair.items():
        if None not in children:
            missing[key]["asins"] = sorted(set(children))


def candidates_for(db, draft, store, gids):
    candidates = {}
    raw, normalized = CrawlProductItem.raw_payload, CrawlProductItem.normalized_payload
    payloads = (normalized, normalized["product"], raw, raw["product"])
    for offset in range(0, len(gids), 400):
        legacy = {}
        missing = {}
        query = (select(draft.gid, draft.item, draft.title, draft.source, CrawlProductItem.source_key,
                        CrawlProductItem.job_id, SalesLink, *(field for payload in payloads for field in _fields(payload)))
                 .outerjoin(CrawlProductItem, CrawlProductItem.id == draft.item)
                 .outerjoin(SalesLink, and_(SalesLink.store == draft.store, SalesLink.gid == draft.gid,
                                           SalesLink.item == draft.item, SalesLink.source == draft.source))
                 .where(draft.store == store, draft.source.like("amazon:%"), draft.gid.in_(gids[offset:offset + 400])))
        for gid, item, title, source, original, job, saved, *fields in db.execute(query):
            inputs = []
            if original == source and saved is None:
                for start in range(0, len(fields), 4):
                    children, asin, family, complete = fields[start:start + 4]
                    inputs.append({"splitContext": {"sourceAsins": children}, "asin": asin,
                                   "parentAsin": family, "variantMatrix": {"complete": complete}})
            if saved is not None:
                parent, links, incomplete = saved.parent, saved.asins, saved.incomplete
            else:
                parent, links, incomplete = _identity(source, inputs)
            row = dict(gid=gid, item=item, title=title, source=source, asins=links, job_id=job,
                       parent_asin=parent, incomplete=incomplete)
            candidates[gid] = row
            if not links and not incomplete and original in (None, source):
                if original:
                    legacy[item] = row
                if parent:
                    missing[(parent, gid)] = row
        if legacy:
            # Avoid transferring variant images and form data for current drafts.
            for item, *variants in db.execute(select(
                CrawlProductItem.id, *(p["sourceVariants"] for p in payloads)
            ).where(CrawlProductItem.id.in_(legacy))):
                row = legacy[item]
                _, children, invalid = _identity(row["source"], [{"sourceVariants": v} for v in variants])
                if children or invalid:
                    row.update(asins=children, incomplete=invalid)
                    missing.pop((row["parent_asin"], row["gid"]), None)
        _registry_fallback(db, store, missing)
    return candidates


def mark_sources(current):
    counts = Counter(asin for row in current for asin in row["asins"])
    for row in current:
        aliases = row["asins"]
        incomplete = row.pop("incomplete")
        row["reason"] = "unlinked" if not aliases else "incomplete" if incomplete else (
            "ambiguous" if any(counts[asin] > 1 for asin in aliases) else "missing"
        )

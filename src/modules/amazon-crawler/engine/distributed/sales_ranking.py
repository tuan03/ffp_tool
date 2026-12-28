"""Compare only complete, non-overlapping child ASIN sales."""

from collections import defaultdict
from decimal import Decimal

def _sum(values):
    return float(sum(Decimal(str(value)) for value in values)) if values and None not in values else None


def present(row, metrics):
    entries = [{"asin": asin, **metrics.get(asin, {})} for asin in row.asins]
    available = [entry for entry in entries if entry.get("units") is not None]
    reason = row.reason
    if reason not in {"ambiguous", "unlinked", "incomplete"}:
        if len(available) == len(entries):
            reason = "complete"
        elif available:
            reason = "partial"
        elif any(entry.get("parentUnits") is not None for entry in entries):
            reason = "parent"
        elif any(entry.get("summaryUnits") is not None or entry.get("summaryRevenue") is not None for entry in entries):
            reason = "summary"
        elif any(entry.get("customers") is not None for entry in entries):
            reason = "customers"
        else:
            reason = "missing"
    complete = reason == "complete"
    return dict(gid=row.gid, title=row.title, source=row.source, rank=row.rank, reason=reason, entries=entries,
                jobId=row.job_id, parentAsin=row.parent_asin, itemId=row.item,
                units=_sum([e["units"] for e in available]) if complete else None,
                revenue=_sum([e.get("revenue") for e in available]) if complete else None,
                trend=available[0].get("trend") if complete and len(available) == 1 else None)


def rank_rows(rows, metrics):
    groups = defaultdict(list)
    for row in rows:
        result = present(row, metrics)
        row.reason = result["reason"]
        row.rank = None
        if result["units"] is not None:
            groups[result["units"]].append((row, result["revenue"]))
    rank = 0
    for units in sorted(groups, reverse=True):
        tied = groups[units]
        use_revenue = all(revenue is not None for _, revenue in tied)
        tied.sort(key=lambda pair: (-pair[1] if use_revenue else 0, pair[0].gid))
        for row, _ in tied:
            rank += 1
            row.rank = rank
    return rank

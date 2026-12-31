"""Read only the assigned Etsy listing's visible HeyEtsy statistics."""
from datetime import date, datetime
import os
from pathlib import Path
import re

from .chrome_sales import run_sales
from .client_setup import save_setup_payload, server_setup_config_path

EXTENSION_ID = "pdfilhlaihhdainkmnhfjplcnlpoojhn"
ERRORS = {"AGENT_BUSY", "CHROME_ACCESS", "CHROME_PROFILE", "WINDOW_NOT_ACTIVE", "AUTH_REQUIRED",
          "HEYETSY_LIMIT", "USER_CHECK", "NO_DATA", "HEYETSY_MISSING", "TIMEOUT"}


def installed_profiles(profiles):
    root = Path(os.environ.get("LOCALAPPDATA", "")) / "Google/Chrome/User Data"
    return [p for p in profiles if (root / p["id"] / "Extensions" / EXTENSION_ID).is_dir()]


def save_etsy_profile(server, profile):
    save_setup_payload(server_setup_config_path(server).with_suffix(".heyetsy.json"), {"profile": profile})


def listing_metrics(raw, today=None):
    metrics = {}
    for key, label in (("sold", "orders24h"), ("total", "totalOrders"), ("views", "totalViews"),
                       ("views24h", "views24h"), ("favorites", "favorites")):
        value = str(raw.get(key, "")).strip()
        if re.fullmatch(r"[0-9]{1,13}|[0-9]{1,3}(?:,[0-9]{3}){1,3}", value):
            metrics[label] = int(value.replace(",", ""))
    total = metrics.get("totalOrders")
    if total is not None and total < metrics.get("orders24h", 0):
        return metrics
    rate = re.fullmatch(r"~?\s*(\d{1,3}(?:\.\d+)?)%", str(raw.get("conversion", "")).strip())
    if rate and float(rate[1]) <= 100:
        metrics["conversionRate"] = float(rate[1])
    revenue = re.fullmatch(r"(\d{1,10}|\d{1,3}(?:,\d{3}){1,3})(\.\d+)?([KM]?)\s*USD",
                           str(raw.get("revenue", "")).strip())
    if revenue:
        amount = float(revenue[1].replace(",", "") + (revenue[2] or "")) * {"": 1, "K": 1000, "M": 1000000}[revenue[3]]
        if amount <= 1e13:
            metrics["revenueUsd"] = round(amount, 2)
    try:
        created = datetime.strptime(str(raw.get("created") or "").split(" ", 1)[0], "%d/%m/%Y").date()
    except ValueError:
        created = None
    age = ((today or date.today()) - created).days if created else -1
    if created and age >= 0:
        metrics["createdOn"] = created.isoformat()
    daily = str(raw.get("daily", "")).strip()
    if re.fullmatch(r"[0-9]{1,12}(?:\.[0-9]+)?", daily):
        metrics["daily"] = float(daily)
    elif total is not None and age > 0:
        metrics["daily"] = round(total / age, 6)
    return metrics


async def read_listing(name, listing, on_captcha):
    result = await run_sales("heyetsy", name, listing, on_captcha=on_captcha)
    if result.code != "READY":
        raise ValueError(result.code if result.code in ERRORS else "CHROME_ACCESS")
    if not isinstance(result.stats, dict) or result.stats.get("id") != listing:
        raise ValueError("NO_DATA")
    metrics = listing_metrics(result.stats)
    return ({listing: metrics} if metrics else {}), "" if "orders24h" in metrics else "NO_DATA"

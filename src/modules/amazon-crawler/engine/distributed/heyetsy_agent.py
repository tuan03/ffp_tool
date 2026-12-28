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
    for key, label in (("sold", "orders24h"), ("total", "totalOrders")):
        value = str(raw.get(key, "")).strip()
        if re.fullmatch(r"[0-9]{1,13}|[0-9]{1,3}(?:,[0-9]{3}){1,3}", value):
            metrics[label] = int(value.replace(",", ""))
    total = metrics.get("totalOrders")
    if total is not None and total < metrics.get("orders24h", 0):
        return metrics
    daily = str(raw.get("daily", "")).strip()
    if re.fullmatch(r"[0-9]{1,12}(?:\.[0-9]+)?", daily):
        metrics["daily"] = float(daily)
    elif total is not None:
        # The extension uses DD/MM/YYYY even on the US storefront.
        created = str(raw.get("created") or "").split(" ", 1)[0]
        try:
            age = ((today or date.today()) - datetime.strptime(created, "%d/%m/%Y").date()).days
        except ValueError:
            return metrics
        if age > 0:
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

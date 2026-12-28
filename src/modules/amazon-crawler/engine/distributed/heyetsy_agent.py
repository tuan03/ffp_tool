"""Read only the assigned Etsy listing's visible HeyEtsy statistics."""
import asyncio
from datetime import date, datetime
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from .client_setup import save_setup_payload, server_setup_config_path
from .xray_shell import driver_commands, run_driver

EXTENSION_ID = "pdfilhlaihhdainkmnhfjplcnlpoojhn"
DRIVER = (Path(sys._MEIPASS) if getattr(sys, "frozen", False) else Path(__file__).resolve().parents[5]) / "scripts/read-heyetsy.ps1"
ERRORS = {"AGENT_BUSY", "CHROME_ACCESS", "CHROME_PROFILE", "WINDOW_NOT_ACTIVE", "AUTH_REQUIRED",
          "HEYETSY_LIMIT", "USER_CHECK", "NO_DATA", "HEYETSY_MISSING", "TIMEOUT"}


def installed_profiles(profiles):
    root = Path(os.environ.get("LOCALAPPDATA", "")) / "Google/Chrome/User Data"
    return [p for p in profiles if (root / p["id"] / "Extensions" / EXTENSION_ID).is_dir()]


def save_etsy_profile(server, profile):
    save_setup_payload(server_setup_config_path(server).with_suffix(".heyetsy.json"), {"profile": profile})


def check_etsy(name):
    try:
        result = run_driver(DRIVER, ["-ProfileName", name, "-CheckOnly"], timeout=15)
        code = result.stdout.decode("ascii", errors="ignore").strip()
        return code if code in ERRORS | {"READY", "OPEN_LISTING"} else "CHROME_ACCESS"
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return "CHROME_ACCESS"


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


async def read_listing(name, listing, on_captcha, read_status):
    for command in driver_commands(DRIVER, ["-ProfileName", name, "-ListingId", listing]):
        try:
            process = await asyncio.create_subprocess_exec(
                *command, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW)
        except (FileNotFoundError, PermissionError):
            continue
        try:
            line = await read_status(process.stdout, on_captcha)
            if await asyncio.wait_for(process.wait(), 5) or line in ERRORS:
                raise ValueError(line if line in ERRORS else "CHROME_ACCESS")
            raw = json.loads(line)
            if not isinstance(raw, dict) or raw.get("id") != listing:
                raise ValueError("NO_DATA")
            metrics = listing_metrics(raw)
            return ({listing: metrics} if metrics else {}), "" if "orders24h" in metrics else "NO_DATA"
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
    raise ValueError("POWERSHELL_UNAVAILABLE")

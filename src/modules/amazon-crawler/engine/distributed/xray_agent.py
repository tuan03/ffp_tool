"""Opt-in, server-scoped Windows Xray runner. Only report metrics for assigned children."""
import asyncio
import json
import os
from pathlib import Path
import re
from uuid import uuid4

from .client_setup import read_setup_payload, save_setup_payload, server_setup_config_path
from .heyetsy_agent import installed_profiles, read_listing
from .sales_export_audit import audit_export
from .chrome_sales import run_sales
from .xray_downloads import DOWNLOAD_PAUSES, chrome_downloads, read_report, report_snapshot, usable_folder

RETRY_DELAYS = (3, 8)
TRANSIENT = {"CHROME_ACCESS", "WINDOW_NOT_ACTIVE", "XRAY_NOT_READY", "XRAY_ENTRY_MISSING", "TIMEOUT"}
PAUSES = {"HEYETSY_MISSING", "HEYETSY_LIMIT", "CHROME_ACCESS", "CHROME_CLOSED", "AGENT_BUSY", "CHROME_PROFILE", "AUTH_REQUIRED", "USER_CHECK",
          "XRAY_LIMIT", "DOWNLOAD_PERMISSION", "WINDOW_NOT_ACTIVE", "PIN_HELIUM", "XRAY_NOT_READY",
          "CHECK_SAVE_DIALOG", "NO_NEW_EXPORT", "XRAY_ENTRY_MISSING",
          "AGENT_PAUSED", "WORKER_ERROR"} | DOWNLOAD_PAUSES


def chrome_profiles():
    if os.name != "nt":
        return []
    state = Path(os.environ["LOCALAPPDATA"]) / "Google/Chrome/User Data/Local State"
    try:
        cache = json.loads(state.read_text(encoding="utf-8"))["profile"]["info_cache"]
        return [{"id": key, "name": value["name"]} for key, value in cache.items()
                if re.fullmatch(r"Default|Profile [0-9]{1,6}", key)
                and isinstance(value.get("name"), str) and 0 < len(value["name"]) <= 60
                and not value["name"].startswith("-") and value["name"].isprintable()]
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return []


def _settings(server):
    return server_setup_config_path(server).with_suffix(".xray.json")


def folder_overrides(server):
    if not server:
        return {}
    try:
        folders = read_setup_payload(_settings(server)).get("downloadFolders")
    except (ValueError, OSError):
        return {}
    if not isinstance(folders, dict):
        return {}
    return {key: value for key, value in folders.items()
            if isinstance(value, str) and "\0" not in value and Path(value).is_absolute()}


def save_profile(server, profile, folder=""):
    folders = folder_overrides(server)
    if profile and folder:
        folders[profile] = folder
    else:
        folders.pop(profile, None)
    save_setup_payload(_settings(server), {"profile": profile, "downloadFolders": folders})


def export_folder(server, profile_id):
    manual = folder_overrides(server).get(profile_id)
    return Path(manual) if manual else chrome_downloads(profile_id)


def selected_profile(server):
    if os.name != "nt" or not server:
        return None
    try:
        selected = read_setup_payload(_settings(server)).get("profile")
    except (ValueError, OSError):
        return None
    if not selected:
        return None
    profiles = chrome_profiles()
    chosen = next((p for p in profiles if p["id"] == selected), None)
    if chosen and sum(p["name"].casefold() == chosen["name"].casefold() for p in profiles) == 1:
        return chosen
    return None


def etsy_profile(server):
    if os.name != "nt" or not server:
        return None
    try:
        selected = read_setup_payload(server_setup_config_path(server).with_suffix(".heyetsy.json")).get("profile")
    except (ValueError, OSError):
        return None
    if not selected:
        return None
    profiles = chrome_profiles()
    chosen = next((p for p in installed_profiles(profiles) if p["id"] == selected), None)
    if chosen and sum(p["name"].casefold() == chosen["name"].casefold() for p in profiles) == 1:
        return chosen
    return None


def _collect_report(folder, secondary, before, reported, asin):
    # Resolve the driver's result against the local allowlist, never a path supplied by a peer.
    current = report_snapshot((folder, secondary) if secondary else (folder,))
    for path, stamp in current.items():
        if (path.name if path.parent == folder else str(path)) != reported:
            continue
        if path.suffix.lower() != ".csv" or before.get(path) == stamp:
            break
        raw = read_report(path, asin)
        if path.parent != folder:
            # Keep the original browser download. Do not overwrite another report.
            copy = folder / f"Helium_10_Xray_{asin}_{uuid4().hex}.csv"
            with copy.open("xb") as stream:
                stream.write(raw)
        return raw
    raise ValueError("CHECK_SAVE_DIALOG")


async def run_export(name, asin, multiple, on_captcha, *, folder, secondary=None):
    if not usable_folder(folder):
        raise ValueError("CHECK_SAVE_DIALOG")
    token = uuid4().hex
    owned = folder / f"Helium_10_Xray_{asin}_{token}.csv"
    before = await asyncio.to_thread(report_snapshot, (folder, secondary) if secondary else (folder,))
    if owned in before:
        raise ValueError("CHECK_SAVE_DIALOG")
    result = await run_sales("xray", name, asin, multiple=multiple, destination=owned,
                             secondary=secondary, on_captcha=on_captcha, timeout=165)
    if result.code != "EXPORTED":
        # After invoking CSV, the browser may still write a file even if UIA lost the window.
        if "CSV_REQUESTED" in result.steps and result.code not in DOWNLOAD_PAUSES | {"NO_NEW_EXPORT", "DOWNLOAD_PERMISSION"}:
            raise ValueError("CHECK_SAVE_DIALOG")
        code = {"TARGET_NOT_ACTIVE": "TIMEOUT", "MULTIPLE_WINDOWS": "CHROME_PROFILE",
                "ACCESS_DENIED": "WORKER_ERROR", "UIA_MISSING": "WORKER_ERROR"}.get(result.code, result.code)
        if code == "CHROME_ACCESS" and "PRODUCT" in result.steps:
            code = "TIMEOUT"
        raise ValueError(code if code in PAUSES | {"NO_DATA", "OTHER_ASIN", "TIMEOUT"} else "CHROME_ACCESS")
    try:
        return await asyncio.to_thread(_collect_report, folder, secondary, before, result.report, asin)
    except (OSError, ValueError) as error:
        raise ValueError("CHECK_SAVE_DIALOG") from error
    finally:
        # Browser-named downloads may belong to the user. Only remove our random filename.
        if result.report == owned.name and owned.is_file() and not owned.is_symlink():
            owned.unlink(missing_ok=True)


def _group_result(raw, group):
    try:
        report = audit_export(raw, "csv", group[:1], expand=True)
    except ValueError:
        return {}, "NO_COLUMNS", []
    metrics = {row["asin"]: {k: row[k] for k in ("units", "parentUnits", "revenue") if k in row}
               for row in report["rows"] if row["asin"] in group and row["status"] == "EXPLICIT"}
    seen = {row["asin"] for row in report["rows"]}
    missing = [asin for asin in group[1:] if asin not in seen]
    return metrics, "" if len(metrics) == len(group) else "NO_CHILD_SALES", missing


def group_metrics(raw, group):
    metrics, reason, _ = _group_result(raw, group)
    return metrics, reason


class XrayWorker:
    def __init__(self, server, queue, paused=lambda: False, on_status=lambda: None):
        self.server, self.queue, self.paused = server, queue, paused
        self.on_status = on_status
        self.waiting_captcha = False
        self.download_issue = ""
        self.task = self.waiting = self.lease = None
        self.index = 0

    @property
    def busy(self):
        return bool(self.task and not self.task.done())

    def matches(self, payload):
        return self.lease == (payload.get("id"), payload.get("ticket"))

    async def start(self, work):
        header = {k: work.get(k) for k in ("id", "ticket", "index")}
        groups = work.get("groups")
        etsy = work.get("provider") == "heyetsy"
        profile = await asyncio.to_thread(etsy_profile if etsy else selected_profile, self.server)
        if self.busy or self.paused():
            reason = "AGENT_BUSY" if self.busy else "AGENT_PAUSED"
        elif not profile or profile["id"] != work.get("profile"):
            reason = "CHROME_PROFILE"
        elif (not isinstance(groups, list) or not groups or not isinstance(header["index"], int)
              or not all(isinstance(g, list) and g for g in groups) or sum(map(len, groups)) > 20000
              or work.get("provider", "xray") not in ("heyetsy", "xray")
              or (etsy and any(len(g) != 1 for g in groups))
              or not all(isinstance(a, str) and re.fullmatch("[0-9]{6,20}" if etsy else "[A-Z0-9]{10}", a) for g in groups for a in g)):
            reason = "WORKER_ERROR"
        else:
            self.lease = header["id"], header["ticket"]
            self.index = header["index"]
            self.task = asyncio.create_task(self.run(list(groups), profile, etsy, work.get("splitMissing") is True,
                                                     work.get("sidebarMetrics") is True))
            return
        await self.queue.put({"type": "sales_result", **header, "reason": reason})

    def ack(self, message):
        if (self.matches(message) and self.index == message.get("index") and self.waiting
                and not self.waiting.done()):
            self.waiting.set_result(message.get("accepted") is True)

    async def stop(self, message):
        if self.matches(message):
            await self.shutdown()

    async def shutdown(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        self.task = self.waiting = self.lease = None

    def _captcha(self, waiting):
        if self.waiting_captcha != waiting:
            self.waiting_captcha = waiting
            self.on_status()
            run_id, ticket = self.lease
            self.queue.put_nowait({"type": "sales_captcha", "id": run_id, "ticket": ticket,
                                   "index": self.index, "waiting": waiting})

    async def _export_group(self, profile, group, folder, secondary):
        for attempt, delay in enumerate((0, *RETRY_DELAYS)):
            if delay:
                await asyncio.sleep(delay)
            if attempt:
                if self.paused():
                    raise ValueError("AGENT_PAUSED")
                if await asyncio.to_thread(selected_profile, self.server) != profile:
                    raise ValueError("CHROME_PROFILE")
            try:
                return await run_export(profile["name"], group[0], len(group) > 1, self._captcha,
                                        folder=folder, secondary=secondary)
            except ValueError as error:
                if str(error) not in TRANSIENT:
                    raise
                if self.waiting_captcha:
                    raise ValueError("USER_CHECK") from error
                if attempt == len(RETRY_DELAYS):
                    if str(error) == "XRAY_NOT_READY":
                        raise ValueError("TIMEOUT") from error
                    raise

    async def run(self, groups, profile, etsy=False, split_missing=False, sidebar_metrics=False):
        run_id, ticket = self.lease
        for group in groups:
            frame = {"type": "sales_result", "id": run_id, "ticket": ticket, "index": self.index}
            missing = []
            try:
                if self.paused():
                    raise ValueError("AGENT_PAUSED")
                if await asyncio.to_thread(etsy_profile if etsy else selected_profile, self.server) != profile:
                    raise ValueError("CHROME_PROFILE")
                if etsy:
                    metrics, reason = await read_listing(profile["name"], group[0], self._captcha)
                    if not sidebar_metrics and group[0] in metrics:
                        metrics[group[0]] = {key: value for key, value in metrics[group[0]].items()
                                             if key in ("orders24h", "daily", "totalOrders")}
                else:
                    folder = await asyncio.to_thread(export_folder, self.server, profile["id"])
                    secondary = await asyncio.to_thread(chrome_downloads, profile["id"])
                    if secondary == folder or not secondary.is_dir():
                        secondary = None
                    if self.download_issue:
                        self.download_issue = ""
                        self.on_status()
                    try:
                        raw = await self._export_group(profile, group, folder, secondary)
                    except ValueError as error:
                        if str(error) in DOWNLOAD_PAUSES | {"CHECK_SAVE_DIALOG", "NO_NEW_EXPORT"}:
                            self.download_issue = str(folder) + (f" và {secondary}" if secondary else "")
                            self.on_status()
                        raise
                    metrics, reason, missing = await asyncio.to_thread(_group_result, raw, group)
            except ValueError as error:
                reason = str(error) if str(error) in PAUSES | {"OTHER_ASIN", "NO_DATA", "TIMEOUT"} else "WORKER_ERROR"
                metrics = {}
            except Exception:
                reason, metrics = "WORKER_ERROR", {}
            finally:
                self._captcha(False)
            if reason in PAUSES:
                await self.queue.put({**frame, "reason": reason})
                return
            self.waiting = asyncio.get_running_loop().create_future()
            if split_missing and missing:
                frame["missingAsins"] = missing
            await self.queue.put({**frame, "metrics": metrics, "reason": reason})
            try:
                if not await asyncio.wait_for(self.waiting, 30):
                    await self.queue.put({**frame, "reason": "WORKER_ERROR"})
                    return
            except asyncio.TimeoutError:
                await self.queue.put({**frame, "reason": "ACK_TIMEOUT"})
                return
            if split_missing and missing:
                groups.extend([asin] for asin in missing)
            self.index += 1

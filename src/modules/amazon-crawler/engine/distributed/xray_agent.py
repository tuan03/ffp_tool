"""Opt-in, server-scoped Windows Xray runner. Only report metrics for assigned children."""
import asyncio
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from uuid import uuid4

from .client_setup import read_setup_payload, save_setup_payload, server_setup_config_path
from .heyetsy_agent import installed_profiles, read_listing
from .sales_export_audit import audit_export
from .xray_shell import driver_commands, run_driver

PAUSES = {"HEYETSY_MISSING", "HEYETSY_LIMIT","CHROME_ACCESS", "AGENT_BUSY", "CHROME_PROFILE", "AUTH_REQUIRED", "USER_CHECK",
          "XRAY_LIMIT", "DOWNLOAD_PERMISSION", "WINDOW_NOT_ACTIVE", "PIN_HELIUM", "XRAY_NOT_READY",
          "CHECK_SAVE_DIALOG", "NO_NEW_EXPORT", "XRAY_ENTRY_MISSING", "POWERSHELL_7_REQUIRED",
          "AGENT_PAUSED", "WORKER_ERROR"}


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


def save_profile(server, profile):
    save_setup_payload(_settings(server), {"profile": profile})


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


def _driver() -> Path:
    root = Path(sys._MEIPASS) if getattr(sys, "frozen", False) else Path(__file__).resolve().parents[5]
    return root / "scripts/export-xray.ps1"


def _arguments(name: str, folder: Path) -> list[str]:
    return ["-ProfileName", name, "-Downloads", str(folder), "-AgentMode"]


def check_profile(name: str) -> str:
    try:
        run = run_driver(_driver(), [*_arguments(name, Path.home() / "Downloads"), "-CheckOnly"], timeout=15)
        code = run.stdout.decode("ascii", errors="ignore").strip()
        if run.returncode == 0:
            return "INACTIVE_TAB" if code == "INACTIVE_TAB" else "PINNED"
        if b"PSSecurityException" in (run.stderr or b""):
            return "XRAY_SCRIPT_BLOCKED"
        return code if code in {"AGENT_BUSY", "CHROME_PROFILE", "PIN_HELIUM"} else "CHROME_ACCESS"
    except subprocess.TimeoutExpired:
        return "TIMEOUT"
    except (OSError, ValueError) as exc:
        return str(exc) if str(exc) in {"POWERSHELL_UNAVAILABLE", "XRAY_SCRIPT_MISSING"} else "CHROME_ACCESS"


async def read_export_status(stream, on_captcha):
    clock = asyncio.get_running_loop().time
    deadline = clock() + 125
    waiting_since = None
    code = ""
    while True:
        limit = deadline if waiting_since is None else waiting_since + 190
        try:
            line = await asyncio.wait_for(stream.readline(), limit - clock())
        except asyncio.TimeoutError as exc:
            raise ValueError("CHROME_ACCESS" if waiting_since is None else "USER_CHECK") from exc
        if not line:
            return code
        marker = line.decode("ascii", errors="ignore").strip()
        if marker == "WAITING_CAPTCHA":
            if waiting_since is None:
                waiting_since = clock()
                on_captcha(True)
        elif marker == "CAPTCHA_CLEARED":
            if waiting_since is not None:
                deadline += clock() - waiting_since
                waiting_since = None
                on_captcha(False)
        else:
            code = marker


async def run_export(name, asin, multiple, on_captcha):
    folder = Path.home() / "Downloads"
    if not folder.is_dir():
        raise ValueError("CHECK_SAVE_DIALOG")
    token = uuid4().hex
    owned = folder / f"Helium_10_Xray_{asin}_{token}.csv"
    arguments = [*_arguments(name, folder), "-Asin", asin, "-ExportToken", token]
    if multiple:
        arguments.append("-RequireVariations")
    before = set(folder.glob("Helium_10_Xray_*.csv"))
    if owned in before:
        raise ValueError("CHECK_SAVE_DIALOG")
    for command in driver_commands(_driver(), arguments):
        try:
            process = await asyncio.create_subprocess_exec(*command, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
            break
        except (FileNotFoundError, PermissionError):
            continue
    else:
        raise ValueError("POWERSHELL_UNAVAILABLE")
    try:
        code = await read_export_status(process.stdout, on_captcha)
        await asyncio.wait_for(process.wait(), 5)
        if process.returncode:
            raise ValueError(code if code in PAUSES or code in {"OTHER_ASIN", "NO_DATA"} else "CHROME_ACCESS")
        candidates = set(folder.glob("Helium_10_Xray_*.csv")) - before
        if len(candidates) != 1:
            raise ValueError("CHECK_SAVE_DIALOG")
        report = candidates.pop()
        if report.is_symlink() or not report.is_file() or not 0 < report.stat().st_size <= 12 * 1024 * 1024:
            raise ValueError("CHECK_SAVE_DIALOG")
        return await asyncio.to_thread(report.read_bytes)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
        # Browser-named downloads may belong to the user. Only remove our random filename.
        if owned.is_file() and not owned.is_symlink():
            owned.unlink(missing_ok=True)


def group_metrics(raw, group):
    try:
        report = audit_export(raw, "csv", group[:1], expand=True)
    except ValueError:
        return {}, "NO_COLUMNS"
    metrics = {row["asin"]: {k: row[k] for k in ("units", "parentUnits", "revenue") if k in row}
               for row in report["rows"] if row["asin"] in group and row["status"] == "EXPLICIT"}
    return metrics, "" if len(metrics) == len(group) else "NO_CHILD_SALES"


class XrayWorker:
    def __init__(self, server, queue, paused=lambda: False, on_status=lambda: None):
        self.server, self.queue, self.paused = server, queue, paused
        self.on_status = on_status
        self.waiting_captcha = False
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
            self.task = asyncio.create_task(self.run(groups, profile, etsy))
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

    async def run(self, groups, profile, etsy=False):
        run_id, ticket = self.lease
        for group in groups:
            frame = {"type": "sales_result", "id": run_id, "ticket": ticket, "index": self.index}
            try:
                if self.paused():
                    raise ValueError("AGENT_PAUSED")
                if await asyncio.to_thread(etsy_profile if etsy else selected_profile, self.server) != profile:
                    raise ValueError("CHROME_PROFILE")
                if etsy:
                    metrics, reason = await read_listing(profile["name"], group[0], self._captcha, read_export_status)
                else:
                    raw = await run_export(profile["name"], group[0], len(group) > 1, self._captcha)
                    metrics, reason = await asyncio.to_thread(group_metrics, raw, group)
            except ValueError as error:
                reason = str(error) if str(error) in PAUSES | {"OTHER_ASIN", "NO_DATA", "TIMEOUT"} else "WORKER_ERROR"
                # Older coordinators only accept this wire code for a missing driver or shell.
                if str(error) in {"POWERSHELL_UNAVAILABLE", "XRAY_SCRIPT_MISSING"}:
                    reason = "POWERSHELL_7_REQUIRED"
                metrics = {}
            except Exception:
                reason, metrics = "WORKER_ERROR", {}
            finally:
                self._captcha(False)
            if reason in PAUSES:
                await self.queue.put({**frame, "reason": reason})
                return
            self.waiting = asyncio.get_running_loop().create_future()
            await self.queue.put({**frame, "metrics": metrics, "reason": reason})
            try:
                if not await asyncio.wait_for(self.waiting, 30):
                    await self.queue.put({**frame, "reason": "WORKER_ERROR"})
                    return
            except asyncio.TimeoutError:
                await self.queue.put({**frame, "reason": "ACK_TIMEOUT"})
                return
            self.index += 1

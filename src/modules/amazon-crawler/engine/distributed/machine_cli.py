"""Local Windows CLI preferences and non-billable readiness checks."""
import asyncio
import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

from . import AGENT_VERSION
from .client_credentials import credential_request
from .client_setup import read_setup_payload, save_setup_payload, setup_config_path

RUNNERS = ("codex", "agy")
_verified_acp = {}
USER_AGENT = "FFP-Amazon-Crawler-Agent/" + AGENT_VERSION
REASONS = {
    "CLI_DISCOVERY_DISABLED": "Máy chưa được bật quyền cào Amazon.",
    "CLI_NOT_CONFIGURED": "Chưa cấu hình CLI trên máy.",
    "CLI_PATH_INVALID": "Không tìm thấy tệp chạy CLI đã chọn.",
    "CLI_VERSION_UNSUPPORTED": "Phiên bản CLI chưa hỗ trợ các lệnh FFP cần dùng.",
    "CLI_MODEL_UNAVAILABLE": "Model hoặc mức suy luận chưa có trong CLI trên máy.",
    "CLI_AUTH": "Cần đăng nhập CLI bằng tài khoản Windows đang chạy agent.",
    "CLI_HELPER_UNAVAILABLE": "Thiếu chương trình hỗ trợ MCP trên máy.",
    "CLI_EDGE_BLOCKED": "Cloudflare chặn yêu cầu của agent. Kiểm tra đường kết nối tới FFP.",
    "CLI_MCP_DENIED": "Server từ chối quyền truy cập MCP hoặc tiến độ của lượt SEO.",
    "CLI_MCP_START_TIMEOUT": "Codex chưa mở được phiên MCP trong thời gian chờ.",
    "CLI_MCP_START_FAILED": "Codex báo lỗi khi mở phiên MCP. Xem nhật ký Agent.",
    "CLI_MCP_TOOLS_FAILED": "Codex chưa tải được danh sách công cụ SEO qua MCP. Xem nhật ký Agent.",
    "CLI_MCP_PROBE_UNSUPPORTED": "API phản hồi, cần cập nhật server để kiểm tra MCP bằng tiến trình Codex.",
    "CLI_SERVER_UNREACHABLE": "Chưa kết nối được API của FFP. Kiểm tra mạng và địa chỉ server.",
    "CLI_PROTOCOL_ERROR": "API của FFP trả về dữ liệu không hợp lệ hoặc server chưa cập nhật.",
    "CLI_PROGRESS_UNAVAILABLE": "Không kết nối được API tiến độ sau 3 lần thử lại.",
    "CLI_PROGRESS_INVALID": "Phản hồi tiến độ không hợp lệ sau 3 lần thử lại.",
    "CLI_PROGRESS_REJECTED": "Server từ chối yêu cầu kiểm tra tiến độ.",
    "CLI_CONFIG_CHANGED": "Cấu hình CLI đã đổi. Kiểm tra cấu hình của lô trên Windows Agent.",
    "CLI_PROBE_PENDING": "Đang chờ kiểm tra kỹ thuật trên Windows Agent.",
    "CLI_QUOTA": "CLI đã hết hạn mức.",
    "CLI_NO_PROGRESS": "Đã tiếp tục hai lần nhưng chưa lưu thêm bước SEO.",
    "CLI_CAPACITY_CHANGED": "Số tác vụ hoặc CLI mặc định trên máy đã đổi.",
    "OPERATOR_PAUSED": "Đã tạm dừng theo yêu cầu.",
    "CLI_UNAVAILABLE": "CLI chưa hoàn thành lượt xử lý.",
}


class CliError(RuntimeError):
    def __init__(self, reason, **details):
        super().__init__(reason)
        self.details = details


def preferences_path():
    return setup_config_path().with_name("cli-preferences.json")


def preferences(payload):
    settings = {"seoDefault": payload.get("seoDefault") if payload.get("seoDefault") in RUNNERS else "codex"}
    for runner in RUNNERS:
        raw = payload.get(runner)
        raw = raw if isinstance(raw, dict) else {}
        settings[runner] = {k: str(raw.get(k) or "").strip() for k in ("path", "model", "effort")}
    return settings


def load_preferences(path=None):
    return preferences(read_setup_payload(path or preferences_path()))


def save_preferences(path, payload):
    save_setup_payload(path, preferences(payload))


def resolve_binary(runner, location):
    if runner not in RUNNERS or not location:
        return None
    path = Path(os.path.expandvars(location.strip('"'))).expanduser()
    if not path.is_absolute():
        return None
    if path.is_dir():
        path = path / (runner + (".exe" if os.name == "nt" or (path / (runner + ".exe")).exists() else ""))
    if runner == "codex" and path.name.casefold() in ("codex.cmd", "codex.ps1"):
        # Resolve the official npm shim to the native binary, never execute a shell script.
        package = path.parent / "node_modules/@openai/codex"
        return next((str(p) for p in package.glob("**/vendor/*-pc-windows-msvc/**/codex.exe") if p.is_file()), None)
    if path.is_file() and (os.name != "nt" or path.suffix.lower() == ".exe"):
        return str(path.resolve())
    return None


def http_reason(error):
    if isinstance(error, urllib.error.HTTPError):
        body = error.read(512)
        if error.headers.get("server", "").lower() == "cloudflare" and (
                b"1010" in body or error.headers.get("cf-mitigated") == "challenge" or
                (error.code == 403 and "json" not in error.headers.get("Content-Type", ""))):
            return "CLI_EDGE_BLOCKED"
        return "CLI_MCP_DENIED" if error.code in (401, 403) else "CLI_PROTOCOL_ERROR"
    return "CLI_SERVER_UNREACHABLE"


def probe_transport(origin):
    root = origin.rstrip("/") + "/api/v1/worker/seo-cli/probe/"
    supports_native_probe = False
    for action in ("progress", "mcp"):
        body = {} if action == "progress" else {"jsonrpc": "2.0", "id": 1, "method": "initialize"}
        request = urllib.request.Request(root + action, data=json.dumps(body).encode(),
            headers={"User-Agent": USER_AGENT, "Content-Type": "application/json"})
        try:
            with credential_request(request) as response:
                value = json.load(response)
            if action == "progress" and value.get("protocol") == "ffp-cli-probe-v1":
                supports_native_probe = value.get("codexRuntimeProbe") is True
                continue
            if action == "mcp" and value.get("result", {}).get("serverInfo", {}).get("name") == "ffp-cli-probe":
                continue
        except (urllib.error.URLError, OSError) as error:
            raise CliError(http_reason(error)) from error
        except (AttributeError, ValueError):
            pass
        raise CliError("CLI_PROTOCOL_ERROR")
    return supports_native_probe


def probe_codex_mcp(origin, binary, selection):
    from .codex_seo_goal import GoalUnsupported, native_turn

    with tempfile.TemporaryDirectory(prefix="ffp-codex-mcp-check-") as tmp:
        directory = Path(tmp)
        work = {"_binary": binary, "model": selection["model"], "ticket": ""}
        url = origin.rstrip("/") + "/api/v1/worker/seo-cli/probe/mcp"
        try:
            asyncio.run(native_turn(work, directory, directory / "unused", url, "", probe_only=True))
        except GoalUnsupported as error:
            raise CliError("CLI_VERSION_UNSUPPORTED") from error


def command(binary, *args):
    return subprocess.run([binary, *args], stdin=subprocess.DEVNULL, capture_output=True,
        encoding="utf-8", errors="replace", timeout=15, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def probe_discovery_mcp(runner, selection, binary, refresh):
    from .discovery_ai import context_server
    from .cli_process import agy_turn
    with context_server({"test": True}) as (url, _):
        packet = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
        req = urllib.request.Request(url, data=json.dumps(packet).encode(), headers={"Content-Type": "application/json"})
        # A machine proxy must never receive a local discovery capability.
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=4) as response:
            names = [t["name"] for t in json.load(response)["result"]["tools"]]
        if names != ["discovery_context"]:
            raise CliError("CLI_PROTOCOL_ERROR")
        if runner == "agy":
            signature = (binary, Path(binary).stat().st_mtime_ns, selection["model"], selection["effort"])
            if not refresh and time.monotonic() < _verified_acp.get(signature, 0):
                return
            with tempfile.TemporaryDirectory(prefix="ffp-cli-check-") as tmp:
                work = {"_binary": binary, "model": selection["model"], "effort": selection["effort"]}
                try:
                    asyncio.run(asyncio.wait_for(agy_turn(work, tmp, Path(tmp) / "session", url, "",
                        server_name="ffp_discovery", probe_only=True), 18))
                except TimeoutError as error:
                    raise CliError("CLI_VERSION_UNSUPPORTED") from error
            _verified_acp.clear()
            _verified_acp[signature] = time.monotonic() + 600


def inspect_cli(runner, selection, server, *, refresh=False):
    from .discovery_ai import local_catalog
    binary = resolve_binary(runner, selection["path"])
    result = {"model": selection["model"], "effort": selection["effort"] or None}
    models, specs = {}, {}
    try:
        if not binary:
            raise CliError("CLI_PATH_INVALID" if selection["path"] else "CLI_NOT_CONFIGURED")
        if command(binary, "--version").returncode:
            raise CliError("CLI_VERSION_UNSUPPORTED")
        if runner == "codex" and command(binary, "login", "status").returncode:
            raise CliError("CLI_AUTH")
        models, specs = local_catalog({runner: binary})
        if result["model"] not in models.get(runner, []) or (result["effort"] and result["effort"] not in
                specs.get(runner, {}).get(result["model"], {}).get("levels", [])):
            raise CliError("CLI_MODEL_UNAVAILABLE")
        help_args = ("acp", "--help") if runner == "agy" else ("exec", "--help")
        help_result = command(binary, *help_args)
        help_text = help_result.stdout + help_result.stderr
        required = "--dangerously-skip-permissions" if runner == "agy" else "--skip-git-repo-check"
        if help_result.returncode or required not in help_text:
            raise CliError("CLI_VERSION_UNSUPPORTED")
        if runner == "codex" and not all(flag in help_text for flag in ("--ignore-rules", "--ignore-user-config")):
            raise CliError("CLI_VERSION_UNSUPPORTED")
        if runner == "agy" and not shutil.which("powershell.exe"):
            raise CliError("CLI_HELPER_UNAVAILABLE")
        probe_discovery_mcp(runner, selection, binary, refresh)
        result.update(discovery="", seo="")
        try:
            supports_native_probe = probe_transport(server)
            if runner == "codex" and refresh:
                if not supports_native_probe:
                    raise CliError("CLI_MCP_PROBE_UNSUPPORTED")
                probe_codex_mcp(server, binary, selection)
        except CliError as error:
            result["seo"] = str(error)

    except (OSError, subprocess.SubprocessError, ValueError, KeyError, CliError) as error:
        reason = str(error) if isinstance(error, CliError) else "CLI_VERSION_UNSUPPORTED"
        result.update(discovery=reason, seo=reason)
    return result, models.get(runner, []), specs.get(runner, {})

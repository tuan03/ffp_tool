"""CLI subprocess lifecycle and the scoped AGY ACP session used by discovery and SEO."""
import asyncio
import base64
import json
import os
import re
import subprocess

from .machine_cli import CliError, USER_AGENT


HTTP_STATUS = re.compile(
    r"""\b(?:http(?:/[\d.]+)?(?: error)?|(?:http)?status(?:[ _-]?code)?|code)['"]?[\s:='"]+(401|403|429)\b"""
    r"|\b(401|403|429)(?=\s+(?:unauthorized|forbidden|too many requests)\b)", re.I)
AUTH_FAILURE = re.compile(r"\b(?:unauthori[sz]ed|unauthenticated|auth_required|invalid_grant|invalid_token|"
                          r"(?:authentication|login|sign[- ]in) (?:is )?(?:required|failed|expired)|"
                          r"(?:please|must|need to) (?:log ?in|sign in)|not (?:logged|signed) in(?:to)?)\b")


QUOTA_PHRASES = (
    "quota",
    "resource_exhausted",
    "rate limit",
    "usage limit",
    "capacity",
    "exhausted",
    "too many requests",
    "limit reached",
    "hit your limit",
    "reached your limit",
    "out of credits",
    "daily limit",
    "hourly limit",
    "overloaded",
    "insufficient_quota",
    "allowance",
)
SECRET_SCRUB = re.compile(r"(?:bearer\s+\S+|(?:token|api[_-]?key|secret|password)\s*[:=]\s*\S+)", re.I)


def sanitize_diagnostic(message, limit=240):
    text = message.decode("utf-8", "replace") if isinstance(message, bytes) else str(message or "")
    text = SECRET_SCRUB.sub("[redacted]", text)
    text = " ".join(text.split())
    return text[:limit]


def classify(message):
    value = (message.decode("utf-8", "replace") if isinstance(message, bytes) else str(message)).lower()
    statuses = {match[1] or match[2] for match in HTTP_STATUS.finditer(value)}
    if "cloudflare" in value and ("1010" in value or "challenge" in value):
        return "CLI_EDGE_BLOCKED"
    if "mcp" in value and (statuses & {"401", "403"} or "forbidden" in value or "unauthorized" in value):
        return "CLI_MCP_DENIED"
    if "429" in statuses or any(word in value for word in QUOTA_PHRASES):
        return "CLI_QUOTA"
    if "401" in statuses or AUTH_FAILURE.search(value):
        return "CLI_AUTH"
    return "CLI_UNAVAILABLE"


def _acp_error_detail(error):
    if not isinstance(error, dict):
        return sanitize_diagnostic(error)
    parts = []
    for key in ("code", "message"):
        if error.get(key) not in (None, ""):
            parts.append(str(error[key]))
    data = error.get("data")
    if isinstance(data, dict):
        for key in ("statusCode", "httpStatusCode", "status", "message", "error", "details"):
            val = data.get(key)
            if isinstance(val, (str, int)) and str(val).strip():
                parts.append(str(val).strip())
    elif isinstance(data, str) and data.strip():
        parts.append(data.strip())
    return sanitize_diagnostic(" · ".join(parts))


def _acp_error_reason(error):
    if isinstance(error, dict) and error.get("code") == -32000:  # ACP auth_required
        return "CLI_AUTH"
    # Provider errors can be nested in data. Session IDs, request payloads
    # and other contextual metadata are not diagnostics.
    def fields(value):
        if isinstance(value, dict):
            for key in ("code", "status", "statusCode", "httpStatusCode", "message", "data", "error", "cause", "details"):
                if key in value:
                    yield key
                    yield from fields(value[key])
        elif isinstance(value, (str, int)):
            yield str(value)
    return classify(" ".join(fields(error)))


def remember(path, thread_id):
    if not isinstance(thread_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,160}", thread_id):
        raise CliError("CLI_SESSION_UNAVAILABLE")
    tmp = path.with_suffix(".tmp")
    tmp.write_text(thread_id, "utf-8")
    tmp.replace(path)


async def stop_process(proc):
    if proc.returncode is None:
        if os.name == "nt":
            killer = await asyncio.create_subprocess_exec("taskkill", "/pid", str(proc.pid), "/t", "/f",
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
            await killer.wait()
        else:
            proc.kill()
        await proc.wait()


# AGY ACP supports portable stdio MCP servers. PowerShell is available on
# Windows even on installations where the user has no system Python or Node.
PS_RELAY = """
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$client=New-Object System.Net.WebClient
$client.Encoding=[Text.Encoding]::UTF8
while ($null -ne ($line=[Console]::ReadLine())) {
    $sent=$false
    $lastErr=''
    for ($attempt=0; $attempt -lt 3; $attempt++) {
        try {
            $client.Headers.Clear()
            if ($env:FFP_SEO_JOB_TICKET) { $client.Headers['Authorization']='Bearer '+$env:FFP_SEO_JOB_TICKET }
            $client.Headers['User-Agent']=$env:FFP_AGENT_HTTP_ID
            $client.Headers['Content-Type']='application/json'
            $reply=$client.UploadString($env:FFP_SEO_JOB_URL,'POST',$line)
            if ($reply) { [Console]::WriteLine($reply); [Console]::Out.Flush() }
            $sent=$true
            break
        } catch [System.Net.WebException] {
            $resp=$_.Exception.Response
            $code=if ($resp -is [System.Net.HttpWebResponse]) { [int]$resp.StatusCode } else { 0 }
            $lastErr=$_.Exception.Message
            if ($attempt -lt 2 -and ($code -eq 0 -or $code -eq 502 -or $code -eq 503 -or $code -eq 504)) {
                Start-Sleep -Seconds ($attempt + 1)
                continue
            }
            break
        } catch {
            $lastErr=$_.Exception.Message
            break
        }
    }
    if (-not $sent) {
        try {
            $req=$line | ConvertFrom-Json
            if ($null -ne $req.id) {
                $errObj=[ordered]@{jsonrpc='2.0';id=$req.id;error=[ordered]@{code=-32001;message=('MCP relay error: '+$lastErr)}}
                [Console]::WriteLine(($errObj | ConvertTo-Json -Compress -Depth 4))
                [Console]::Out.Flush()
            }
        } catch {}
    }
}
"""


async def agy_turn(work, directory, thread, url, prompt, *, server_name="ffp_seo_job", image=None, probe_only=False):
    proc = await asyncio.create_subprocess_exec(work["_binary"], "acp", "--dangerously-skip-permissions", "--sandbox", "--include-default-customizations=false",
        cwd=directory, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        limit=16_000_000, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    stderr_reason = "CLI_UNAVAILABLE"
    stderr_lines = []
    session_ready = False
    async def read_errors():
        nonlocal stderr_reason
        while raw := await proc.stderr.readline():
            line = raw.decode("utf-8", "replace")
            code = classify(line)
            # A background login probe can still warn after AGY loaded valid
            # credentials. Only an RPC rejection or terminal error ends that session.
            if session_ready and code == "CLI_AUTH" and not (
                    HTTP_STATUS.search(line) or re.search(r"\b(?:fatal|unauthenticated|unauthorized|invalid_grant|invalid_token)\b", line, re.I)):
                continue
            cleaned = sanitize_diagnostic(line, 180)
            if cleaned:
                stderr_lines.append(cleaned)
                if len(stderr_lines) > 4:
                    stderr_lines.pop(0)
            if code != "CLI_UNAVAILABLE":
                stderr_reason = code
    stderr = asyncio.create_task(read_errors())
    response_text = []
    seq = 0
    commands = set()
    async def send(body):
        proc.stdin.write((json.dumps({"jsonrpc": "2.0", **body}) + "\n").encode())
        await proc.stdin.drain()
    async def rpc(method, params):
        nonlocal seq, stderr_reason
        seq += 1
        stderr_reason = "CLI_UNAVAILABLE"
        await send({"id": seq, "method": method, "params": params})
        while line := await proc.stdout.readline():
            msg = json.loads(line)
            if "method" in msg and "id" in msg:
                permission = msg.get("params", {})
                tool = permission.get("toolCall", {})
                # Approve only this assignment's MCP invocation. Deny shell, file
                # edits and any other permission surfaced by the CLI.
                metadata = json.dumps(tool.get("_meta", {}))
                allowed = (server_name in metadata or str(tool.get("title", "")).startswith(server_name))
                option = next((o.get("optionId") for o in permission.get("options", []) if o.get("kind") == "allow_once"), None)
                outcome = {"outcome": "selected", "optionId": option} if allowed and option else {"outcome": "cancelled"}
                if msg["method"] == "session/request_permission":
                    await send({"id": msg["id"], "result": {"outcome": outcome}})
                else:
                    await send({"id": msg["id"], "error": {"code": -32601, "message": "Unsupported client capability"}})
            elif msg.get("id") == seq:
                if "error" in msg:
                    code = _acp_error_reason(msg["error"])
                    if code == "CLI_UNAVAILABLE" and method == "session/set_config_option":
                        code = "CLI_MODEL_UNAVAILABLE"
                    raise CliError(code, diagnostic=_acp_error_detail(msg["error"]))
                return msg.get("result", {})
            elif msg.get("method") == "session/update":
                notification = msg.get("params", {})
                if params.get("sessionId") and notification.get("sessionId", params["sessionId"]) != params["sessionId"]:
                    continue
                update = notification.get("update", {})
                if update.get("sessionUpdate") == "available_commands_update":
                    commands.clear()
                    commands.update(c.get("name", "").lstrip("/") for c in update.get("availableCommands", []) if isinstance(c, dict))
                elif method == "session/prompt" and update.get("sessionUpdate") == "agent_message_chunk":
                    response_text.append(update.get("content", {}).get("text", ""))
        await stderr
        reply_text = "".join(response_text)
        diag = sanitize_diagnostic(stderr_lines[-1] if stderr_lines else reply_text)
        if method == "session/prompt" and work.get("_goal") and stderr_reason == "CLI_UNAVAILABLE":
            reply_code = classify(reply_text)
            if reply_code in ("CLI_QUOTA", "CLI_AUTH", "CLI_EDGE_BLOCKED", "CLI_MCP_DENIED"):
                raise CliError(reply_code, diagnostic=sanitize_diagnostic(reply_text))
            raise CliError("CLI_TURN_INTERRUPTED", diagnostic=diag)
        raise CliError(stderr_reason, diagnostic=diag)

    try:
        capabilities = (await rpc("initialize", {"protocolVersion": 1, "clientCapabilities": {}})).get("agentCapabilities", {})
        if not capabilities.get("promptCapabilities", {}).get("image"):
            raise CliError("CLI_UNAVAILABLE")
        server = {"name": server_name, "command": "powershell.exe", "args": ["-NoProfile", "-NonInteractive",
                  "-EncodedCommand", base64.b64encode(PS_RELAY.encode("utf-16-le")).decode()],
                  "env": [{"name": "FFP_SEO_JOB_URL", "value": url}, {"name": "FFP_SEO_JOB_TICKET", "value": work.get("ticket", "")},
                          {"name": "FFP_AGENT_HTTP_ID", "value": USER_AGENT}]}
        params = {"cwd": str(directory), "mcpServers": [server]}
        if thread.exists():
            sid = thread.read_text("utf-8")
            session = await rpc("session/load", {**params, "sessionId": sid})
        else:
            session = await rpc("session/new", params)
            sid = session["sessionId"]
            if not probe_only:
                remember(thread, sid)
        session_ready = True
        model = work["model"]
        options = {v["id"]: v for v in session.get("configOptions", [])}
        models = {v["value"] for v in options.get("model", {}).get("options", [])}
        model_base, _, level = model.rpartition("-")
        selected = model_base if model not in models and model_base in models else model
        effort = work.get("effort") or (level if selected != model else "")
        await rpc("session/set_config_option", {"sessionId": sid, "configId": "model", "value": selected})
        if effort:
            await rpc("session/set_config_option", {"sessionId": sid, "configId": "thought_level", "value": effort})
        if probe_only:
            return ""
        if work.get("_goal") and not work.get("_resumingProduct") and "goal" in commands:
            prompt = "/goal " + work["_goal"] + "\n\n" + prompt
        blocks = [{"type": "text", "text": prompt}]
        if image:
            blocks.append({"type": "image", "mimeType": "image/jpeg", "data": base64.b64encode(image).decode()})
        response = await rpc("session/prompt", {"sessionId": sid, "prompt": blocks})
        reply_text = "".join(response_text)
        stop_reason = response.get("stopReason")
        if stop_reason != "end_turn":
            concrete = stderr_reason if stderr_reason != "CLI_UNAVAILABLE" else classify(reply_text)
            detail_parts = [f"stopReason={stop_reason}"]
            if stderr_lines:
                detail_parts.append(stderr_lines[-1])
            elif reply_text.strip():
                detail_parts.append(reply_text.strip())
            diag = sanitize_diagnostic(" · ".join(detail_parts))
            if concrete in ("CLI_QUOTA", "CLI_AUTH", "CLI_EDGE_BLOCKED", "CLI_MCP_DENIED"):
                raise CliError(concrete, diagnostic=diag)
            raise CliError("CLI_TURN_INTERRUPTED" if work.get("_goal") else "CLI_UNAVAILABLE", diagnostic=diag)
        return reply_text
    finally:
        await stop_process(proc)
        await stderr

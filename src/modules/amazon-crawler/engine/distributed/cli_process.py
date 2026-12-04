"""CLI subprocess lifecycle and the scoped AGY ACP session used by discovery and SEO."""
import asyncio
import base64
import json
import os
import re
import subprocess

from .machine_cli import CliError, USER_AGENT


def classify(message):
    value = str(message).lower()
    if "cloudflare" in value and ("1010" in value or "challenge" in value):
        return "CLI_EDGE_BLOCKED"
    if "mcp" in value and ("403" in value or "401" in value):
        return "CLI_MCP_DENIED"
    if any(word in value for word in ("quota", "resource_exhausted", "rate limit", "usage limit", "capacity", "429")):
        return "CLI_QUOTA"
    if any(word in value for word in ("unauth", "login", "sign in", "logged in", "authentication", "401")):
        return "CLI_AUTH"
    return "CLI_UNAVAILABLE"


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
if ($env:FFP_SEO_JOB_TICKET) { $client.Headers['Authorization']='Bearer '+$env:FFP_SEO_JOB_TICKET }
$client.Headers['User-Agent']=$env:FFP_AGENT_HTTP_ID
$client.Headers['Content-Type']='application/json'
while ($null -ne ($line=[Console]::ReadLine())) {
    $reply=$client.UploadString($env:FFP_SEO_JOB_URL,'POST',$line)
    if ($reply) { [Console]::WriteLine($reply); [Console]::Out.Flush() }
}
"""


async def agy_turn(work, directory, thread, url, prompt, *, server_name="ffp_seo_job", image=None, probe_only=False):
    proc = await asyncio.create_subprocess_exec(work["_binary"], "acp", "--dangerously-skip-permissions", "--sandbox", "--include-default-customizations=false",
        cwd=directory, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        limit=16_000_000, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    async def read_errors():
        reason = "CLI_UNAVAILABLE"
        while chunk := await proc.stderr.read(8192):
            code = classify(chunk)
            if code != "CLI_UNAVAILABLE":
                reason = code
        return reason
    stderr = asyncio.create_task(read_errors())
    response_text = []
    seq = 0
    diagnostic = ""
    commands = set()
    async def send(body):
        proc.stdin.write((json.dumps({"jsonrpc": "2.0", **body}) + "\n").encode())
        await proc.stdin.drain()
    async def rpc(method, params):
        nonlocal seq, diagnostic
        seq += 1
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
                    code = classify(msg["error"])
                    if code == "CLI_UNAVAILABLE" and method == "session/set_config_option":
                        code = "CLI_MODEL_UNAVAILABLE"
                    raise CliError(code)
                return msg.get("result", {})
            elif msg.get("method") == "session/update":
                update = msg.get("params", {}).get("update", {})
                if update.get("sessionUpdate") == "available_commands_update":
                    commands.clear()
                    commands.update(c.get("name", "").lstrip("/") for c in update.get("availableCommands", []) if isinstance(c, dict))
                elif update.get("sessionUpdate") == "agent_message_chunk":
                    content = update.get("content", {}).get("text", "")
                    response_text.append(content)
                    code = classify(content) if server_name == "ffp_seo_job" else "CLI_UNAVAILABLE"
                    if code != "CLI_UNAVAILABLE":
                        diagnostic = code
        reason = await stderr
        raise CliError("CLI_TURN_INTERRUPTED" if method == "session/prompt" and work.get("_goal") and reason == "CLI_UNAVAILABLE" else reason)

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
        if diagnostic or response.get("stopReason") != "end_turn":
            raise CliError(diagnostic or ("CLI_TURN_INTERRUPTED" if work.get("_goal") else "CLI_UNAVAILABLE"))
        return "".join(response_text)
    finally:
        await stop_process(proc)
        await stderr

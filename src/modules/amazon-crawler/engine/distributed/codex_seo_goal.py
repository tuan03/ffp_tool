"""Use Codex's stdio app-server for one product in a persisted batch thread."""
import asyncio
import json
import os
import re
import subprocess

from .cli_process import classify, remember, stop_process
from .machine_cli import CliError, USER_AGENT

_MCP_START_TIMEOUT = 12
_MCP_RETRYABLE = {"CLI_MCP_START_TIMEOUT", "CLI_MCP_START_FAILED", "CLI_MCP_TOOLS_FAILED"}
_MCP_STATES = {"notStarted", "starting", "connected", "authenticationRequired", "failed", "cancelled"}


class GoalUnsupported(Exception):
    """Safe to fall back before sending a model turn."""


class RpcError(Exception):
    def __init__(self, error):
        self.code = error.get("code")
        self.reason = classify(error)
        self.unsupported = self.code == -32601 or any(s in str(error.get("message", "")).lower()
            for s in ("unknown variant", "unknown method", "not supported", "feature is disabled", "goals are disabled"))


class CodexRpc:
    def __init__(self, proc):
        self.proc = proc
        self.sequence = 0
        self.completed = {}
        self.diagnostic = "CLI_UNAVAILABLE"

    async def send(self, message):
        self.proc.stdin.write((json.dumps(message) + "\n").encode())
        await self.proc.stdin.drain()

    async def read(self):
        line = await self.proc.stdout.readline()
        if not line:
            raise EOFError()
        event = json.loads(line)
        if event.get("method") == "turn/completed":
            turn = event["params"]["turn"]
            self.completed[turn["id"]] = turn
        elif event.get("method") == "error":
            reason = classify(event.get("params"))
            if reason != "CLI_UNAVAILABLE":
                self.diagnostic = reason
        elif "method" in event and "id" in event:
            await self.send({"id": event["id"], "error": {"code": -32601, "message": "Unsupported client request"}})
        return event

    async def call(self, method, params):
        self.sequence += 1
        seq = self.sequence
        await self.send({"id": seq, "method": method, "params": params})
        while True:
            reply = await self.read()
            if reply.get("id") == seq and "method" not in reply:
                if "error" in reply:
                    raise RpcError(reply["error"])
                return reply["result"]


async def disable_other_servers(binary, directory):
    # Codex merges table overrides with user config. Enumerate locally without
    # the job ticket and disable inherited servers before app-server starts.
    proc = await asyncio.create_subprocess_exec(binary, "mcp", "list", "--json", cwd=directory,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    try:
        stdout, _ = await asyncio.wait_for(proc.communicate(), 10)
        if proc.returncode:
            raise GoalUnsupported()
        servers = json.loads(stdout)
        if not isinstance(servers, list):
            raise GoalUnsupported()
        args = []
        for server in servers:
            name = server["name"]
            if not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,150}", name):
                raise GoalUnsupported()
            if name != "ffp_seo_job":
                # Each parsed override must contain a valid transport of the
                # original kind, even when Codex will never start that server.
                transport = server["transport"]["type"]
                if transport not in ("stdio", "streamable_http"):
                    raise GoalUnsupported()
                disabled = 'command="ffp-disabled"' if transport == "stdio" else 'url="http://127.0.0.1:1"'
                args.extend(["-c", "mcp_servers." + name + "={enabled=false," + disabled + "}"])
        return args
    except (KeyError, TypeError, ValueError, TimeoutError):
        raise GoalUnsupported() from None
    finally:
        await stop_process(proc)


async def wait_for_mcp(rpc, scope, expected_tool):
    details = {}
    try:
        async with asyncio.timeout(_MCP_START_TIMEOUT):
            while True:
                inventory = await rpc.call("mcpServerStatus/list", {**scope, "limit": 100})
                servers = [server for server in inventory["data"] if server.get("runtimeStatus") != "disabled"]
                if inventory.get("nextCursor") or len(servers) != 1 or servers[0].get("name") != "ffp_seo_job":
                    raise GoalUnsupported()
                server = servers[0]
                status = server.get("runtimeStatus")
                tools_error = server.get("toolsError")
                tool_reason = classify(f"MCP {tools_error}") if tools_error else None
                details = {"runtimeStatus": status if isinstance(status, str) and status in _MCP_STATES else "unknown",
                           "hasToolsError": bool(tools_error), "toolErrorCode": tool_reason}
                if status == "authenticationRequired" or tool_reason in {"CLI_AUTH", "CLI_MCP_DENIED"}:
                    raise CliError("CLI_MCP_DENIED", **details)
                if tool_reason in {"CLI_EDGE_BLOCKED", "CLI_QUOTA"}:
                    raise CliError(tool_reason, **details)
                if status in {"notStarted", "starting"}:
                    await asyncio.sleep(0.4)
                    continue
                if status not in (None, "connected"):
                    raise CliError("CLI_MCP_START_FAILED", **details)
                tools = server.get("tools")
                if tools_error or not isinstance(tools, dict) or expected_tool not in tools:
                    raise CliError("CLI_MCP_TOOLS_FAILED", **details)
                return
    except TimeoutError:
        raise CliError("CLI_MCP_START_TIMEOUT", **details) from None


async def native_turn(work, directory, thread, url, prompt, *, probe_only=False):
    # Recreate the scoped session once after a startup-only failure. A model
    # turn that has already started must never be replayed by this retry.
    for attempt in range(2):
        try:
            return await _native_attempt(work, directory, thread, url, prompt, probe_only=probe_only)
        except CliError as error:
            if attempt or str(error) not in _MCP_RETRYABLE:
                raise


async def _native_attempt(work, directory, thread, url, prompt, *, probe_only):
    # Set the scoped transport for this process, including resumed threads.
    # Never put the ticket itself on the command line or in thread configuration.
    auth = '' if probe_only else ',bearer_token_env_var="FFP_SEO_JOB_TICKET"'
    server = ('mcp_servers.ffp_seo_job={url=' + json.dumps(url) + auth +
              ',default_tools_approval_mode="approve",'
              'http_headers={"User-Agent"=' + json.dumps(USER_AGENT) + '}}')
    exclusions = await disable_other_servers(work["_binary"], directory)
    args = ["app-server", "-c", server, *exclusions, "-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"',
            "-c", "features.shell_tool=false", "-c", "features.multi_agent=false", "-c", "features.apps=false",
            "-c", "plugins={}", "-c", "features.goals=true", "-c", 'web_search="disabled"']
    proc = await asyncio.create_subprocess_exec(work["_binary"], *args, cwd=directory,
        env={**os.environ, "FFP_SEO_JOB_TICKET": work["ticket"]}, stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=16_000_000,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    rpc = CodexRpc(proc)
    async def drain_errors():
        while chunk := await proc.stderr.read(8192):
            reason = classify(chunk)
            if reason != "CLI_UNAVAILABLE":
                rpc.diagnostic = reason
    stderr = asyncio.create_task(drain_errors())
    started = goal_set = False
    scope = {}
    try:
        async with asyncio.timeout(45):
            await rpc.call("initialize", {"clientInfo": {"name": "ffp-seo", "version": "1"},
                                         "capabilities": {"experimentalApi": True}})
            await rpc.send({"method": "initialized"})
            options = {"cwd": str(directory), "model": work["model"], "approvalPolicy": "never", "sandbox": "read-only",
                       "developerInstructions": "Only use the current ffp_seo_job MCP tools and resource. Never run shell commands, edit files, or use other integrations."}
            if thread.exists():
                session = await rpc.call("thread/resume", {**options, "threadId": thread.read_text("utf-8"), "excludeTurns": True})
            else:
                session = await rpc.call("thread/start", options)
            scope = {"threadId": session["thread"]["id"]}
            expected = "review_get_context" if work.get("audit") else "job_get_context"
            await wait_for_mcp(rpc, scope, "ffp_probe" if probe_only else expected)
            if probe_only:
                return
            if (await rpc.call("thread/goal/get", scope)).get("goal"):
                await rpc.call("thread/goal/clear", scope)
        request = {**scope, "input": [{"type": "text", "text": prompt}]}
        if work.get("effort"):
            request["effort"] = work["effort"]
        # Start the requested turn before enabling autonomous continuation on the same thread.
        started = True
        turn = (await rpc.call("turn/start", request))["turn"]["id"]
        remember(thread, scope["threadId"])
        try:
            await rpc.call("thread/goal/set", {**scope, "objective": work["_goal"], "status": "active", "origin": "user"})
            goal_set = True
        except RpcError as error:
            if not error.unsupported:
                raise
        while turn not in rpc.completed:
            await rpc.read()
        end = rpc.completed[turn]
        if end["status"] != "completed":
            reason = classify(end.get("error"))
            raise CliError(reason if reason != "CLI_UNAVAILABLE" else
                           rpc.diagnostic if rpc.diagnostic != "CLI_UNAVAILABLE" else "CLI_TURN_INTERRUPTED")
    except RpcError as error:
        if not started and error.unsupported:
            raise GoalUnsupported() from None
        raise CliError(error.reason) from None
    except (EOFError, BrokenPipeError, ConnectionResetError, TimeoutError, ValueError, KeyError):
        if not started and rpc.diagnostic == "CLI_UNAVAILABLE":
            raise GoalUnsupported() from None
        raise CliError(rpc.diagnostic if rpc.diagnostic != "CLI_UNAVAILABLE" else "CLI_TURN_INTERRUPTED") from None
    finally:
        try:
            if goal_set and proc.returncode is None:
                try:
                    await asyncio.wait_for(rpc.call("thread/goal/clear", scope), 2)
                except (TimeoutError, RpcError, OSError, EOFError, ValueError):
                    pass
        finally:
            await stop_process(proc)
            await stderr

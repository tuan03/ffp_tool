import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from engine.distributed import cli_process, codex_seo_goal, seo_cli_runner
from engine.distributed.machine_cli import CliError


class ProtocolProcess:
    """In-memory stdio peer; records requests and interleaves notifications."""
    def __init__(self, respond):
        self.respond = respond
        self.messages = []
        self.lines = asyncio.Queue()
        self.stdin = self.stdout = self
        self.stderr = asyncio.StreamReader()
        self.stderr.feed_eof()
        self.returncode = 0

    def write(self, raw):
        msg = json.loads(raw)
        self.messages.append(msg)
        if "id" in msg:
            result, events = self.respond(msg["method"], msg["params"])
            for event in events:
                self.lines.put_nowait(json.dumps(event).encode() + b"\n")
            self.lines.put_nowait(json.dumps({"id": msg["id"], **result}).encode() + b"\n" if result is not None else b"")

    async def drain(self):
        pass

    async def readline(self):
        return await self.lines.get()


class GoalTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.cwd = Path(folder.name)
        self.thread = self.cwd / "conversation"
        self.work = {"jobId": "job-one", "model": "fixture", "_binary": "fixture", "ticket": "test-ticket",
                     "_goal": "Handle only job-one", "effort": "low"}

    async def replay_agy_session(self, prompt_reply, *, history=(), messages=(), stderr_lines=()):
        self.thread.write_text("session-a", "utf-8")
        def chunks(entries):
            return [{"method": "session/update", "params": {"sessionId": sid, "update": {
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": content}}}}
                for sid, content in entries]

        def respond(method, params):
            if method == "initialize":
                return {"result": {"agentCapabilities": {"promptCapabilities": {"image": True}}}}, []
            if method == "session/load":
                self.assertEqual(params["sessionId"], "session-a")
                return {"result": {}}, chunks(history)
            if method == "session/prompt":
                return prompt_reply, chunks(messages)
            self.assertEqual(method, "session/set_config_option")
            return {"result": {}}, []

        peer = ProtocolProcess(respond)
        peer.stderr = asyncio.StreamReader()
        for line in stderr_lines:
            peer.stderr.feed_data(line)
        peer.stderr.feed_eof()
        with patch.object(asyncio, "create_subprocess_exec", AsyncMock(return_value=peer)):
            return await cli_process.agy_turn(self.work, self.cwd, self.thread, "http://localhost", "instructions")

    async def test_agy_returns_only_the_current_answer_even_when_text_mentions_error_codes(self):
        current = "Use design information and gid://shopify/Collection/12345401. Sign in artwork."
        answer = await self.replay_agy_session({"result": {"stopReason": "end_turn"}},
            history=[("session-a", "Previous collection 999401 with a quota of 429 entries.")],
            messages=[("another-session", "Unrelated reply."), ("session-a", current), ("session-a", " Done.")],
            stderr_lines=[b"You are not logged into Antigravity\n"])
        self.assertEqual(answer, current + " Done.")

    async def test_agy_preserves_current_protocol_errors_after_replay(self):
        for error, expected in [
            ({"code": -32000, "message": "Credentials required"}, "CLI_AUTH"),
            ({"code": -32603, "message": "Provider rejected request", "data": {"statusCode": 401}}, "CLI_AUTH"),
            ({"code": -32603, "message": "RESOURCE_EXHAUSTED"}, "CLI_QUOTA"),
            ({"code": -32603, "message": "MCP request failed: HTTP 403 Forbidden"}, "CLI_MCP_DENIED"),
            ({"code": -32603, "message": "Model unavailable", "data": {"sessionId": "job-401",
              "request": {"message": "HTTP 401 Unauthorized"}}}, "CLI_UNAVAILABLE"),
        ]:
            with self.subTest(expected=expected, error=error), self.assertRaisesRegex(CliError, "^" + expected + "$"):
                await self.replay_agy_session({"error": error}, history=[("session-a", "Old HTTP 401")])

    async def test_agy_disconnect_after_a_healthy_session_ignores_startup_login_warning(self):
        with self.assertRaisesRegex(CliError, "^CLI_TURN_INTERRUPTED$"):
            await self.replay_agy_session(None, stderr_lines=[b"You are not logged into Antigravity\n"])

    async def test_agy_reports_provider_http_rejection_on_terminal_stderr(self):
        with self.assertRaisesRegex(CliError, "^CLI_AUTH$"):
            await self.replay_agy_session(None, stderr_lines=[b"Provider request failed: HTTP 401 Unauthorized\n"])

    async def test_agy_quota_message_with_no_mcp_activity_stops_immediately_as_cli_quota(self):
        diagnostics = {}
        work = {**self.work, "_diagnostics": diagnostics}
        def progress(completed):
            return {"delivered": False, "status": "IN_PROGRESS", "mcpActive": False, "checkpoint": None, "canContinue": True}
        async def turn(_work, _cwd, _thread, _url, _prompt):
            return "You have hit your limit for gemini-4-hydrogen-medium. Please try again later."
        result = await seo_cli_runner.run_product(work, self.cwd, self.thread, "fixture", progress, turn)
        self.assertEqual(result, "CLI_QUOTA")
        self.assertIn("hit your limit", diagnostics["detail"])

    async def test_agy_non_end_turn_quota_surfaces_cli_quota_with_diagnostic(self):
        with self.assertRaises(CliError) as ctx:
            await self.replay_agy_session(
                {"result": {"stopReason": "refusal"}},
                messages=[("session-a", "Model capacity exhausted for this account.")],
            )
        self.assertEqual(str(ctx.exception), "CLI_QUOTA")
        self.assertIn("stopReason=refusal", ctx.exception.details.get("diagnostic", ""))

    async def test_early_end_resumes_same_conversation_and_delivered_receipt_ends_work(self):
        replies = iter([{"status": "IN_PROGRESS"}, {"status": "NEEDS_CHANGES", "repairCount": 1}, {"delivered": True}])
        ids = []
        def progress(completed):
            ids.append(completed)
            return {"delivered": False, "canContinue": True, **next(replies)}
        prompts = []
        async def turn(work, cwd, thread, url, prompt):
            prompts.append(prompt)
            if len(prompts) == 1:
                cli_process.remember(thread, "session-a")
                raise CliError("CLI_TURN_INTERRUPTED")
            self.assertEqual(thread.read_text(), "session-a")
            self.assertTrue(work["_resumingProduct"])
        result = await seo_cli_runner.run_product(self.work, self.cwd, self.thread, "fixture", progress, turn)
        self.assertEqual(result, "delivered")
        self.assertEqual(len(prompts), 2)
        self.assertIn("saved checkpoints", prompts[1])
        self.assertIsNone(ids[0])
        self.assertNotEqual(ids[1], ids[2])

    async def test_receipt_quota_blocker_and_repair_limit(self):
        for status, expected in (({"delivered": True}, "delivered"), ({"blocker": "IMAGE_UNUSABLE"}, "PRODUCT_FAILED"),
                ({"status": "NEEDS_CHANGES", "repairCount": 2}, "PRODUCT_FAILED"), ({"canContinue": False}, "CLI_NO_PROGRESS")):
            turn = AsyncMock()
            result = await seo_cli_runner.run_product(self.work, self.cwd, self.thread, "", lambda _: {"delivered": False, **status}, turn)
            self.assertEqual(result, expected)
            turn.assert_not_awaited()
        turn = AsyncMock(side_effect=CliError("CLI_QUOTA"))
        with self.assertRaisesRegex(CliError, "CLI_QUOTA"):
            await seo_cli_runner.run_product(self.work, self.cwd, self.thread, "", lambda _: {"delivered": False}, turn)
        turn.assert_awaited_once()

    async def test_no_progress_and_resume_reset_clears_stuck_conversation_thread(self):
        cli_process.remember(self.thread, "stuck-session")
        self.thread.with_name(self.thread.name + ".job").write_text(self.work["jobId"], "utf-8")
        result = await seo_cli_runner.run_product(
            self.work, self.cwd, self.thread, "", lambda _: {"delivered": False, "canContinue": False}, AsyncMock())
        self.assertEqual(result, "CLI_NO_PROGRESS")
        self.assertFalse(self.thread.exists())

        cli_process.remember(self.thread, "stale-session")
        self.thread.with_name(self.thread.name + ".job").write_text(self.work["jobId"], "utf-8")
        replies = iter([{"delivered": False, "status": "NEEDS_CHANGES", "repairCount": 1}, {"delivered": True}])
        seen = []
        async def turn(work, cwd, thread, url, prompt):
            seen.append((thread.exists(), "1. Read context" in prompt or "Current job ID:" in prompt))
            cli_process.remember(thread, "fresh-session")
        result = await seo_cli_runner.run_product(
            {**self.work, "resetConversation": True}, self.cwd, self.thread, "fixture", lambda _: next(replies), turn)
        self.assertEqual(result, "delivered")
        self.assertEqual(seen, [(False, True)])
        self.assertFalse(self.thread.exists())

    async def test_each_new_product_starts_a_fresh_conversation_while_same_job_resumes(self):
        # Product 1 pauses mid-job (e.g. CLI_QUOTA) after creating a conversation.
        async def quota_turn(work, cwd, thread, url, prompt):
            cli_process.remember(thread, "job-1-session")
            raise CliError("CLI_QUOTA")
        with self.assertRaisesRegex(CliError, "^CLI_QUOTA$"):
            await seo_cli_runner.run_product(
                {**self.work, "jobId": "job-1"}, self.cwd, self.thread, "fixture", lambda _: {"delivered": False}, quota_turn)
        self.assertEqual(self.thread.read_text("utf-8"), "job-1-session")

        # Resuming the same job keeps its conversation.
        resumed_same = []
        replies_same = iter([{"delivered": False, "status": "IN_PROGRESS"}, {"delivered": True}])
        async def resume_turn(work, cwd, thread, url, prompt):
            resumed_same.append(thread.read_text("utf-8") if thread.exists() else None)
        result = await seo_cli_runner.run_product(
            {**self.work, "jobId": "job-1"}, self.cwd, self.thread, "fixture", lambda _: next(replies_same), resume_turn)
        self.assertEqual(result, "delivered")
        self.assertEqual(resumed_same, ["job-1-session"])
        self.assertFalse(self.thread.exists())

        # Starting a different job clears any leftover conversation from a prior job.
        cli_process.remember(self.thread, "leftover-job-1")
        self.thread.with_name(self.thread.name + ".job").write_text("job-1", "utf-8")
        seen_new = []
        replies_new = iter([{"delivered": False, "status": "IN_PROGRESS"}, {"delivered": True}])
        async def next_job_turn(work, cwd, thread, url, prompt):
            seen_new.append((thread.exists(), "job_begin" in prompt))
            cli_process.remember(thread, "job-2-session")
        result = await seo_cli_runner.run_product(
            {**self.work, "jobId": "job-2"}, self.cwd, self.thread, "fixture", lambda _: next(replies_new), next_job_turn)
        self.assertEqual(result, "delivered")
        self.assertEqual(seen_new, [(False, True)])
        self.assertFalse(self.thread.exists())

    async def test_waiting_for_review_never_starts_a_second_draft(self):
        replies = iter([{"delivered": False, "status": "VALIDATING"}, {"delivered": False, "status": "REVIEW_READY"}, {"delivered": True}])
        turn = AsyncMock()
        with patch.object(asyncio, "sleep", AsyncMock()):
            self.assertEqual(await seo_cli_runner.run_product(self.work, self.cwd, self.thread, "", lambda _: next(replies), turn), "delivered")
        turn.assert_not_awaited()

    async def test_draft_audit_retries_keep_the_review_tools_and_ignore_queue_bootstrap(self):
        work = {**self.work, "id": "batch", "audit": True, "bootstrapPrompt": "job_begin"}
        replies = iter([{"delivered": False}, {"delivered": False, "stalled": 1}, {"delivered": True}])
        prompts = []
        async def turn(work, cwd, thread, url, prompt):
            prompts.append(prompt)
            cli_process.remember(thread, "draft-session")
        outcome = await seo_cli_runner.run_product(work, self.cwd, self.thread, "", lambda _: next(replies), turn)
        self.assertEqual(outcome, "delivered")
        self.assertEqual(len(prompts), 2)
        for prompt in prompts:
            self.assertIn("review_get_context", prompt)
            self.assertIn("review_submit_findings", prompt)
            self.assertNotIn("job_begin", prompt)

    async def test_native_codex_goal_is_scoped_and_cleared_and_unsupported_never_sends_a_turn(self):
        for supported, audit in ((False, False), (True, False), (True, True)):
            self.thread.unlink(missing_ok=True)
            def respond(method, params):
                results = {"initialize": {}, "thread/start": {"thread": {"id": "thread-one"}},
                           "mcpServerStatus/list": {"data": [{"name": "ffp_seo_job", "runtimeStatus": "connected",
                                                            "tools": {"review_get_context" if audit else "job_begin": {}}}]},
                           "thread/goal/get": {"goal": None}, "thread/goal/set": {}, "thread/goal/clear": {},
                           "turn/start": {"turn": {"id": "turn-one"}}}
                if method == "thread/goal/get" and not supported:
                    return {"error": {"code": -32601, "message": "Method not found"}}, []
                events = [{"method": "turn/completed", "params": {"turn": {"id": "turn-one", "status": "completed"}}}] if method == "turn/start" else []
                return {"result": results[method]}, events
            peer = ProtocolProcess(respond)
            peer.returncode = None
            with patch.object(codex_seo_goal, "disable_other_servers", AsyncMock(return_value=[])), \
                    patch.object(codex_seo_goal, "stop_process", AsyncMock()), \
                    patch.object(asyncio, "create_subprocess_exec", AsyncMock(return_value=peer)):
                call = codex_seo_goal.native_turn({**self.work, "audit": audit}, self.cwd, self.thread, "http://localhost/mcp", "instructions")
                if not supported:
                    with self.assertRaises(codex_seo_goal.GoalUnsupported):
                        await call
                    self.assertNotIn("turn/start", [m["method"] for m in peer.messages])
                else:
                    await call
                    goal = next(m["params"] for m in peer.messages if m["method"] == "thread/goal/set")
                    self.assertEqual((goal["objective"], goal["threadId"]), (self.work["_goal"], "thread-one"))
                    self.assertEqual(peer.messages[-1]["method"], "thread/goal/clear")

    async def test_agy_uses_goal_only_when_advertised_by_its_acp_session(self):
        for advertised in (False, True):
            def respond(method, params):
                events = []
                if advertised and method in ("session/new", "session/load"):
                    events = [{"method": "session/update", "params": {"sessionId": "agy-one", "update": {
                        "sessionUpdate": "available_commands_update", "availableCommands": [{"name": "goal"}]}}}]
                reply = {"initialize": {"agentCapabilities": {"promptCapabilities": {"image": True}}},
                         "session/new": {"sessionId": "agy-one"}, "session/load": {}, "session/set_config_option": {},
                         "session/prompt": {"stopReason": "end_turn"}}
                return {"result": reply[method]}, events
            peer = ProtocolProcess(respond)
            with patch.object(asyncio, "create_subprocess_exec", AsyncMock(return_value=peer)) as start:
                await cli_process.agy_turn(self.work, self.cwd, self.thread, "http://localhost", "instructions")
            self.assertIn("--dangerously-skip-permissions", start.await_args.args)
            prompt = next(m["params"]["prompt"][0]["text"] for m in peer.messages if m["method"] == "session/prompt")
            self.assertEqual(prompt.startswith("/goal "), advertised)
            self.assertIn("instructions", prompt)

    def codex_startup_peer(self, states):
        def respond(method, params):
            if method == "mcpServerStatus/list":
                status = next(states)
                return {"result": {"data": [{"name": "ffp_seo_job", **status}]}}, []
            replies = {"initialize": {}, "thread/start": {"thread": {"id": "thread-one"}},
                       "thread/goal/get": {"goal": None}, "thread/goal/set": {},
                       "turn/start": {"turn": {"id": "turn-one"}}}
            events = [{"method": "turn/completed", "params": {"turn": {"id": "turn-one",
                       "status": "completed"}}}] if method == "turn/start" else []
            return {"result": replies[method]}, events
        return ProtocolProcess(respond)

    async def test_codex_waits_for_mcp_and_restarts_one_failed_handshake_before_a_turn(self):
        failed = self.codex_startup_peer(iter([{"runtimeStatus": "failed", "tools": {}}]))
        ready = self.codex_startup_peer(iter([{"runtimeStatus": "starting", "tools": {}},
                                             {"runtimeStatus": "connected", "tools": {"job_begin": {}}}]))
        with patch.object(codex_seo_goal, "disable_other_servers", AsyncMock(return_value=[])), \
                patch.object(codex_seo_goal, "stop_process", AsyncMock()), \
                patch.object(asyncio, "create_subprocess_exec", AsyncMock(side_effect=[failed, ready])):
            await codex_seo_goal.native_turn(self.work, self.cwd, self.thread, "http://localhost/mcp", "instructions")
        self.assertNotIn("turn/start", [m["method"] for m in failed.messages])
        methods = [m["method"] for m in ready.messages]
        self.assertEqual(methods.count("mcpServerStatus/list"), 2)
        self.assertEqual(methods.count("turn/start"), 1)

    async def test_codex_reports_mcp_denial_without_a_second_session_or_model_turn(self):
        peer = self.codex_startup_peer(iter([{"runtimeStatus": "failed", "tools": {},
                                            "toolsError": "HTTP 403 Forbidden"}]))
        with patch.object(codex_seo_goal, "disable_other_servers", AsyncMock(return_value=[])), \
                patch.object(codex_seo_goal, "stop_process", AsyncMock()), \
                patch.object(asyncio, "create_subprocess_exec", AsyncMock(return_value=peer)) as start:
            with self.assertRaisesRegex(CliError, "^CLI_MCP_DENIED$") as raised:
                await codex_seo_goal.native_turn(self.work, self.cwd, self.thread, "http://localhost/mcp", "instructions")
        self.assertEqual(raised.exception.details["runtimeStatus"], "failed")
        self.assertEqual(raised.exception.details["toolErrorCode"], "CLI_MCP_DENIED")
        start.assert_awaited_once()
        self.assertNotIn("turn/start", [m["method"] for m in peer.messages])

    async def test_codex_connection_probe_reaches_the_tool_list_without_invoking_a_model(self):
        peer = self.codex_startup_peer(iter([{"runtimeStatus": "connected", "tools": {"ffp_probe": {}}}]))
        with patch.object(codex_seo_goal, "disable_other_servers", AsyncMock(return_value=[])), \
                patch.object(codex_seo_goal, "stop_process", AsyncMock()), \
                patch.object(asyncio, "create_subprocess_exec", AsyncMock(return_value=peer)) as start:
            await codex_seo_goal.native_turn({**self.work, "ticket": ""}, self.cwd, self.thread,
                                            "http://localhost/probe", "", probe_only=True)
        self.assertIn("mcpServerStatus/list", [m["method"] for m in peer.messages])
        self.assertNotIn("turn/start", [m["method"] for m in peer.messages])
        self.assertFalse(self.thread.exists())
        self.assertEqual(start.await_args.kwargs["env"]["FFP_SEO_JOB_TICKET"], "")

    async def test_codex_mcp_startup_timeout_keeps_the_last_known_status(self):
        rpc = AsyncMock()
        rpc.call.return_value = {"data": [{"name": "ffp_seo_job", "runtimeStatus": "starting", "tools": {}}]}
        with patch.object(codex_seo_goal, "_MCP_START_TIMEOUT", 0.01):
            with self.assertRaisesRegex(CliError, "^CLI_MCP_START_TIMEOUT$") as raised:
                await codex_seo_goal.wait_for_mcp(rpc, {"threadId": "thread-one"}, "job_begin")
        self.assertEqual(raised.exception.details["runtimeStatus"], "starting")

    async def test_stalled_followup_resets_conversation_and_includes_last_tool_error(self):
        replies = iter([
            {"delivered": False, "status": "IN_PROGRESS", "checkpoint": None, "stalled": 0, "canContinue": True},
            {"delivered": False, "status": "IN_PROGRESS", "checkpoint": None, "stalled": 1, "canContinue": True,
             "lastToolError": {"tool": "job_save_analysis", "code": "PRODUCT_IDENTITY_AMBIGUOUS", "summary": "Tote bag"}},
            {"delivered": True},
        ])
        turns = []
        async def turn(work, cwd, thread, url, prompt):
            turns.append((thread.exists(), work["_resumingProduct"], prompt))
            cli_process.remember(thread, f"session-{len(turns)}")
        result = await seo_cli_runner.run_product(self.work, self.cwd, self.thread, "fixture", lambda _: next(replies), turn)
        self.assertEqual(result, "delivered")
        self.assertEqual(len(turns), 2)
        # Turn 2 saw stalled == 1 so it cleared the stuck thread, re-enabled /goal (_resumingProduct=False), and injected lastToolError
        self.assertEqual(turns[1][0], False)
        self.assertEqual(turns[1][1], False)
        self.assertIn("job_save_analysis -> PRODUCT_IDENTITY_AMBIGUOUS (Tote bag)", turns[1][2])
        self.assertIn("job_report_blocker", turns[1][2])

import http.client
import io
import json
import unittest
import urllib.error
from unittest.mock import AsyncMock, Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from engine.distributed.machine_cli import CliError
from engine.distributed.seo_cli_gateway import GatewayError, extract_mcp_error
from engine.distributed.seo_cli_routes import install_seo_cli
from engine.distributed import seo_cli_runner as runner


def http_error(status, detail):
    return urllib.error.HTTPError("https://example.invalid", status, "", {},
                                  io.BytesIO(json.dumps({"detail": detail}).encode()))


class RelayTests(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        self.service = Mock()
        self.service.access.return_value = ("fixture", {"runId": "run", "jobId": "job", "leaseId": "lease"})
        install_seo_cli(app, self.service, AsyncMock(), lambda _: "operator")
        self.client = TestClient(app, headers={"Authorization": "Bearer ticket"})
        self.addCleanup(self.client.close)
        self.url = "/api/v1/worker/seo-cli/00000000-0000-4000-8000-000000000001/"

    def test_stale_heartbeat_rechecks_delivery_before_returning_a_conflict(self):
        for delivered in (0, 1):
            self.service.gateway.tool.side_effect = [
                {"successful": 0}, GatewayError("STALE_LEASE"), {"successful": delivered}]
            reply = self.client.post(self.url + "progress")
            self.assertEqual(reply.status_code, 200 if delivered else 409)
            self.assertEqual(reply.json(), {"delivered": True} if delivered else {"detail": "STALE_LEASE"})
        self.service.turn_progress.assert_not_called()

    def test_gallery_errors_show_the_contract_without_echoing_rejected_values(self):
        self.service.repair_exhausted.return_value = False
        self.service.gateway.rpc.return_value = {"error": {"code": -32602, "message":
            "Invalid arguments for tool job_analyze_and_research: Invalid value private-note at analysis.evidence[2].matSurface"}}
        call = {"jsonrpc": "2.0", "method": "tools/call", "id": 1,
                "params": {"name": "job_analyze_and_research", "arguments": {}}}
        hint = self.client.post(self.url + "mcp", json=call).json()["result"]["content"][0]["text"]
        self.assertIn("analysis.evidence[2].matSurface", hint)
        self.assertIn("observation", hint)
        self.assertIn("coir", hint)
        self.assertNotIn("private-note", hint)

    def test_invalid_analysis_is_actionable_and_exhausted_repairs_do_not_reach_the_gateway(self):
        self.service.repair_exhausted.side_effect = [False, True]
        self.service.gateway.rpc.return_value = {"error": {"code": -32602, "message":
            "Invalid arguments for tool job_analyze_and_research: Too small at analysis.sceneContext"}}
        call = {"jsonrpc": "2.0", "method": "tools/call", "id": 1,
                "params": {"name": "job_analyze_and_research", "arguments": {}}}
        def relay():
            return self.client.post(self.url + "mcp", json=call).json()["result"]["content"][0]["text"]
        hint = relay()
        self.assertIn("analysis.sceneContext", hint)
        self.assertIn("imageId", hint)
        self.assertEqual(self.service.record_tool_error.call_args.args[3], "MCP_INVALID_ARGUMENTS")
        self.assertIn("End this turn", relay())
        self.service.gateway.rpc.assert_called_once()


class ProgressTests(unittest.IsolatedAsyncioTestCase):
    async def test_replays_only_the_progress_request_with_the_same_turn_id(self):
        request = Mock(side_effect=[http_error(409, "GATEWAY_UNAVAILABLE"), http_error(503, "busy"),
                                    http.client.IncompleteRead(b""), io.BytesIO(b'{"delivered":true}')])
        notify = AsyncMock()
        with patch.object(runner, "credential_request", request), patch("asyncio.sleep", new_callable=AsyncMock) as sleep:
            result = await runner.read_with_retry(lambda turn: runner.read_progress(
                "https://example.invalid", "ticket", turn), "turn-id", notify)
        self.assertTrue(result["delivered"])
        self.assertEqual([c.args[0] for c in sleep.await_args_list], [3, 10, 30])
        self.assertEqual([c.args[0] for c in notify.await_args_list], [1, 2, 3, 0])
        self.assertEqual({c.args[0].full_url for c in request.call_args_list},
                         {"https://example.invalid/progress?completedTurn=turn-id"})

    async def test_stale_lease_auth_and_permanent_errors_never_retry_blindly(self):
        for status, detail, code in [(409, "STALE_LEASE", "LEASE_RECOVERY_PENDING"),
                                     (403, "", "CLI_MCP_DENIED"), (422, "bad", "CLI_PROGRESS_REJECTED"),
                                     (409, "WORKER_STORE_DISABLED", "WORKER_STORE_DISABLED")]:
            with patch.object(runner, "credential_request", side_effect=http_error(status, detail)) as request:
                with self.assertRaisesRegex(CliError, code):
                    await runner.read_with_retry(lambda turn: runner.read_progress(
                        "https://example.invalid", "ticket", turn), None)
                self.assertEqual(request.call_count, 1)

    async def test_malformed_progress_is_bounded_and_never_discloses_response_body(self):
        with patch.object(runner, "credential_request", side_effect=lambda _: io.BytesIO(b'{"private":"secret"}')) as request, \
                patch("asyncio.sleep", new_callable=AsyncMock):
            with self.assertRaisesRegex(CliError, "CLI_PROGRESS_INVALID") as exc:
                await runner.read_with_retry(lambda turn: runner.read_progress(
                    "https://example.invalid", "ticket", turn), None)
            self.assertNotIn("secret", str(exc.exception.details))
            self.assertEqual(request.call_count, 4)

    def test_invalid_mcp_arguments_use_safe_field_names_even_beyond_300_characters(self):
        msg = ("MCP error -32602: Input validation error: Invalid arguments for tool job_analyze_and_research: "
               "Too small at analysis.visualEntities " + "private " * 90 + " at analysis.sceneContext "
               "Invalid input: expected array, received undefined at analysis.identityCandidates")
        for response in ({"result": {"isError": True, "content": [{"type": "text", "text": msg}]}},
                         {"error": {"code": -32602, "message": msg}}):
            code, summary = extract_mcp_error(response)
            self.assertEqual(code, "MCP_INVALID_ARGUMENTS")
            self.assertNotIn("private", summary)
            self.assertIn("analysis.sceneContext", summary)
            self.assertIn("analysis.identityCandidates", summary)

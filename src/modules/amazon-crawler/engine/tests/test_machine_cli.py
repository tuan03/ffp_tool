import tempfile
import unittest
from pathlib import Path
from queue import Queue
from unittest.mock import Mock, patch

from engine.distributed import AGENT_VERSION
from engine.distributed.chrome_sales import DriverResult
from engine.distributed.machine_cli import load_preferences, save_preferences, resolve_binary, probe_transport
from engine.distributed.seo_cli_runner import progress_request


class MachineCliTests(unittest.TestCase):
    def test_folder_picker_and_automatic_reset_are_scoped_to_chrome_profile(self):
        try:
            from engine.distributed import machine_cli_window as ui
        except ModuleNotFoundError as exc:
            if exc.name in ("tkinter", "_tkinter"):
                self.skipTest("Windows dashboard requires Tk")
            raise
        window = Mock()
        window.folder_choices = {}
        window.chrome_profile_id.return_value = "Profile 7"
        with tempfile.TemporaryDirectory() as folder, patch.object(ui.filedialog, "askdirectory", return_value=folder):
            ui.MachineCliWindow.choose_folder(window)
            self.assertEqual(window.folder_choices, {"Profile 7": folder})
            ui.MachineCliWindow.automatic_folder(window)
            self.assertEqual(window.folder_choices, {})

    def test_helium_result_does_not_break_model_checks_or_stop_polling(self):
        try:
            from engine.distributed.machine_cli_window import MachineCliWindow
        except ModuleNotFoundError as exc:
            if exc.name in ("tkinter", "_tkinter"):
                self.skipTest("Windows dashboard requires Tk")
            raise
        window = Mock()
        window.sales_controls.side_effect = lambda provider: MachineCliWindow.sales_controls(window, provider)
        window.results = Queue()
        window.chrome.current.return_value = 1
        window.etsy.current.return_value = 1
        window.generations = {"codex": 2}
        window.specs = {}
        window.models = {"codex": (Mock(), Mock())}
        window.messages = {"codex": Mock()}
        window.selection.return_value = {"model": "example"}
        for status, text in [("PINNED", "Đã thấy"), ("TIMEOUT", "quá lâu"), ("PIN_HELIUM", "ghim")]:
            window.results.put(("xray", 1, None, DriverResult(status, steps=["UIA", "CHROME"])))
            window.results.put(("codex", 2, {"model": "example"}, (None, ["example"], {})))
            MachineCliWindow.poll(window)
            self.assertIn(text, window.chrome_note.set.call_args.args[0])
            self.assertIn("Windows UI Automation · Chrome", window.chrome_note.set.call_args.args[0])
            window.chrome_check.configure.assert_called_with(state="normal")
            window.messages["codex"].set.assert_called_with("Chọn model và kiểm tra kết nối.")
            window.after.assert_called_with(100, window.poll)
        window.chrome_note.set.reset_mock()
        window.results.put(("xray", 2, None, DriverResult("PINNED")))
        window.results.put(("heyetsy", 1, None, DriverResult("STATS_PENDING", steps=["LISTING"])))
        MachineCliWindow.poll(window)
        window.chrome_note.set.assert_not_called()
        self.assertIn("Listing Etsy", window.etsy_note.set.call_args.args[0])
        self.assertIn("Đợi bảng số liệu", window.etsy_note.set.call_args.args[0])
        window.etsy_check.configure.assert_called_with(state="normal")

    def test_connection_probe_lists_only_a_safe_diagnostic_tool(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from engine.distributed.seo_cli_routes import install_seo_cli

        app = FastAPI()
        install_seo_cli(app, None, None, None)
        root = "/api/v1/worker/seo-cli/probe"
        with TestClient(app) as client:
            self.assertTrue(client.post(root + "/progress").json()["codexRuntimeProbe"])
            endpoint = root + "/mcp"
            initialize = client.post(endpoint, json={"jsonrpc": "2.0", "id": 0, "method": "initialize"})
            self.assertEqual(initialize.json()["id"], 0)
            self.assertIn("tools", initialize.json()["result"]["capabilities"])
            self.assertEqual(client.post(endpoint, json={"method": "notifications/initialized"}).status_code, 202)
            tools = client.post(endpoint, json={"id": 2, "method": "tools/list"}).json()["result"]["tools"]
            self.assertEqual([tool["name"] for tool in tools], ["ffp_probe"])
            blocked = client.post(endpoint, json={"id": 3, "method": "tools/call",
                                                 "params": {"name": "job_submit_draft"}}).json()
            self.assertEqual(blocked["error"]["code"], -32601)

    def test_runner_uses_server_supplied_bootstrap_prompt_without_local_skill_file(self):
        from engine.distributed.seo_cli_runner import DEFAULT_BOOTSTRAP_PROMPT, prompt_for

        server_prompt = prompt_for({"jobId": "job-99", "bootstrapPrompt": "Server SSoT bootstrap prompt."}, True)
        self.assertIn("Server SSoT bootstrap prompt.", server_prompt)
        self.assertIn("job-99", server_prompt)
        fallback_prompt = prompt_for({"jobId": "job-100"}, True)
        self.assertIn(DEFAULT_BOOTSTRAP_PROMPT, fallback_prompt)

    def test_blank_paths_disable_ai_and_custom_paths_survive_reopen(self):
        with tempfile.TemporaryDirectory() as folder:
            prefs = Path(folder) / "preferences.json"
            self.assertEqual(load_preferences(prefs)["codex"]["path"], "")
            binary = Path(folder) / "another install" / "codex.exe"
            binary.parent.mkdir()
            binary.touch()
            selected = load_preferences(prefs)
            selected["codex"].update(path=str(binary), model="test", effort="low")
            save_preferences(prefs, selected)
            self.assertEqual(load_preferences(prefs), selected)
            self.assertEqual(resolve_binary("codex", str(binary.parent)), str(binary))
            self.assertIsNone(resolve_binary("agy", ""))

    def test_distinguishes_mcp_access_from_cli_login_errors(self):
        from engine.distributed.cli_process import classify
        self.assertEqual(classify("MCP initialize: HTTP 403 Forbidden"), "CLI_MCP_DENIED")
        self.assertEqual(classify("HTTP 403 Cloudflare error 1010"), "CLI_EDGE_BLOCKED")
        self.assertEqual(classify("sign in required"), "CLI_AUTH")
        self.assertEqual(classify("Invalid design information for gid://shopify/Collection/12345401"), "CLI_UNAVAILABLE")
        self.assertEqual(classify("MCP lookup failed for item 345403"), "CLI_UNAVAILABLE")
        self.assertEqual(classify("Request failed for item 654429"), "CLI_UNAVAILABLE")
        self.assertEqual(classify("HTTP 401 Unauthorized"), "CLI_AUTH")
        self.assertEqual(classify("HTTP 429 Too Many Requests"), "CLI_QUOTA")

    def test_progress_identifies_agent_and_probe_uses_no_job_or_ticket(self):
        req = progress_request("https://test.invalid", "unit-ticket")
        self.assertEqual(req.get_header("User-agent"), "FFP-Amazon-Crawler-Agent/" + AGENT_VERSION)
        self.assertEqual(req.get_header("Authorization"), "Bearer unit-ticket")
        requests = []
        def respond(request):
            requests.append(request)
            from io import BytesIO
            if request.full_url.endswith("/progress"):
                return BytesIO(b'{"protocol":"ffp-cli-probe-v1"}')
            return BytesIO(b'{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"ffp-cli-probe"}}}')
        with patch("engine.distributed.machine_cli.credential_request", respond):
            probe_transport("https://test.invalid")
        self.assertEqual([r.full_url.rsplit("/", 1)[1] for r in requests], ["progress", "mcp"])
        self.assertEqual(requests[0].get_header("User-agent"), req.get_header("User-agent"))
        self.assertIsNone(requests[0].get_header("Authorization"))

    def test_discovery_reserves_only_matching_available_machine(self):
        from sqlalchemy import create_engine
        from sqlalchemy.orm import sessionmaker
        from fastapi import HTTPException
        from engine.distributed.asin_discovery import Discovery, Run
        from engine.distributed.discovery_routes import DiscoveryRequest
        from engine.distributed.cli_fleet import CliFleet
        from engine.distributed.coordinator_models import ClientRecord, CrawlJob, CrawlTask
        from engine.distributed.global_admission_gate import GlobalAdmissionGate
        from engine.distributed.seo_cli_models import SeoCliBatch
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        for model in (ClientRecord, CrawlJob, CrawlTask, GlobalAdmissionGate, Run, SeoCliBatch):
            model.__table__.create(engine)
        sessions = sessionmaker(engine)
        with sessions.begin() as db:
            db.add(GlobalAdmissionGate(id="crawler", state="OPEN"))
        fleet = CliFleet()
        discovery = Discovery(sessions, None, fleet)
        for name, runner in (("one", "codex"), ("two", "agy")):
            with sessions.begin() as db:
                db.add(ClientRecord(id=name, display_name=name, status="online"))
            fleet.report(name, name, {"version": 1, "seoDefault": runner, "runners": {
                runner: {"model": "fixture", "effort": "low", "discovery": "", "seo": ""}}}, 1, True)
        request = DiscoveryRequest(keyword="winter rugs", target=10, runner="agy")
        with patch("engine.distributed.asin_discovery.collections", return_value=[]):
            with sessions.begin() as db:
                db.add(CrawlTask(id="leased", job_id="fixture", ordinal=1, source="ASIN", canonical_url="fixture",
                                 status="leased", assigned_client_id="two"))
            with self.assertRaises(HTTPException):
                discovery.start("store", request)
            with sessions.begin() as db:
                db.get(CrawlTask, "leased").status = "completed"
            first = discovery.start("store", request)
            with self.assertRaises(HTTPException):
                discovery.start("store", request)
        with sessions() as db:
            self.assertEqual(db.get(Run, first).agent, "two")
            self.assertEqual(db.get(Run, first).state["effort"], "low")

    def test_dashboard_shows_confirmed_discovery_total_and_ends_same_row(self):
        from engine.distributed.client_store import ClientStore
        from engine.distributed.client_dashboard_state import DashboardState
        with tempfile.TemporaryDirectory() as folder:
            dashboard = DashboardState(ClientStore(Path(folder) / "agent.sqlite3"))
            work = {"kind": "discovery", "id": "fixture", "store": "toy-store", "runner": "agy",
                    "model": "fixture-model", "keyword": "winter rug", "page": 2, "matched": 3, "target": 10}
            dashboard.cli_activity({**work, "status": "running"})
            row = dashboard.snapshot()["tasks"][0]
            self.assertEqual(row["store"], "toy-store")
            self.assertIn("3/10", row["progressText"])
            self.assertIn("trang 2", row["label"])
            dashboard.cli_activity({**work, "status": "done", "matched": 10})
            self.assertEqual(dashboard.snapshot()["tasks"], [])
            self.assertEqual(len(dashboard.snapshot()["history"]), 1)
            self.assertIn("10/10", dashboard.snapshot()["history"][0]["progressText"])

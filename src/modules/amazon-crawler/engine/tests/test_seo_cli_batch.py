import unittest
import uuid
from unittest.mock import Mock, patch
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from fastapi import HTTPException
from engine.distributed.seo_cli_batch import SeoCli
from engine.distributed.seo_cli_models import SeoCliGrant, SeoCliBatch
from types import SimpleNamespace
from engine.distributed.seo_cli_gateway import scoped_rpc
from engine.distributed.seo_cli_batch import apply_outcome


class DurableBatchTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        for table in (SeoCliGrant, SeoCliBatch):
            table.__table__.create(engine)
        self.service = SeoCli(sessionmaker(engine))
        self.service.online["machine"] = {"key": "test-key", "name": "Test", "models": {"codex": ["test-model"]},
                                          "efforts": {"codex": {"test-model": {"levels": ["low"]}}}}
        self.env = patch.dict("os.environ", {"GATEWAY_AUTH_TOKEN": "test-only-secret"})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.jobs = ["b", "c"]
        self.confirmed = set()
        self.claimed = []
        self.service.gateway.admin = Mock(side_effect=self.admin)
        self.service.gateway.tool = Mock(side_effect=self.tool)
        self.service.grant("store-a", "machine")
        self.body = SimpleNamespace(agent="machine", runner="codex", model="test-model", effort="low", query="",
                                    jobId="", mode="waiting", requestId=uuid.uuid4())

    def admin(self, route, store, *args, **kwargs):
        if route == "tokens":
            return {"token": "private-token", "tokenId": "one"}
        self.assertEqual(route, "cli-candidates")
        self.assertEqual(store, "store-a")
        return {"jobIds": list(self.jobs)}

    def tool(self, token, name, **args):
        self.assertEqual(token, "private-token")
        if name == "worker_status":
            return {"storeId": "store-a"}
        if name == "worker_register":
            return {"sessionId": "batch-session"}
        if name == "run_start":
            return {"id": args["requestId"]}
        if name == "run_status":
            return {"successful": int(args["runId"] in self.confirmed)}
        if name == "queue_claim_next":
            self.claimed.append(args["jobId"])
            return {"lease": {"jobId": args["jobId"], "runId": args["runId"], "leaseId": uuid.uuid4().hex}}
        if name == "job_status":
            return {"status": "IN_PROGRESS"}
        if name == "queue_heartbeat":
            return {}
        if name in ("run_finish", "job_report_failure"):
            return {}
        self.fail(name)

    def test_managed_batch_pins_the_device_default_and_reports_a_pause_before_dispatch(self):
        from engine.distributed.coordinator_models import ClientRecord, CrawlJob, CrawlTask
        from engine.distributed.global_admission_gate import GlobalAdmissionGate
        from engine.distributed.discovery_models import DiscoveryRun
        with self.service.sessions.begin() as db:
            for model in (ClientRecord, CrawlJob, CrawlTask, GlobalAdmissionGate, DiscoveryRun):
                model.__table__.create(db.connection())
            db.add(ClientRecord(id="machine", display_name="Test", status="online"))
            db.add(GlobalAdmissionGate(id="crawler", state="OPEN"))
        self.service.fleet.report("machine", "Test", {"version": 1, "seoDefault": "agy", "runners": {
            "agy": {"model": "configured", "effort": "high", "discovery": "", "seo": ""}}}, 1, True)
        self.body.runner = self.body.model = self.body.effort = None
        batch = self.service.start("store-a", self.body)
        self.assertEqual(self.service.start("store-a", self.body), batch)
        state = self.service.activity(batch)
        self.assertEqual((state["runner"], state["model"]), ("agy", "configured"))
        self.service.online["machine"]["key"] = "replacement"
        self.assertEqual(self.service.claim_and_report("machine"), (None, batch))
        self.assertEqual(self.service.activity(batch)["reason"], "AGENT_IDENTITY_CHANGED")

    def test_snapshot_survives_disconnect_and_only_counts_review_receipts(self):
        s = self.service
        batch = s.start("store-a", self.body)
        self.assertEqual(s.start("store-a", self.body), batch)
        self.jobs.append("late")
        work = s.claim("machine")
        self.assertEqual(self.claimed, ["b"])
        self.assertIsNone(s.claim("machine"))
        token, lease = s.access(batch, work["ticket"])
        self.assertEqual(token, "private-token")
        s.receive("machine", {**work, "reason": "delivered"})
        self.assertEqual(s.snapshot("store-a")["batches"][0]["status"], "paused")
        self.assertEqual(s.snapshot("store-a")["batches"][0]["outcomes"], [])
        with self.assertRaises(HTTPException):
            s.access(batch, work["ticket"])
        self.confirmed.add(lease["runId"])
        s.action("store-a", batch, "resume")
        self.assertIsNone(s.claim("machine"))
        second = s.claim("machine")
        self.assertEqual(second["jobId"], "c")
        s.disconnected("machine")
        with self.assertRaises(HTTPException):
            s.access(batch, second["ticket"])
        s.action("store-a", batch, "resume")
        resumed = s.claim("machine")
        self.assertNotEqual(resumed["ticket"], second["ticket"])
        self.confirmed.add(s.access(batch, resumed["ticket"])[1]["runId"])
        s.receive("machine", resumed)
        row = s.snapshot("store-a")["batches"][0]
        self.assertEqual((row["status"], row["total"]), ("done", 2))
        self.assertEqual([x["jobId"] for x in row["outcomes"]], ["b", "c"])
        self.assertEqual(self.claimed, ["b", "c"])

    def test_cli_without_draft_pauses_and_explicit_product_blocker_continues(self):
        s = self.service
        batch = s.start("store-a", self.body)
        work = s.claim("machine")
        s.receive("machine", {**work, "reason": "PRODUCT_FAILED"})
        row = s.snapshot("store-a")["batches"][0]
        self.assertEqual((row["status"], row["current"], row["reason"]), ("paused", "b", "CLI_NO_DRAFT"))
        s.action("store-a", batch, "resume")
        work = s.claim("machine")
        s.record_blocker(batch, work["ticket"], "PRODUCT_IDENTITY_AMBIGUOUS")
        s.receive("machine", {**work, "reason": "PRODUCT_FAILED"})
        next_job = s.claim("machine")
        self.assertEqual(next_job["jobId"], "c")
        self.assertEqual(s.snapshot("store-a")["batches"][0]["outcomes"][0]["reason"], "PRODUCT_IDENTITY_AMBIGUOUS")

    def test_permission_is_bound_to_approved_machine_identity(self):
        self.service.start("store-a", self.body)
        self.service.online["machine"]["key"] = "replacement"
        self.assertIsNone(self.service.claim("machine"))
        self.assertFalse(self.service.snapshot("store-a")["machines"][0]["enabled"])
        self.assertEqual(self.claimed, [])

    def test_selected_jobs_are_scoped_ordered_and_retried_individually(self):
        from engine.distributed.seo_cli_routes import SelectedJob
        self.body.mode = "selected"
        self.body.jobs = [SelectedJob(id="c", mode="attention"), SelectedJob(id="b", mode="waiting")]
        def candidates(route, store, *args, **kwargs):
            self.assertEqual(store, "store-a")
            if route == "cli-retry":
                self.assertEqual(args[0]["jobId"], "c")
                return {}
            return {"jobIds": ["a", "b"] if kwargs["mode"] == "waiting" else ["c", "d"]}
        self.service.gateway.admin.side_effect = candidates
        batch = self.service.start("store-a", self.body)
        self.assertEqual(self.service.start("store-a", self.body), batch)
        self.assertEqual(self.service.snapshot("other")["machines"][0]["busyStore"], "store-a")
        for job in ("c", "b"):
            work = self.service.claim("machine")
            self.assertEqual(work["jobId"], job)
            self.confirmed.add(self.service.access(batch, work["ticket"])[1]["runId"])
            self.service.receive("machine", work)
        self.assertEqual(self.claimed, ["c", "b"])
        self.assertEqual(sum(call.args[0] == "cli-retry" for call in self.service.gateway.admin.call_args_list), 1)

    def test_changed_selection_creates_no_batch(self):
        from engine.distributed.seo_cli_routes import SelectedJob
        self.body.mode = "selected"
        self.body.jobs = [SelectedJob(id="b", mode="waiting"), SelectedJob(id="gone", mode="waiting")]
        with self.assertRaises(HTTPException):
            self.service.start("store-a", self.body)
        self.assertEqual(self.service.snapshot("store-a")["batches"], [])

    def test_selected_request_never_falls_back_to_all(self):
        from engine.distributed.seo_cli_routes import BatchRequest
        from pydantic import ValidationError
        for extra in ({"mode": "selected"}, {"mode": "selected", "jobs": []},
                      {"mode": "waiting", "jobs": [{"id": "b", "mode": "waiting"}]},
                      {"mode": "selected", "jobs": [{"id": "b", "mode": "waiting"}] * 2}):
            with self.assertRaises(ValidationError):
                BatchRequest(**{**vars(self.body), **extra})


class BatchTests(unittest.TestCase):
    def test_packaged_prompt_loads_from_bundle_even_when_installed_at_drive_root(self):
        import tempfile
        from pathlib import Path
        from engine.distributed import seo_cli_runner as runner

        with tempfile.TemporaryDirectory() as directory:
            bundle = Path(directory)
            module = Path(directory).anchor + "FFP/_internal/engine/distributed/seo_cli_runner.py"
            with patch.object(runner, "__file__", module), patch.object(runner.sys, "frozen", True, create=True), \
                    patch.object(runner.sys, "_MEIPASS", directory, create=True):
                (bundle / "SKILL.md").write_text("For each claim: Fixture instructions. The helper heartbeats", encoding="utf-8")
                self.assertIn("Fixture instructions.", runner.prompt_for("job-1", True))
                (bundle / "SKILL.md").unlink()
                with self.assertRaisesRegex(runner.CliError, "CLI_PROMPT_UNAVAILABLE"):
                    runner.prompt_for("job-2", True)

    def test_fences_tools_and_binds_image_to_current_job(self):
        calls = []
        gateway = SimpleNamespace(rpc=lambda *args: calls.append(args) or {"result": {"content": [{"type": "image"}]}})
        lease = {"jobId": "chosen"}
        def call(name):
            return scoped_rpc(gateway, "token", lease, {"id": 1, "method": "tools/call",
                "params": {"name": name, "arguments": {"lease": {"jobId": "other"}}}})
        self.assertIn("error", call("queue_claim_next"))
        self.assertEqual(call("job_get_image")["result"]["content"][0]["type"], "image")
        self.assertEqual(calls[0][2]["arguments"]["lease"], lease)

    def test_machine_failure_preserves_cursor_product_failure_advances(self):
        batch = SimpleNamespace(state={"jobIds": ["b", "a"], "cursor": 0, "outcomes": []}, status="running", active_agent="machine")
        apply_outcome(batch, "pause", "CLI_QUOTA")
        self.assertEqual((batch.status, batch.state["cursor"]), ("paused", 0))
        apply_outcome(batch, "failed", "VALIDATION_FAILED")
        self.assertEqual((batch.status, batch.state["cursor"]), ("queued", 1))
        apply_outcome(batch, "delivered", "")
        self.assertEqual((batch.status, batch.active_agent), ("done", None))

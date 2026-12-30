import os
import tempfile
import threading
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import sessionmaker
from fastapi import HTTPException
from engine.distributed.seo_cli_batch import SeoCli
from engine.distributed.seo_cli_models import SeoCliGrant, SeoCliBatch, SeoCliReservation, SeoCliCredential
from types import SimpleNamespace
from engine.distributed.seo_cli_gateway import GatewayError, scoped_rpc
from engine.distributed.seo_cli_batch import apply_outcome


class ConcurrentReservationsTests(unittest.TestCase):
    def test_independent_coordinators_split_the_last_hundred_without_overbooking(self):
        from engine.distributed.seo_cli_routes import BatchRequest
        with tempfile.TemporaryDirectory() as directory:
            test_url = os.getenv("CRAWLER_TEST_DATABASE_URL")
            engine = create_engine(test_url or f"sqlite:///{Path(directory) / 'queue.db'}")
            schema = "seo_alloc_" + uuid.uuid4().hex
            try:
                if test_url:
                    self.assertEqual(make_url(test_url).get_backend_name(), "postgresql")
                    with engine.begin() as db:
                        db.execute(text(f"CREATE SCHEMA {schema}"))
                    target = create_engine(make_url(test_url).update_query_dict({"options": "-csearch_path=" + schema}))
                else:
                    target = engine
                try:
                    for table in (SeoCliGrant, SeoCliBatch, SeoCliReservation, SeoCliCredential):
                        table.__table__.create(target)
                    sessions = sessionmaker(target)
                    jobs = [f"job-{i:03}" for i in range(100)]
                    barrier = threading.Barrier(2)
                    def assign(runner):
                        service = SeoCli(sessions)
                        agent = "machine-" + runner
                        service.online[agent] = {"key": agent, "models": {runner: ["model"]}, "efforts": {}}
                        with sessions.begin() as db:
                            db.add(SeoCliGrant(agent=agent, public_key=agent, protected_token="test", token_id=agent, issued_store="test"))
                        service.gateway.admin = Mock(return_value={"jobIds": jobs})
                        request = BatchRequest(agent=agent, runner=runner, model="model", requestId=uuid.uuid4(), mode="waiting", quantity=80)
                        barrier.wait(timeout=10)
                        batch = service.start("test", request)
                        with sessions() as db:
                            return db.get(SeoCliBatch, batch).state["jobIds"]
                    with ThreadPoolExecutor(2) as executor:
                        first, second = executor.map(assign, ["codex", "agy"])
                    self.assertCountEqual([len(first), len(second)], [80, 20])
                    self.assertCountEqual(first + second, jobs)
                finally:
                    target.dispose()
                    if test_url:
                        with engine.begin() as db:
                            db.execute(text(f"DROP SCHEMA {schema} CASCADE"))
            finally:
                engine.dispose()


class DurableBatchTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        for table in (SeoCliGrant, SeoCliBatch, SeoCliReservation, SeoCliCredential):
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
        self.product_status = {}
        self.service.gateway.admin = Mock(side_effect=self.admin)
        self.service.gateway.tool = Mock(side_effect=self.tool)
        self.service.grant("store-a", "machine")
        self.body = SimpleNamespace(agent="machine", runner="codex", model="test-model", effort="low", query="",
                                    jobId="", mode="waiting", quantity=None, requestId=uuid.uuid4())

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
            return self.product_status.get(args["jobId"], {"status": "IN_PROGRESS", "repairCount": 0})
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

    def test_progress_shows_the_design_asin_and_keeps_the_split_label(self):
        self.product_status["b"] = {"status": "IN_PROGRESS", "repairCount": 0,
                                    "sourceIdentity": "amazon:B0PARENT01:color:red", "sourceAsin": "B0CHILD001"}
        self.service.start("store-a", self.body)
        work = self.service.claim("machine")
        self.assertEqual(work["productLabel"], "amazon:B0CHILD001:color:red")
        self.assertEqual(self.service.snapshot("store-a")["batches"][0]["productLabel"], work["productLabel"])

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

    def test_recorded_blocker_wins_over_agent_login_error_then_real_login_error_pauses_next_job(self):
        s = self.service
        batch = s.start("store-a", self.body)
        first = s.claim("machine")
        s.record_blocker(batch, first["ticket"], "PRODUCT_IDENTITY_AMBIGUOUS")
        reply = {**first, "reason": "CLI_AUTH"}
        s.receive("machine", reply)
        s.receive("machine", reply)
        row = s.snapshot("store-a")["batches"][0]
        self.assertEqual((row["status"], row["current"]), ("queued", "c"))
        self.assertEqual(row["outcomes"], [{"jobId": "b", "status": "failed", "reason": "PRODUCT_IDENTITY_AMBIGUOUS"}])
        second = s.claim("machine")
        s.receive("machine", reply)
        s.receive("machine", {**second, "reason": "CLI_AUTH"})
        row = s.snapshot("store-a")["batches"][0]
        self.assertEqual((row["status"], row["current"], row["reason"]), ("paused", "c", "CLI_AUTH"))
        self.assertEqual([c.kwargs["lease"]["jobId"] for c in s.gateway.tool.call_args_list
                          if c.args[1] == "job_report_failure"], ["b"])
        with s.sessions() as db:
            self.assertIsNone(db.get(SeoCliReservation, ("store-a", "b")))
            self.assertIsNotNone(db.get(SeoCliReservation, ("store-a", "c")))

    def test_submission_and_delivery_take_priority_over_a_stored_blocker_and_a_machine_error(self):
        s = self.service
        batch = s.start("store-a", self.body)
        work = s.claim("machine")
        lease = s.access(batch, work["ticket"])[1]
        s.record_blocker(batch, work["ticket"], "IMAGE_UNUSABLE")
        self.product_status["b"] = {"status": "VALIDATING"}
        s.receive("machine", {**work, "reason": "CLI_AUTH"})
        row = s.snapshot("store-a")["batches"][0]
        self.assertEqual((row["reason"], row["autoResume"], row["outcomes"]), ("CHECK_DELIVERY", True, []))
        s.action("store-a", batch, "resume")
        self.product_status["b"] = {"status": "REVIEW_READY"}
        self.assertIsNone(s.claim("machine"))
        self.confirmed.add(lease["runId"])
        s.action("store-a", batch, "resume")
        self.assertIsNone(s.claim("machine"))
        self.assertEqual(s.snapshot("store-a")["batches"][0]["outcomes"], [{"jobId": "b", "status": "delivered", "reason": ""}])
        self.assertNotIn("job_report_failure", [c.args[1] for c in s.gateway.tool.call_args_list])

    def test_resuming_legacy_login_pause_reclaims_expired_lease_and_settles_blocker_before_dispatch(self):
        s = self.service
        batch = s.start("store-a", self.body)
        work = s.claim("machine")
        old_lease = s.access(batch, work["ticket"])[1]
        s.record_blocker(batch, work["ticket"], "PRODUCT_IDENTITY_AMBIGUOUS")
        with s.sessions.begin() as db:
            apply_outcome(db.get(SeoCliBatch, batch), "pause", "CLI_AUTH")

        def gateway(token, name, **args):
            if name == "queue_heartbeat" and args["lease"] == old_lease:
                raise GatewayError("STALE_LEASE")
            return self.tool(token, name, **args)
        s.gateway.tool.side_effect = gateway
        s.gateway.admin.side_effect = lambda route, store, **kw: (
            {"state": "READY", "runId": old_lease["runId"]} if route == "cli-job-state" else self.admin(route, store, **kw))
        s.action("store-a", batch, "resume")
        self.assertIsNone(s.claim("machine"))
        failure, = [c.kwargs for c in s.gateway.tool.call_args_list if c.args[1] == "job_report_failure"]
        self.assertNotEqual(failure["lease"]["leaseId"], old_lease["leaseId"])
        self.assertEqual(failure["code"], "PRODUCT_IDENTITY_AMBIGUOUS")
        self.assertEqual(s.claim("machine")["jobId"], "c")

    def test_exhausted_repairs_are_per_product_and_quota_still_pauses_a_repairable_job(self):
        s = self.service
        batch = s.start("store-a", self.body)
        first = s.claim("machine")
        self.product_status["b"] = {"status": "NEEDS_CHANGES", "repairCount": 2}
        s.receive("machine", {**first, "reason": "CLI_QUOTA"})
        row = s.snapshot("store-a")["batches"][0]
        self.assertEqual(row["outcomes"], [{"jobId": "b", "status": "failed", "reason": "VALIDATION_REPAIR_EXHAUSTED"}])
        second = s.claim("machine")
        self.product_status["c"] = {"status": "NEEDS_CHANGES", "repairCount": 1}
        s.receive("machine", {**second, "reason": "CLI_QUOTA"})
        row = s.snapshot("store-a")["batches"][0]
        self.assertEqual((row["status"], row["current"], row["reason"]), ("paused", "c", "CLI_QUOTA"))

    def test_recover_profile_failure_preserves_reason_and_continues(self):
        s = self.service
        batch = s.start("store-a", self.body)
        work = s.claim("machine")
        lease = s.access(batch, work["ticket"])[1]
        s.receive("machine", {**work, "reason": "LEASE_RECOVERY_PENDING"})
        def gateway(token, name, **args):
            if name == "queue_heartbeat":
                raise GatewayError("STALE_LEASE")
            return self.tool(token, name, **args)
        s.gateway.tool.side_effect = gateway
        s.gateway.admin.side_effect = lambda route, store, **kw: (
            {"state": "BLOCKED", "runId": lease["runId"], "errorCode": "PROFILE_PERSONALIZATION_CONFLICT"}
            if route == "cli-job-state" else self.admin(route, store, **kw))
        with patch("engine.distributed.seo_cli_batch.time.time", return_value=9999999999):
            self.assertIsNone(s.claim("machine"))
        self.assertEqual(s.snapshot("store-a")["batches"][0]["outcomes"][0]["reason"], "PROFILE_PERSONALIZATION_CONFLICT")
        self.assertEqual(s.claim("machine")["jobId"], "c")

    def test_lost_failure_response_recovers_terminal_job_once_without_dispatching_it_again(self):
        s = self.service
        batch = s.start("store-a", self.body)
        work = s.claim("machine")
        lease = s.access(batch, work["ticket"])[1]
        s.record_blocker(batch, work["ticket"], "IMAGE_UNUSABLE")
        def gateway(token, name, **args):
            if name == "job_report_failure":
                raise GatewayError("GATEWAY_UNAVAILABLE")
            if name == "queue_heartbeat":
                raise GatewayError("STALE_LEASE")
            return self.tool(token, name, **args)
        s.gateway.tool.side_effect = gateway
        s.gateway.admin.side_effect = lambda route, store, **kw: (
            {"state": "BLOCKED", "runId": lease["runId"]} if route == "cli-job-state" else self.admin(route, store, **kw))
        s.receive("machine", {**work, "reason": "CLI_AUTH"})
        row = s.snapshot("store-a")["batches"][0]
        self.assertTrue(row["autoResume"])
        self.assertIsNone(s.claim("machine"))
        with patch("engine.distributed.seo_cli_batch.time.time", return_value=9999999999):
            self.assertIsNone(s.claim("machine"))
        s.receive("machine", work)
        self.assertEqual(s.snapshot("store-a")["batches"][0]["outcomes"], [{"jobId": "b", "status": "failed", "reason": "IMAGE_UNUSABLE"}])
        self.assertEqual(s.claim("machine")["jobId"], "c")
        self.assertEqual(self.claimed, ["b", "c"])

    def test_classification_blocker_forwards_only_this_products_collection_ids(self):
        s = self.service
        batch = s.start("store-a", self.body)
        work = s.claim("machine")
        ids = ["gid://shopify/Collection/11", "gid://shopify/Collection/12"]
        with self.assertRaises(HTTPException):
            s.record_blocker(batch, work["ticket"], "CLASSIFICATION_AMBIGUOUS", ["wrong id"])
        with self.assertRaises(HTTPException):
            s.record_blocker(batch, work["ticket"], "CLASSIFICATION_AMBIGUOUS", [ids[0], ids[0]])
        with self.assertRaises(HTTPException):
            s.record_blocker(batch, work["ticket"], "IMAGE_UNUSABLE", ids)
        s.record_blocker(batch, work["ticket"], "CLASSIFICATION_AMBIGUOUS", ids)
        s.receive("machine", {**work, "reason": "PRODUCT_FAILED"})
        failures = [call.kwargs for call in s.gateway.tool.call_args_list if call.args[1] == "job_report_failure"]
        self.assertEqual(failures[0]["collectionIds"], ids)
        self.assertEqual(failures[0]["code"], "CLASSIFICATION_AMBIGUOUS")
        second = s.claim("machine")
        self.assertNotEqual(second["jobId"], work["jobId"])
        s.record_blocker(batch, second["ticket"], "IMAGE_UNUSABLE")
        s.receive("machine", {**second, "reason": "PRODUCT_FAILED"})
        failures = [call.kwargs for call in s.gateway.tool.call_args_list if call.args[1] == "job_report_failure"]
        self.assertEqual(len(failures), 2)
        self.assertNotIn("collectionIds", failures[1])

    def test_only_saved_work_resets_continuations_and_reconnect_keeps_the_budget(self):
        s = self.service
        batch = s.start("store-a", self.body)
        work = s.claim("machine")
        def observed(marker, turn=None):
            return s.turn_progress(batch, work["ticket"], {"checkpoint": marker, "status": "IN_PROGRESS"}, turn)["canContinue"]
        self.assertTrue(observed("analysis"))
        self.assertTrue(observed("analysis", "initial"))
        self.assertTrue(observed("analysis", "continuation-one"))
        self.assertTrue(observed("analysis", "continuation-one"))
        self.assertTrue(observed("keywords", "advanced"))
        self.assertTrue(observed("keywords", "stalled"))
        s.disconnected("machine")
        work = s.claim("machine")
        self.assertTrue(observed("keywords"))
        self.assertFalse(observed("keywords", "still-stalled"))
        s.receive("machine", {**work, "reason": "CLI_NO_PROGRESS"})
        self.assertEqual(s.activity(batch)["reason"], "CLI_NO_PROGRESS")
        s.action("store-a", batch, "resume")
        work = s.claim("machine")
        self.assertTrue(work.get("resetConversation"))
        self.assertTrue(observed("keywords"))
        s.disconnected("machine")
        work = s.claim("machine")
        self.assertFalse(work.get("resetConversation"))

    def test_mcp_error_extraction_and_recording_on_batch(self):
        from engine.distributed.seo_cli_gateway import extract_mcp_error
        from engine.distributed.seo_cli_models import SeoCliBatch
        self.assertIsNone(extract_mcp_error({"jsonrpc": "2.0", "id": 1, "result": {"content": [{"type": "text", "text": "{}"}]}}))
        self.assertEqual(
            extract_mcp_error({"jsonrpc": "2.0", "id": 1, "error": {"code": -32602, "message": "Invalid input"}}),
            ("-32602", "Invalid input"),
        )
        self.assertEqual(
            extract_mcp_error({"jsonrpc": "2.0", "id": 1, "result": {"isError": True, "content": [
                {"type": "text", "text": '{"error":{"code":"CLASSIFICATION_RULES_NOT_MET","reasons":["Collection Gifts failed"]}}'}
            ]}}),
            ("CLASSIFICATION_RULES_NOT_MET", "Collection Gifts failed"),
        )
        s = self.service
        batch = s.start("store-a", self.body)
        work = s.claim("machine")
        s.record_tool_error(batch, work["ticket"], "job_submit_draft", "CLASSIFICATION_RULES_NOT_MET", "Collection Gifts failed")
        with s.sessions() as db:
            saved = db.get(SeoCliBatch, batch).state.get("lastToolError")
        self.assertEqual((saved["tool"], saved["code"], saved["summary"]),
                         ("job_submit_draft", "CLASSIFICATION_RULES_NOT_MET", "Collection Gifts failed"))

    def test_keyword_blocker_requires_a_real_rejection_on_this_product(self):
        s = self.service
        batch = s.start("store-a", self.body)
        ticket = s.claim("machine")["ticket"]
        with self.assertRaises(HTTPException) as caught:
            s.record_blocker(batch, ticket, "KEYWORD_CONFLICT")
        self.assertEqual(caught.exception.status_code, 422)
        with s.sessions() as db:
            self.assertFalse(db.get(SeoCliBatch, batch).state.get("blocker"))
        s.record_tool_error(batch, ticket, "job_submit_draft", "KEYWORD_CONFLICT", "Policy violation")
        s.record_blocker(batch, ticket, "KEYWORD_CONFLICT")
        with s.sessions() as db:
            self.assertEqual(db.get(SeoCliBatch, batch).state["blocker"], "KEYWORD_CONFLICT")

    def test_keyword_conflict_survives_an_invalid_blocker_until_keywords_are_saved(self):
        from engine.distributed.seo_cli_gateway import extract_mcp_error

        error_code, summary = extract_mcp_error({"result": {"isError": True, "content": [
            {"type": "text", "text": '{"error":{"code":"KEYWORD_CONFLICT","rejectedKeywords":["floral blanket","https://private.test/"]}}'}
        ]}})
        self.assertEqual(error_code, "KEYWORD_CONFLICT")
        self.assertEqual(summary, "Từ khóa bị từ chối: floral blanket")
        s = self.service
        batch = s.start("store-a", self.body)
        work = s.claim("machine")
        ticket = work["ticket"]
        s.record_tool_error(batch, ticket, "job_choose_keywords", error_code, summary)
        s.record_tool_error(batch, ticket, "job_report_blocker", "INVALID_BLOCKER", "Unrecognized code")
        with s.sessions() as db:
            self.assertEqual(db.get(SeoCliBatch, batch).state["lastToolError"]["code"], "KEYWORD_CONFLICT")
        s.record_tool_activity(batch, ticket, "job_choose_keywords")
        with s.sessions() as db:
            self.assertNotIn("lastToolError", db.get(SeoCliBatch, batch).state)

    def test_distinct_product_errors_continue_without_tripping_the_system_limit(self):
        s = self.service
        self.service.gateway.admin.side_effect = None
        self.service.gateway.admin.return_value = {"jobIds": ["p1", "p2", "p3", "p4"]}
        batch = s.start("store-a", self.body)

        # Product 1: MCP active + PRODUCT_IDENTITY_AMBIGUOUS -> fails ONLY p1, batch keeps running to p2
        w1 = s.claim("machine")
        self.assertEqual(w1["jobId"], "p1")
        s.record_tool_error(batch, w1["ticket"], "job_save_analysis", "PRODUCT_IDENTITY_AMBIGUOUS", "Tote bag")
        s.receive("machine", {**w1, "reason": "CLI_NO_PROGRESS"})
        snap1 = s.snapshot("store-a")["batches"][0]
        self.assertEqual(snap1["status"], "queued")
        self.assertEqual(snap1["outcomes"][0]["jobId"], "p1")
        self.assertEqual(snap1["outcomes"][0]["status"], "failed")
        self.assertEqual(snap1["outcomes"][0]["reason"], "PRODUCT_IDENTITY_AMBIGUOUS")
        self.assertIn("Tote bag", snap1["outcomes"][0]["detail"])

        # Product 2: MCP active + CLASSIFICATION_RULES_NOT_MET (requires collectionIds if sent directly) -> reports CLI_NO_PROGRESS safely and advances to p3
        w2 = s.claim("machine")
        self.assertEqual(w2["jobId"], "p2")
        s.record_tool_error(batch, w2["ticket"], "job_submit_draft", "CLASSIFICATION_RULES_NOT_MET", "Missing tag")
        s.receive("machine", {**w2, "reason": "CLI_NO_PROGRESS"})
        snap2 = s.snapshot("store-a")["batches"][0]
        self.assertEqual(snap2["status"], "queued")
        self.assertEqual(snap2["outcomes"][1]["jobId"], "p2")
        self.assertEqual(snap2["outcomes"][1]["reason"], "CLI_NO_PROGRESS")
        self.assertIn("CLASSIFICATION_RULES_NOT_MET", snap2["outcomes"][1]["detail"])

        # Three unrelated product issues must not stop the batch.
        w3 = s.claim("machine")
        self.assertEqual(w3["jobId"], "p3")
        s.record_tool_error(batch, w3["ticket"], "job_submit_draft", "PREAUREUM_OPTIONAL_WALLET_CONTENT", "draft.intro")
        s.receive("machine", {**w3, "reason": "CLI_NO_PROGRESS"})
        snap3 = s.snapshot("store-a")["batches"][0]
        self.assertEqual(snap3["status"], "queued")
        self.assertEqual(snap3["current"], "p4")
        self.assertEqual(len(snap3["outcomes"]), 3)

    def test_repeated_schema_failure_pauses_third_product_and_resume_resets_budget(self):
        s = self.service
        self.jobs[:] = ["p1", "p2", "p3", "p4"]
        batch = s.start("store-a", self.body)
        for name in self.jobs[:3]:
            work = s.claim("machine")
            self.assertEqual(work["jobId"], name)
            for i in range(3):
                s.record_tool_error(batch, work["ticket"], "job_analyze_and_research", "MCP_INVALID_ARGUMENTS",
                                    "analysis.sceneContext")
                self.assertEqual(s.repair_exhausted(batch, work["ticket"]), i == 2)
            s.receive("machine", {**work, "reason": "CLI_NO_PROGRESS"})
        row = s.snapshot("store-a")["batches"][0]
        self.assertEqual((row["status"], row["reason"], row["current"]), ("paused", "CLI_REPEATED_SCHEMA_ERROR", "p3"))
        self.assertEqual(len(row["outcomes"]), 2)

        # Operator resumes -> resets consecutive counter and conversation
        s.action("store-a", batch, "resume")
        w3_retry = s.claim("machine")
        self.assertEqual(w3_retry["jobId"], "p3")
        self.assertTrue(w3_retry.get("resetConversation"))
        self.assertFalse(s.repair_exhausted(batch, w3_retry["ticket"]))

    def test_progress_retries_are_ticket_scoped_and_resolved_tool_errors_are_removed(self):
        s = self.service
        batch = s.start("store-a", self.body)
        w = s.claim("machine")
        def snapshot():
            return s.snapshot("store-a")["batches"][0]
        s.record_progress_retry(batch, "stale", 1)
        self.assertFalse(snapshot().get("progressRetry"))
        s.record_progress_retry(batch, w["ticket"], 2)
        self.assertEqual(snapshot()["progressRetry"], 2)
        s.record_progress_retry(batch, w["ticket"], 0)
        for code in ("MCP_INVALID_ARGUMENTS", "TOOL_ERROR", "INVALID_ANALYSIS"):
            s.record_tool_error(batch, w["ticket"], "job_analyze_and_research", code, "sceneContext")
            s.record_tool_activity(batch, w["ticket"], "job_begin")
            self.assertTrue(snapshot()["lastToolError"])
            s.record_tool_activity(batch, w["ticket"], "job_analyze_and_research")
            self.assertIsNone(snapshot()["lastToolError"])
        s.receive("machine", {**w, "reason": "LEASE_RECOVERY_PENDING"})
        self.assertTrue(snapshot()["autoResume"])
        self.assertEqual(snapshot()["outcomes"], [])
        self.assertFalse(snapshot().get("progressRetry"))

    def test_only_repeat_system_faults_stop_a_batch_and_known_blockers_still_advance(self):
        self.jobs[:] = [str(i) for i in range(11)]
        s = self.service
        batch = s.start("store-a", self.body)
        for i in range(10):
            w = s.claim("machine")
            s.record_tool_error(batch, w["ticket"], "job_submit_draft", "CLASSIFICATION_RULES_NOT_MET", "Missing tag")
            s.receive("machine", {**w, "reason": "CLI_NO_PROGRESS"})
        self.assertEqual(s.claim("machine")["jobId"], "10")

    def test_repeated_receipt_outages_never_dispatch_the_product_again(self):
        s = self.service
        self.product_status["b"] = {"status": "IN_PROGRESS", "sourceIdentity": "etsy:123456789"}
        batch = s.start("store-a", self.body)
        w = s.claim("machine")
        s.record_tool_error(batch, w["ticket"], "job_analyze_and_research", "MCP_INVALID_ARGUMENTS", "sceneContext")
        def unavailable(token, name, **args):
            if name == "job_report_failure":
                raise GatewayError("GATEWAY_UNAVAILABLE")
            return self.tool(token, name, **args)
        s.gateway.tool.side_effect = unavailable
        with patch("engine.distributed.seo_cli_batch.time.time", return_value=2000000000) as clock:
            s.receive("machine", {**w, "reason": "CLI_NO_PROGRESS"})
            for retry in (1, 2):
                self.assertEqual(s.snapshot("store-a")["batches"][0]["progressRetry"], retry)
                clock.return_value += 100
                if retry == 2:
                    s.gateway.tool.side_effect = self.tool
                self.assertIsNone(s.claim("machine"))
        outcome = s.snapshot("store-a")["batches"][0]["outcomes"][0]
        self.assertEqual((outcome["reason"], outcome.get("productLabel")), ("MCP_INVALID_ARGUMENTS", "etsy:123456789"))
        self.assertEqual(s.claim("machine")["jobId"], "c")
        self.assertEqual(self.claimed, ["b", "c"])

    def test_outage_is_bounded_and_preserves_the_current_product(self):
        s = self.service
        batch = s.start("store-a", self.body)
        w = s.claim("machine")
        s.record_tool_error(batch, w["ticket"], "job_analyze_and_research", "INVALID_ANALYSIS", "missing evidence")
        s.gateway.tool.side_effect = GatewayError("GATEWAY_UNAVAILABLE")
        with patch("engine.distributed.seo_cli_batch.time.time", return_value=2000000000) as clock:
            s.receive("machine", {**w, "reason": "CLI_NO_PROGRESS"})
            for retry in (1, 2, 3):
                self.assertEqual(s.snapshot("store-a")["batches"][0]["progressRetry"], retry)
                clock.return_value += 100
                self.assertIsNone(s.claim("machine"))
        snap = s.snapshot("store-a")["batches"][0]
        self.assertEqual((snap["reason"], snap["current"], snap["outcomes"], snap["autoResume"]),
                         ("CLI_PROGRESS_UNAVAILABLE", "b", [], False))
        s.gateway.tool.side_effect = self.tool
        s.action("store-a", batch, "resume")
        self.assertIsNone(s.claim("machine"))
        self.assertEqual(s.snapshot("store-a")["batches"][0]["outcomes"][0]["reason"], "INVALID_ANALYSIS")
        self.assertEqual(s.claim("machine")["jobId"], "c")

    def test_empty_checkpoint_digest_or_machine_error_is_not_a_failed_product(self):
        s = self.service
        self.product_status["b"] = {"status": "IN_PROGRESS", "checkpoint": "digest", "hasCheckpoint": False}
        batch = s.start("store-a", self.body)
        w = s.claim("machine")
        self.assertIsNone(s.turn_progress(batch, w["ticket"], self.product_status["b"])["checkpoint"])
        s.receive("machine", {**w, "reason": "CLI_NO_PROGRESS"})
        self.assertEqual(s.snapshot("store-a")["batches"][0]["outcomes"], [])
        s.action("store-a", batch, "resume")
        w = s.claim("machine")
        s.record_tool_error(batch, w["ticket"], "job_begin", "STALE_LEASE", "expired")
        s.receive("machine", {**w, "reason": "CLI_NO_PROGRESS"})
        snap = s.snapshot("store-a")["batches"][0]
        self.assertEqual((snap["reason"], snap["outcomes"]), ("LEASE_RECOVERY_PENDING", []))

    def test_missing_progress_response_does_not_consume_another_job_or_repeat_delivery(self):
        s = self.service
        batch = s.start("store-a", self.body)
        w = s.claim("machine")
        self.confirmed.add(s.access(batch, w["ticket"])[1]["runId"])
        s.receive("machine", {**w, "reason": "CLI_PROGRESS_UNAVAILABLE"})
        self.assertEqual(s.claim("machine")["jobId"], "c")
        self.assertEqual(self.claimed, ["b", "c"])

    def test_no_progress_without_mcp_tool_calls_pauses_immediately_and_preserves_diagnostic(self):
        s = self.service
        self.service.gateway.admin.side_effect = None
        self.service.gateway.admin.return_value = {"jobIds": ["p1", "p2"]}
        batch = s.start("store-a", self.body)
        w1 = s.claim("machine")
        self.assertEqual(w1["jobId"], "p1")
        # No tools/call succeeded or failed -> machine-level failure must pause on p1 without failing p1
        s.receive("machine", {**w1, "reason": "CLI_NO_PROGRESS", "diagnostic": "Model quota exhausted for gemini-4-hydrogen-medium"})
        snap = s.snapshot("store-a")["batches"][0]
        self.assertEqual(snap["status"], "paused")
        self.assertEqual(snap["reason"], "CLI_NO_PROGRESS")
        self.assertEqual(snap["current"], "p1")
        self.assertEqual(snap["outcomes"], [])
        self.assertEqual(snap["diagnostic"], "Model quota exhausted for gemini-4-hydrogen-medium")
        # Resume clears stale diagnostic
        s.action("store-a", batch, "resume")
        resumed = s.snapshot("store-a")["batches"][0]
        self.assertEqual(resumed["diagnostic"], "")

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

    def configure_dual_agent(self, slots=2, dual=True, parallel_discovery=False, seo_default="codex"):
        from engine.distributed.coordinator_models import ClientRecord, CrawlJob, CrawlTask
        from engine.distributed.global_admission_gate import GlobalAdmissionGate
        from engine.distributed.discovery_models import DiscoveryRun
        with self.service.sessions.begin() as db:
            for model in (ClientRecord, CrawlJob, CrawlTask, GlobalAdmissionGate, DiscoveryRun):
                model.__table__.create(db.connection())
            db.add(ClientRecord(id="machine", display_name="Test", status="online", max_concurrent_inputs=slots))
            db.add(GlobalAdmissionGate(id="crawler", state="OPEN"))
        self.service.fleet.report("machine", "Test", {"version": 1, "maxSeoRunners": 2 if dual else 1,
            "parallelDiscovery": parallel_discovery, "seoDefault": seo_default,
            "runners": {r: {"model": "local-" + r, "effort": "low", "discovery": "", "seo": ""}
                        for r in ("codex", "agy")}}, slots, True)

    def test_parallel_discovery_runs_alongside_same_runner_seo_and_respects_total_slots(self):
        from engine.distributed.cli_fleet import cli_slot_count
        from engine.distributed.coordinator_models import CrawlTask
        from engine.distributed.discovery_models import DiscoveryRun
        self.configure_dual_agent(slots=3, dual=True, parallel_discovery=True, seo_default="agy")
        self.body.runner = "agy"
        self.service.start("store-a", self.body)
        supports = lambda _agent, _runner, _model, _effort: True
        with self.service.sessions() as db:
            machines = self.service.fleet.discovery_machines(db, supports)
            self.assertEqual(machines[0]["runner"], "agy")
            self.assertEqual(machines[0]["reason"], "")
            self.assertEqual([(l["runner"], l["reason"]) for l in machines[0]["lanes"]], [("agy", ""), ("codex", "")])
            chosen, execution = self.service.fleet.choose(db, "discovery", agent="machine", runner="agy")
            self.assertEqual((chosen, execution["runner"]), ("machine", "agy"))
        with self.service.sessions.begin() as db:
            db.add(DiscoveryRun(id="discover-1", store="store-a", agent="machine", status="running", created=1,
                   lease="fixture", state={"runner": "agy"}))
        with self.service.sessions() as db:
            self.assertEqual(cli_slot_count(db, "machine"), 2)
            # Only 1 discovery run allowed per machine because discovery shares the browser profile.
            busy_machines = self.service.fleet.discovery_machines(db, supports)
            self.assertTrue(all(l["reason"] == "Máy đang xử lý tác vụ tìm ASIN." for l in busy_machines[0]["lanes"]))
            with self.assertRaises(HTTPException) as duplicate_discovery:
                self.service.fleet.choose(db, "discovery", agent="machine", runner="codex")
            self.assertIn("Máy đang xử lý tác vụ tìm ASIN.", duplicate_discovery.exception.detail)
        # Fill the 3rd slot with a crawl task -> 0 slots remain for Codex SEO.
        with self.service.sessions.begin() as db:
            db.add(CrawlTask(id="crawl-1", job_id="fixture", ordinal=1, source="asin", canonical_url="fixture",
                             status="running", assigned_client_id="machine"))
        self.body.runner, self.body.requestId = "codex", uuid.uuid4()
        with self.assertRaises(HTTPException) as full:
            self.service.start("store-a", self.body)
        self.assertIn("Máy đã dùng hết số tác vụ đồng thời.", full.exception.detail)

    def test_paused_seo_batch_never_blocks_discovery_even_on_single_slot_agent(self):
        from engine.distributed.cli_fleet import cli_slot_count
        self.configure_dual_agent(slots=1, dual=False, parallel_discovery=False, seo_default="agy")
        self.body.runner = "agy"
        batch = self.service.start("store-a", self.body)
        supports = lambda _agent, _runner, _model, _effort: True
        with self.service.sessions() as db:
            self.assertEqual(self.service.fleet.discovery_machines(db, supports)[0]["reason"], "CLI đang có lô SEO.")
        work = self.service.claim("machine")
        self.service.receive("machine", {**work, "reason": "CLI_QUOTA"})
        self.assertEqual(self.service.activity(batch)["status"], "paused")
        with self.service.sessions() as db:
            self.assertEqual(cli_slot_count(db, "machine"), 0)
            ready = self.service.fleet.discovery_machines(db, supports)[0]
            self.assertEqual((ready["runner"], ready["reason"]), ("agy", ""))
            chosen, execution = self.service.fleet.choose(db, "discovery", agent="machine")
            self.assertEqual((chosen, execution["runner"]), ("machine", "agy"))

    def test_one_slot_only_admits_local_default_even_when_both_clis_work(self):
        self.configure_dual_agent(slots=1)
        self.body.runner = "agy"
        with self.assertRaises(HTTPException):
            self.service.start("store-a", self.body)
        self.assertEqual([p["runner"] for p in self.service.snapshot("store-a")["machines"][0]["lanes"]], ["codex"])

    def test_legacy_agent_with_many_crawl_slots_still_accepts_one_cli(self):
        self.configure_dual_agent(slots=4, dual=False)
        self.service.start("store-a", self.body)
        self.body.runner, self.body.requestId = "agy", uuid.uuid4()
        with self.assertRaises(HTTPException):
            self.service.start("store-a", self.body)

    def test_discovery_owns_its_runner_and_shares_capacity_with_crawler(self):
        from engine.distributed.cli_fleet import cli_slot_count
        from engine.distributed.coordinator_models import CrawlTask
        from engine.distributed.discovery_models import DiscoveryRun
        self.configure_dual_agent(slots=3)
        with self.service.sessions.begin() as db:
            db.add(DiscoveryRun(id="discover", store="store-a", agent="machine", status="running", created=1,
                   lease="fixture", state={"runner": "agy"}))
            db.add(CrawlTask(id="crawl", job_id="fixture", ordinal=1, source="asin", canonical_url="fixture",
                             status="running", assigned_client_id="machine"))
        self.body.runner = "agy"
        with self.assertRaises(HTTPException):
            self.service.start("store-a", self.body)
        self.body.runner = "codex"
        self.service.start("store-a", self.body)
        with self.service.sessions() as db:
            self.assertEqual(cli_slot_count(db, "machine"), 2)
        self.assertTrue(all(lane["reason"] for lane in self.service.snapshot("store-a")["machines"][0]["lanes"]))

    def test_quantity_reserves_oldest_free_jobs_and_a_pause_keeps_the_remainder(self):
        from engine.distributed.seo_cli_routes import BatchRequest
        from pydantic import ValidationError
        self.configure_dual_agent()
        self.jobs = [f"job-{i:03}" for i in range(100)]
        self.body.quantity = 30
        first = self.service.start("store-a", self.body)
        self.assertEqual(self.service.start("store-a", self.body), first)
        self.body.quantity = 31
        with self.assertRaises(HTTPException):
            self.service.start("store-a", self.body)
        self.body.runner, self.body.quantity, self.body.requestId = "agy", 50, uuid.uuid4()
        second = self.service.start("store-a", self.body)
        def reservations():
            return {b["id"]: set(b["reservedJobIds"]) for b in self.service.snapshot("store-a")["batches"]}
        self.assertEqual(reservations(), {first: set(self.jobs[:30]), second: set(self.jobs[30:80])})
        self.service.action("store-a", first, "pause")
        self.assertEqual(len(reservations()[first]), 30)
        self.service.action("store-a", second, "stop")
        self.body.requestId, self.body.quantity = uuid.uuid4(), 100
        third = self.service.start("store-a", self.body)
        self.assertEqual(reservations()[third], set(self.jobs[30:]))
        self.assertFalse(reservations()[second])
        for invalid in (0, -1, 2.5, True):
            with self.subTest(invalid=invalid), self.assertRaises(ValidationError):
                BatchRequest(agent="machine", mode="waiting", requestId=uuid.uuid4(), quantity=invalid)
        with self.assertRaises(ValidationError):
            BatchRequest(agent="machine", mode="selected", jobs=[{"id":"a","mode":"waiting"}], requestId=uuid.uuid4(), quantity=2)

    def test_two_runners_reserve_distinct_products_and_keep_separate_store_sessions(self):
        from engine.distributed.seo_cli_routes import SelectedJob
        self.configure_dual_agent()
        def admin(route, store, body=None, **filters):
            if route == "tokens":
                return {"token": body["workerId"], "tokenId": body["workerId"]}
            return {"jobIds": ["b", "c", "d"]}
        self.service.gateway.admin.side_effect = admin
        self.body.mode, self.body.jobs = "selected", [SelectedJob(id="b", mode="waiting")]
        first = self.service.start("store-a", self.body)
        self.body.runner, self.body.requestId = "agy", uuid.uuid4()
        with self.assertRaises(HTTPException) as conflict:
            self.service.start("store-a", self.body)
        self.assertIn("b", conflict.exception.detail)
        self.body.mode, self.body.jobs = "waiting", None
        other = self.service.start("store-a", self.body)
        self.assertEqual(self.service.activity(other)["total"], 2)
        self.service.action("store-a", other, "stop")
        self.body.requestId = uuid.uuid4()
        second = self.service.start("store-b", self.body)
        self.body.requestId = uuid.uuid4()
        with self.assertRaises(HTTPException):
            self.service.start("store-a", self.body)
        def tool(token, name, **args):
            if name == "worker_status":
                return {"storeId": "store-a" if token.endswith("codex") else "store-b"}
            return self.tool("private-token", name, **args)
        self.service.gateway.tool.side_effect = tool
        works = [self.service.claim("machine"), self.service.claim("machine")]
        self.assertEqual({work["id"] for work in works}, {first, second})
        tokens = [self.service.access(w["id"], w["ticket"])[0] for w in works]
        self.assertEqual(len(set(tokens)), 2)
        by_runner = {w["runner"]: w for w in works}
        self.service.receive("machine", {**by_runner["codex"], "reason": "CLI_QUOTA"})
        self.assertEqual(self.service.activity(first)["status"], "paused")
        self.assertEqual(self.service.activity(second)["status"], "running")

    def test_reconnect_after_submission_counts_receipt_once_and_finishes_large_batch(self):
        self.jobs = [f"job-{i}" for i in range(105)]
        s = self.service
        batch = s.start("store-a", self.body)
        first = s.claim("machine")
        self.confirmed.add(s.access(batch, first["ticket"])[1]["runId"])
        s.disconnected("machine")
        self.assertIsNone(s.claim("machine"))
        for i in range(104):
            work = s.claim("machine")
            if i in (12, 65):
                s.record_blocker(batch, work["ticket"], "IMAGE_UNUSABLE")
                s.receive("machine", {**work, "reason": "PRODUCT_FAILED"})
            else:
                self.confirmed.add(s.access(batch, work["ticket"])[1]["runId"])
                s.receive("machine", work)
        s.receive("machine", first)
        self.assertEqual(self.claimed, self.jobs)
        self.assertEqual((s.activity(batch)["status"], s.activity(batch)["processed"]), ("done", 105))
        outcomes = s.snapshot("store-a")["batches"][0]["outcomes"]
        self.assertEqual(sum(o["status"] == "delivered" for o in outcomes), 103)
        self.assertEqual(sum(o["status"] == "failed" for o in outcomes), 2)

    def test_manual_pause_survives_reconnect_and_stop_releases_unprocessed_jobs(self):
        s = self.service
        batch = s.start("store-a", self.body)
        work = s.claim("machine")
        s.action("store-a", batch, "pause")
        s.disconnected("machine")
        self.assertIsNone(s.claim("machine"))
        with self.assertRaises(HTTPException):
            s.access(batch, work["ticket"])
        s.action("store-a", batch, "stop")
        self.body.requestId = uuid.uuid4()
        self.assertEqual(s.activity(s.start("store-a", self.body))["total"], 2)

    def test_offline_time_does_not_consume_the_product_deadline(self):
        s = self.service
        with patch("engine.distributed.seo_cli_batch.time.time", return_value=10000):
            batch = s.start("store-a", self.body)
            first = s.claim("machine")
        with patch("engine.distributed.seo_cli_batch.time.time", return_value=10600):
            s.disconnected("machine")
        with patch("engine.distributed.seo_cli_batch.time.time", return_value=30000):
            resumed = s.claim("machine")
        self.assertIsNotNone(resumed)
        self.assertEqual((resumed["jobId"], resumed["secondsLeft"]), (first["jobId"], 35 * 60))
        self.assertEqual(self.claimed, [first["jobId"]])

    def test_selected_request_never_falls_back_to_all(self):
        from engine.distributed.seo_cli_routes import BatchRequest
        from pydantic import ValidationError
        for extra in ({"mode": "selected"}, {"mode": "selected", "jobs": []},
                      {"mode": "waiting", "jobs": [{"id": "b", "mode": "waiting"}]},
                      {"mode": "selected", "jobs": [{"id": "b", "mode": "waiting"}] * 2}):
            with self.assertRaises(ValidationError):
                BatchRequest(**{**vars(self.body), **extra})


class BatchTests(unittest.TestCase):
    def test_seo_routes_require_operator_session_even_when_crawler_is_public(self):
        from fastapi.testclient import TestClient
        from engine.distributed.coordinator_server import create_coordinator_app
        from engine.distributed.operator_authorization import OperatorCredentials, OPERATOR_SESSION_COOKIE_NAME

        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {
            "FFP_OPERATOR_USERNAME": "tester", "FFP_OPERATOR_PASSWORD": "fixture",
            "GATEWAY_AUTH_TOKEN": "fixture",
        }):
            app = create_coordinator_app(database_url="sqlite:///" + str(Path(tmp) / "test.db"), operator_auth_disabled=True)
            token = OperatorCredentials("tester", "fixture").create_session_token()
            path = "/api/v1/operator/seo-cli/fixture"
            with TestClient(app) as client:
                for endpoint in (path, path + "/drafts"):
                    self.assertEqual(client.get(endpoint).status_code, 401)
                    self.assertEqual(client.get(endpoint, auth=("tester", "fixture")).status_code, 200)
                    for cookie, expected in (("invalid", 401), (token, 200)):
                        headers = {"Cookie": f"{OPERATOR_SESSION_COOKIE_NAME}={cookie}"}
                        self.assertEqual(client.get(endpoint, headers=headers).status_code, expected)
                    logged_out = {"Cookie": f"{OPERATOR_SESSION_COOKIE_NAME}=logged_out"}
                    self.assertEqual(client.get(endpoint, auth=("tester", "fixture"), headers=logged_out).status_code, 401)

    def test_one_socket_receives_both_batches_and_a_stale_result_cannot_clear_a_live_slot(self):
        import tempfile
        import time
        from pathlib import Path
        from fastapi.testclient import TestClient
        from engine.distributed.coordinator_server import create_coordinator_app
        from engine.distributed.protocol import AgentLimits, hello_message
        from engine.distributed.seo_cli_gateway import SeoGateway
        def admin(route, store, body=None, **filters):
            if route == "tokens":
                return {"token": body["workerId"], "tokenId": body["workerId"]}
            return {"jobIds": ["cs", "ag"]}
        def tool(token, name, **args):
            if name == "queue_claim_next":
                return {"lease": {"runId": args["runId"], "jobId": args["jobId"], "leaseId": "lease"}}
            return {"worker_status": {"storeId": "fixture"}, "worker_register": {"sessionId": token},
                    "run_start": {"id": args.get("requestId")}, "run_status": {"successful": 0},
                    "job_status": {"status": "IN_PROGRESS"}}[name]
        with tempfile.TemporaryDirectory() as tmp, patch.dict("os.environ", {"FFP_OPERATOR_USERNAME": "tester",
                "FFP_OPERATOR_PASSWORD": "fixture", "GATEWAY_AUTH_TOKEN": "fixture"}), \
                patch("engine.distributed.coordinator_server.verified_key", return_value="fixture-key"), \
                patch.object(SeoGateway, "admin", side_effect=admin), patch.object(SeoGateway, "tool", side_effect=tool):
            app = create_coordinator_app(database_url="sqlite:///" + str(Path(tmp) / "test.db"), operator_auth_disabled=True)
            with TestClient(app) as client, client.websocket_connect("/api/v1/worker/connect") as ws:
                auth = {"auth": ("tester", "fixture")}
                path = "/api/v1/operator/seo-cli/fixture"
                ws.send_json(hello_message(client_id="machine", display_name="Fixture", available_slots=2,
                             max_concurrent_inputs=2, limits=AgentLimits()))
                self.assertEqual(ws.receive_json()["type"], "hello_ack")
                ws.send_json({"type": "heartbeat", "availableSlots": 2, "status": "online", "running": [],
                    "appliedExecutionState": "RUNNING", "seoCliVersion": 1, "seoCliProof": {}, "machineCli": {
                    "version": 1, "maxSeoRunners": 2, "seoDefault": "codex", "runners": {r: {
                    "model": "fixture", "effort": None, "seo": "", "discovery": ""} for r in ("codex", "agy")}}})
                for _ in range(100):
                    if client.get(path, **auth).json()["machines"]:
                        break
                    time.sleep(.01)
                client.post(path + "/enable", json={"agent": "machine"}, **auth).raise_for_status()
                for runner, selection in (("codex", {"mode": "selected", "jobs": [{"id": "cs", "mode": "waiting"}]}),
                                          ("agy", {"mode": "waiting", "quantity": 2})):
                    response = client.post(path + "/start", json={"agent": "machine", "runner": runner,
                                           **selection, "requestId": str(uuid.uuid4())}, **auth)
                    response.raise_for_status()
                    self.assertEqual(response.json()["total"], 1)
                ws.send_json({"type": "ready", "availableSlots": 2})
                assigned = {}
                while len(assigned) < 2:
                    frame = ws.receive_json()
                    if frame["type"] == "seo_cli_assignment":
                        assigned[frame["runner"]] = frame
                self.assertEqual({w["jobId"] for w in assigned.values()}, {"cs", "ag"})
                ws.send_json({**assigned["agy"], "type": "seo_cli_result", "ticket": "old", "reason": "CLI_QUOTA"})
                ws.send_json({**assigned["codex"], "type": "seo_cli_result", "reason": "CLI_QUOTA"})
                while ws.receive_json()["type"] != "cli_activity":
                    pass
                states = {b["runner"]: b["status"] for b in client.get(path, **auth).json()["batches"]}
                self.assertEqual(states, {"codex": "paused", "agy": "running"})

    def test_socket_dispatches_seo_and_discovery_concurrently_on_same_runner(self):
        import tempfile
        import time
        from pathlib import Path
        from fastapi.testclient import TestClient
        from engine.distributed.coordinator_server import create_coordinator_app
        from engine.distributed.protocol import AgentLimits, hello_message
        from engine.distributed.seo_cli_gateway import SeoGateway

        def admin(route, store, body=None, **filters):
            if route == "tokens":
                return {"token": body["workerId"], "tokenId": body["workerId"]}
            return {"jobIds": ["seo-job-1"]}

        def tool(token, name, **args):
            if name == "queue_claim_next":
                return {"lease": {"runId": args["runId"], "jobId": args["jobId"], "leaseId": "lease-1"}}
            return {"worker_status": {"storeId": "fixture"}, "worker_register": {"sessionId": token},
                    "run_start": {"id": args.get("requestId")}, "run_status": {"successful": 0},
                    "job_status": {"status": "IN_PROGRESS"}}[name]

        with tempfile.TemporaryDirectory() as tmp, patch.dict("os.environ", {
            "FFP_OPERATOR_USERNAME": "tester",
            "FFP_OPERATOR_PASSWORD": "fixture",
            "GATEWAY_AUTH_TOKEN": "fixture",
        }), patch("engine.distributed.coordinator_server.verified_key", return_value="fixture-key"), \
                patch("engine.distributed.asin_discovery.collections", return_value=[]), \
                patch.object(SeoGateway, "admin", side_effect=admin), \
                patch.object(SeoGateway, "tool", side_effect=tool):
            app = create_coordinator_app(database_url="sqlite:///" + str(Path(tmp) / "test.db"), operator_auth_disabled=True)
            with TestClient(app) as client, client.websocket_connect("/api/v1/worker/connect") as ws:
                auth = {"auth": ("tester", "fixture")}
                seo_path = "/api/v1/operator/seo-cli/fixture"
                disc_path = "/api/v1/asin-discovery/fixture"
                ws.send_json(hello_message(client_id="machine", display_name="Fixture", available_slots=2,
                             max_concurrent_inputs=2, limits=AgentLimits()))
                self.assertEqual(ws.receive_json()["type"], "hello_ack")
                ws.send_json({
                    "type": "heartbeat",
                    "capabilities": {"amazon": True},
                    "discoveryRelevance": True,
                    "discoveryModels": {"agy": ["gemini-local"]},
                    "availableSlots": 2,
                    "status": "online",
                    "running": [],
                    "appliedExecutionState": "RUNNING",
                    "seoCliVersion": 1,
                    "seoCliProof": {},
                    "machineCli": {
                        "version": 1,
                        "maxSeoRunners": 2,
                        "parallelDiscovery": True,
                        "seoDefault": "agy",
                        "runners": {"agy": {"model": "gemini-local", "effort": None, "seo": "", "discovery": ""}},
                    },
                })
                for _ in range(100):
                    if client.get(seo_path, **auth).json()["machines"] and client.get(disc_path).json()["machines"]:
                        break
                    time.sleep(.01)
                client.post(seo_path + "/enable", json={"agent": "machine"}, **auth).raise_for_status()
                client.post(seo_path + "/start", json={
                    "agent": "machine",
                    "runner": "agy",
                    "mode": "waiting",
                    "quantity": 1,
                    "requestId": str(uuid.uuid4()),
                }, **auth).raise_for_status()
                # Machine has an active AGY SEO batch, yet discovery_machines still marks AGY ready!
                disc_machine = client.get(disc_path).json()["machines"][0]
                self.assertEqual((disc_machine["runner"], disc_machine["reason"]), ("agy", ""))
                disc_run = client.post(disc_path, json={"agent": "machine", "runner": "agy", "keyword": "winter handbag", "target": 5})
                disc_run.raise_for_status()

                ws.send_json({"type": "ready", "availableSlots": 2})
                received_types = {}
                for _ in range(12):
                    frame = ws.receive_json()
                    if frame["type"] in ("seo_cli_assignment", "discovery_assignment"):
                        received_types[frame["type"]] = frame
                    if len(received_types) == 2:
                        break
                self.assertEqual(set(received_types), {"seo_cli_assignment", "discovery_assignment"})
                self.assertEqual(received_types["seo_cli_assignment"]["runner"], "agy")
                self.assertEqual(received_types["discovery_assignment"]["runner"], "agy")
                self.assertEqual(received_types["discovery_assignment"]["id"], disc_run.json()["id"])

    def test_frozen_runner_requires_no_bundled_skill_file_and_uses_server_bootstrap_prompt(self):
        import tempfile
        from engine.distributed import seo_cli_runner as runner

        with tempfile.TemporaryDirectory() as directory:
            module = Path(directory).anchor + "FFP/_internal/engine/distributed/seo_cli_runner.py"
            with patch.object(runner, "__file__", module), patch.object(runner.sys, "frozen", True, create=True), \
                    patch.object(runner.sys, "_MEIPASS", directory, create=True):
                rendered = runner.prompt_for({"jobId": "job-1", "bootstrapPrompt": "Server SSoT instructions."}, True)
                self.assertIn("Server SSoT instructions.", rendered)
                fallback = runner.prompt_for("job-2", True)
                self.assertIn("job_begin", fallback)

    def test_legacy_agent_enters_the_same_fenced_workspace_and_receives_v2_image_batches(self):
        calls = []
        def rpc(token, method, params, assigned_work_token=None):
            calls.append((method, params, assigned_work_token))
            if method == "tools/list":
                return {"result": {"tools": [{"name": name} for name in ("job_begin", "job_read_images", "queue_claim_workspace")]}}
            return {"result": {"content": [{"type": "image"}]}}
        gateway = SimpleNamespace(rpc=rpc)
        lease = {"jobId": "chosen", "leaseId": "only", "leaseVersion": 3}
        tools = scoped_rpc(gateway, "token", lease, {"id": 1, "method": "tools/list"})["result"]["tools"]
        self.assertEqual({tool["name"] for tool in tools},
                         {"job_begin", "job_read_images", "job_get_context", "job_report_blocker"})
        reply = scoped_rpc(gateway, "token", lease, {"id": 2, "method": "tools/call", "params": {
            "name": "job_get_context", "arguments": {"lease": {}, "workToken": "forged", "jobId": "other"}}})
        self.assertEqual(calls[-1], ("tools/call", {"name": "job_begin", "arguments": {}}, "wk_only_v3"))
        self.assertEqual(reply["result"]["content"][0]["type"], "image")

    def test_fences_tools_and_binds_image_to_current_job(self):
        calls = []
        def fake_rpc(token, method, params, assigned_work_token=None, request_id=None):
            calls.append((token, method, params, assigned_work_token))
            return {"result": {"content": [{"type": "image"}]}}
        gateway = SimpleNamespace(rpc=fake_rpc)
        lease = {"jobId": "chosen", "leaseId": "lease-abc", "leaseVersion": 2}
        def call(name):
            return scoped_rpc(gateway, "token", lease, {"id": 1, "method": "tools/call",
                "params": {"name": name, "arguments": {"lease": {"jobId": "other"}, "workToken": "wk_forged_v9"}}})
        self.assertIn("error", call("queue_claim_workspace"))
        self.assertIn("error", call("queue_claim_next"))
        self.assertEqual(call("job_read_images")["result"]["content"][0]["type"], "image")
        self.assertEqual(calls[0][3], "wk_lease-abc_v2")
        self.assertEqual(calls[0][2]["arguments"], {})

    def test_machine_failure_preserves_cursor_product_failure_advances(self):
        batch = SimpleNamespace(state={"jobIds": ["b", "a"], "cursor": 0, "outcomes": []}, status="running", active_agent="machine")
        apply_outcome(batch, "pause", "CLI_QUOTA")
        self.assertEqual((batch.status, batch.state["cursor"]), ("paused", 0))
        apply_outcome(batch, "failed", "VALIDATION_FAILED")
        self.assertEqual((batch.status, batch.state["cursor"]), ("queued", 1))
        apply_outcome(batch, "delivered", "")
        self.assertEqual((batch.status, batch.active_agent), ("done", None))

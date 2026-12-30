import unittest
from engine.distributed.draft_audit import validate_report, classify, merge_feedback, checks


class DraftAuditTests(unittest.TestCase):
    def setUp(self):
        self.fields = {"title": "Bag Bag", "seoTitle": "Handbag"}
        self.report = {
            "summary": "Fix title",
            "findings": [
                {
                    "code": "REPEATED_TERM",
                    "field": "title",
                    "severity": "medium",
                    "evidence": "Bag twice",
                    "suggestion": "Remove repeat",
                    "after": "Bag",
                }
            ],
        }

    def test_read_only_and_unknown_fields_never_writable(self):
        for field in ("status", "variants", "price", "customize", "handle", "alt:unknown"):
            self.report["findings"][0]["field"] = field
            with self.assertRaises(ValueError):
                validate_report(self.report, self.fields)

    def test_clean_is_noop_and_missing_fields_are_detected(self):
        self.assertEqual(classify([]), "passed")
        self.assertTrue(checks({"fields": self.fields, "variants": []}))

    def test_feedback_does_not_overwrite_unrelated_findings(self):
        finding = validate_report(self.report, self.fields)[0]
        other = dict(finding, field="seoTitle")
        self.assertEqual(merge_feedback([finding, other], [finding], "title"), [other, finding])
        with self.assertRaises(ValueError):
            merge_feedback([finding], [other], "title")


class DraftWorkflowTests(unittest.TestCase):
    def setUp(self):
        import os
        import uuid
        from unittest.mock import Mock, patch
        from sqlalchemy import create_engine
        from sqlalchemy.orm import sessionmaker
        from engine.distributed.coordinator_models import Base
        from engine.distributed.draft_audit import Draft
        from engine.distributed.seo_cli_batch import SeoCli
        from engine.distributed.seo_cli_models import SeoCliGrant
        from engine.distributed.seo_cli_routes import BatchRequest

        from sqlalchemy.pool import StaticPool

        engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.service = SeoCli(sessionmaker(engine))
        self.gid = "gid://shopify/Product/123"
        self.store = "sample"
        self.service.online["agent"] = {"key": "key", "audit": True}
        self.service.fleet.machines["agent"] = {
            "dual": False,
            "seoDefault": "codex",
            "runners": {"codex": {"model": "test", "effort": "low"}},
        }
        self.service.fleet.choose = Mock(
            return_value=(None, {"runner": "codex", "model": "test", "effort": "low"})
        )
        with self.service.sessions.begin() as db:
            db.add(
                SeoCliGrant(
                    agent="agent",
                    public_key="key",
                    protected_token="test",
                    token_id="key",
                    issued_store=self.store,
                )
            )
            db.add(
                Draft(
                    store=self.store,
                    gid=self.gid,
                    item="item",
                    source="amazon:example",
                    title="Bag",
                    synced="2026-01-01",
                )
            )
            db.add(
                Draft(
                    store=self.store,
                    gid="gid://shopify/Product/124",
                    item="other",
                    source="etsy:example",
                    title="Similar bag",
                    synced="2026-01-01",
                    report={"type": "Bag", "seoTitle": "Comparable"},
                )
            )
        self.live = {
            "status": "DRAFT",
            "updatedAt": "t1",
            "hash": "old",
            "fields": {"title": "Bag Bag", "seoTitle": "Example"},
            "variants": [{"title": "Default", "price": "48.90"}],
            "images": [],
        }
        self.service.gateway.request = Mock(return_value=self.live)
        secret = patch.dict(os.environ, {"GATEWAY_AUTH_TOKEN": "test-only"})
        secret.start()
        self.addCleanup(secret.stop)
        self.request = BatchRequest(
            mode="audit", agent="agent", runner="codex", draftIds=[self.gid], requestId=uuid.uuid4()
        )

    def report(self):
        from engine.distributed.draft_audit import Draft
        from engine.distributed.draft_audit_mcp import review_rpc
        from fastapi import HTTPException
        import uuid

        batch = self.service.start(self.store, self.request)
        with self.assertRaises(HTTPException):
            self.service.start(self.store, self.request.model_copy(update={"requestId": uuid.uuid4()}))
        assignment, _ = self.service.claim_and_report("agent")
        ticket = assignment["ticket"]
        with self.assertRaises(HTTPException):
            review_rpc(self.service, batch, "wrong")

        def call(name, **args):
            return review_rpc(
                self.service,
                batch,
                ticket,
                {"id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}},
            )["result"]

        import json

        context = call("review_get_context")
        self.assertNotIn("isError", context)
        self.assertEqual(json.loads(context["content"][0]["text"])["similar"][0]["seoTitle"], "Comparable")
        self.assertTrue(call("products.update")["isError"])
        self.assertNotIn(
            "isError",
            call(
                "review_submit_findings",
                summary="Lặp từ",
                findings=[
                    {
                        "code": "REPEAT",
                        "field": "title",
                        "severity": "medium",
                        "evidence": "Bag twice",
                        "suggestion": "Remove",
                        "after": "Bag",
                    }
                ],
            ),
        )
        self.service.receive("agent", assignment)
        with self.service.sessions() as db:
            row = db.get(Draft, (self.store, self.gid))
            return {
                "action": "apply",
                "gid": self.gid,
                "revision": row.revision,
                "finding": row.report["findings"][0]["id"],
            }

    def test_operator_writes_only_saved_patch_once(self):
        from engine.distributed.draft_audit import decide
        from fastapi import HTTPException

        body = self.report()
        body["after"] = "unapproved"
        client = self.service.gateway.request
        client.reset_mock()
        client.side_effect = [
            self.live,
            {"written": True},
            {**self.live, "fields": {"title": "Bag", "seoTitle": "Example"}, "hash": "new"},
        ]
        result = decide(self.service, self.store, body, "operator")
        self.assertEqual(client.call_args_list[1].args[2]["write"]["changes"], {"title": "Bag"})
        self.assertEqual(result["status"], "attention")  # no gallery evidence
        with self.assertRaises(HTTPException):
            decide(self.service, self.store, body, "operator")
        self.assertEqual(client.call_count, 3)

    def test_active_product_blocks_write(self):
        from engine.distributed.draft_audit import decide

        body = self.report()
        client = self.service.gateway.request
        client.reset_mock()
        client.return_value = {"status": "ACTIVE"}
        self.assertEqual(decide(self.service, self.store, body, "operator")["status"], "stale")
        self.assertEqual(client.call_count, 1)

    def test_uncertain_write_only_reads_until_verified(self):
        from engine.distributed.draft_audit import decide
        from engine.distributed.seo_cli_gateway import GatewayError

        body = self.report()
        client = self.service.gateway.request
        client.reset_mock()
        client.side_effect = [
            self.live,
            GatewayError("GATEWAY_UNAVAILABLE"),
            self.live,
            {**self.live, "fields": {"title": "Bag", "seoTitle": "Example"}, "hash": "new"},
        ]
        result = decide(self.service, self.store, body, "operator")
        self.assertEqual(result["status"], "uncertain")
        result = decide(
            self.service, self.store, {**body, "revision": result["revision"], "action": "reconcile"}, "operator"
        )
        self.assertEqual(result["status"], "attention")
        self.assertEqual(sum("write" in call.args[2] for call in client.call_args_list), 1)

    def test_external_gallery_reorder_blocks_approval(self):
        from engine.distributed.draft_audit import same_content

        gallery = [{"mediaGid": "first"}, {"mediaGid": "second"}]
        self.assertFalse(same_content({**self.live, "images": gallery}, {**self.live, "images": gallery[::-1]}))

    def test_invalid_schema_graph_is_returned_to_agent_before_approval(self):
        import json

        report = {
            "summary": "Review",
            "findings": [
                {
                    "code": "AEO_GRAPH",
                    "field": "aeo",
                    "severity": "high",
                    "evidence": "Missing",
                    "suggestion": "Update",
                    "after": json.dumps(
                        {"quickSummary": "Bag", "faq": [{"question": "Color?", "answer": "Black"}], "jsonLd": "{}"}
                    ),
                }
            ],
        }
        with self.assertRaises(ValueError):
            validate_report(report, {"aeo": ""})

    def test_import_respects_destination_and_skips_existing_products(self):
        from datetime import datetime, timezone
        from engine.distributed.coordinator_models import CrawlJob, CrawlProductItem
        from engine.distributed.draft_audit import Draft, import_synced

        with self.service.sessions.begin() as db:
            db.add(CrawlJob(id="job", settings={"storeId": "old"}))
            for number, extra in enumerate(({}, {"noOp": True}, {"skippedExistingShopify": True})):
                db.add(
                    CrawlProductItem(
                        id=str(number),
                        job_id="job",
                        task_id="task",
                        source_key="example" + str(number),
                        product_id="p",
                        client_id="c",
                        lease_id="l",
                        checksum="test",
                        raw_payload={"title": "Draft bag"},
                        status="completed",
                        completed_at=datetime(2026, 1, 1, tzinfo=timezone.utc),
                        shopify_result={"productId": str(800 + number), "review": {"storeId": "sample"}, **extra},
                    )
                )
            self.assertEqual(import_synced(db, "old"), 0)
            self.assertEqual(import_synced(db, self.store), 1)
            self.assertEqual(import_synced(db, self.store), 0)
            self.assertEqual(db.get(Draft, (self.store, "gid://shopify/Product/800")).title, "Draft bag")

    def test_feedback_is_scoped_to_the_product_and_creates_new_revision_without_writes(self):
        import json
        import uuid
        from engine.distributed.draft_audit import Draft
        from engine.distributed.draft_audit_mcp import review_rpc

        body = self.report()
        feedback = {"field": "title", "text": "Shorter please", "revisions": {self.gid: body["revision"]}}
        batch = self.service.start(
            self.store, self.request.model_copy(update={"requestId": uuid.uuid4(), "feedback": feedback})
        )
        assignment = self.service.claim("agent")

        def call(name, **args):
            return review_rpc(
                self.service,
                batch,
                assignment["ticket"],
                {"id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}},
            )["result"]

        context = json.loads(call("review_get_context")["content"][0]["text"])
        self.assertEqual(context["feedback"], {"field": "title", "text": "Shorter please"})
        self.assertEqual(context["previous"]["findings"][0]["after"], "Bag")
        self.assertNotIn(
            "isError",
            call(
                "review_submit_findings",
                summary="New version",
                findings=[
                    {
                        "code": "REPEAT",
                        "field": "title",
                        "severity": "medium",
                        "evidence": "Bag twice",
                        "suggestion": "Remove",
                        "after": "Handbag",
                    }
                ],
            ),
        )
        self.service.receive("agent", assignment)
        with self.service.sessions() as db:
            row = db.get(Draft, (self.store, self.gid))
            self.assertGreater(row.revision, body["revision"])
            self.assertEqual(
                {f["field"]: f.get("after") for f in row.report["findings"]}, {"gallery": None, "title": "Handbag"}
            )
        self.assertFalse(any("write" in call.args[2] for call in self.service.gateway.request.call_args_list))

    def test_draft_links_follow_the_exact_crawl_item_without_changing_family_identity(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from unittest.mock import AsyncMock
        from engine.distributed.coordinator_models import CrawlJob, CrawlProductItem
        from engine.distributed.draft_audit import Draft
        from engine.distributed.seo_cli_routes import install_seo_cli

        with self.service.sessions.begin() as db:
            db.add(CrawlJob(id="job", settings={"storeId": self.store}))
            for number, color in enumerate(("red", "blue"), 1):
                source = f"amazon:B0PARENT01:color:{color}"
                key = "color-" + color
                db.add(Draft(store=self.store, gid=f"gid://shopify/Product/{200 + number}",
                             item=key, source=source, title=color, synced="2026-01-01"))
                db.add(CrawlProductItem(
                    id=key, job_id="job", task_id="task", source_key=source, product_id=key,
                    client_id="c", lease_id="l", checksum=key, status="completed",
                    raw_payload={"asin": "B0PARENT01"},
                    normalized_payload={"asin": "b0child001"} if number == 1 else {
                        "splitContext": {"sourceAsins": ["B0CHILD002"]}},
                ))
        app = FastAPI()
        install_seo_cli(app, self.service, AsyncMock(), lambda request: "operator")
        route = "/api/v1/operator/seo-cli/sample/drafts"
        with TestClient(app) as client:
            rows = {r["title"]: r for r in client.get(route).json()["rows"]}
            self.assertEqual(rows["red"]["source"], "amazon:B0PARENT01:color:red")
            self.assertEqual(rows["red"].get("sourceAsin"), "B0CHILD001")
            self.assertEqual(rows["blue"].get("sourceAsin"), "B0CHILD002")
            self.assertNotIn("sourceAsin", rows["Similar bag"])
            detail = client.get(route + "/detail", params={"gid": rows["red"]["gid"]}).json()
            self.assertEqual(detail.get("sourceAsin"), "B0CHILD001")

    def test_operator_catalog_and_worker_mcp_relay_are_separate(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from unittest.mock import AsyncMock, patch
        from engine.distributed.seo_cli_routes import install_seo_cli

        app = FastAPI()
        install_seo_cli(app, self.service, AsyncMock(), lambda request: request.headers.get("X-Actor", "public"))
        route = "/api/v1/operator/seo-cli/sample"
        operator = {"X-Actor": "operator"}
        with TestClient(app) as client:
            self.assertEqual(client.get(route + "/drafts").status_code, 401)
            catalog = client.get(route + "/drafts", headers=operator).json()
            self.assertEqual(len(catalog["rows"]), 2)
            poll = route + "/drafts?since=" + catalog["version"]
            self.assertNotIn("rows", client.get(poll, headers=operator).json())
            self.live["images"] = [
                {"mediaGid": "gid://shopify/MediaImage/100", "imageUrl": "https://cdn.shopify.com/test"}
            ]
            response = client.post(route + "/start", headers=operator, json=self.request.model_dump(mode="json"))
            self.assertEqual(response.status_code, 200)
            assignment = self.service.claim("agent")
            path = "/api/v1/worker/seo-cli/" + response.json()["id"]
            auth = {"Authorization": "Bearer " + assignment["ticket"]}
            self.assertEqual(client.get(route + "/drafts", headers=auth).status_code, 401)

            def invoke(name, **arguments):
                reply = client.post(
                    path + "/mcp",
                    headers=auth,
                    json={"method": "tools/call", "id": 1, "params": {"name": name, "arguments": arguments}},
                )
                self.assertNotIn("isError", reply.json()["result"])

            invoke("review_get_context")
            with patch(
                "engine.distributed.draft_audit_mcp.image_block", return_value={"type": "image", "data": "test"}
            ):
                invoke("review_get_image", index=0)
            invoke("review_submit_findings", summary="Clean", findings=[])
            self.assertTrue(client.post(path + "/progress", headers=auth).json()["delivered"])
            self.service.receive("agent", assignment)
            self.assertEqual(client.post(path + "/progress", headers=auth).status_code, 403)
            rows = client.get(poll, headers=operator).json()["rows"]
            self.assertEqual(next(row["status"] for row in rows if row["gid"] == self.gid), "passed")
            self.assertEqual(self.service.gateway.request.call_count, 1)

    def test_confirm_delete_only_for_matching_unreserved_live_draft(self):
        from engine.distributed.draft_audit import delete_draft, Draft
        from fastapi import HTTPException

        body = {"gid": self.gid, "revision": 0, "updatedAt": "t1"}
        client = self.service.gateway.request
        with self.assertRaises(HTTPException):
            delete_draft(self.service, self.store, {**body, "gid": "invalid"}, "operator")
        self.assertEqual(client.call_count, 0)
        for changed in ({"status": "ACTIVE"}, {**self.live, "updatedAt": "t2"}):
            client.return_value = changed
            with self.assertRaises(HTTPException):
                delete_draft(self.service, self.store, body, "operator")
        client.side_effect = [self.live, {"deleted": True}, {"status": "DELETED"}]
        result = delete_draft(self.service, self.store, body, "operator")
        self.assertEqual(result["status"], "excluded")
        self.assertEqual(sum("remove" in call.args[2] for call in client.call_args_list), 1)
        with self.assertRaises(HTTPException):
            delete_draft(self.service, self.store, body, "operator")
        with self.service.sessions() as db:
            self.assertFalse(db.get(Draft, (self.store, self.gid)).intent)

    def test_delete_timeout_reconcile_does_not_resend(self):
        from engine.distributed.draft_audit import delete_draft, decide
        from engine.distributed.seo_cli_gateway import GatewayError

        client = self.service.gateway.request
        client.side_effect = [self.live, GatewayError("WRITE_UNCERTAIN"), self.live, {"status": "DELETED"}]
        result = delete_draft(
            self.service,
            self.store,
            {"gid": self.gid, "revision": 0, "updatedAt": "t1", "confirm": "123"},
            "operator",
        )
        self.assertEqual(result["status"], "uncertain")
        saved = decide(
            self.service,
            self.store,
            {"gid": self.gid, "revision": result["revision"], "action": "reconcile"},
            "operator",
        )
        self.assertEqual(saved["status"], "excluded")
        self.assertEqual(sum("remove" in call.args[2] for call in client.call_args_list), 1)

    def test_empty_seo_override_reconciles_only_when_product_title_matches(self):
        from engine.distributed.draft_audit import Draft, settle_write

        with self.service.sessions.begin() as db:
            row = db.get(Draft, (self.store, self.gid))
            row.snapshot = {**self.live, "fields": {"title": "Handbag", "seoTitle": ""}}
            issue = {"id": "issue", "field": "seoTitle", "after": "Handbag", "before": ""}
            row.intent = issue
            row.report = {"findings": [issue]}
            settle_write(db, row, row.snapshot)
            self.assertEqual(row.status, "uncertain")
            settle_write(db, row, {**row.snapshot, "updatedAt": "t2"})
            self.assertEqual(row.status, "passed")
            self.assertFalse(row.intent)

    def test_rejects_empty_seo_title_equal_to_product_title_and_settles_confirmed_default_title(self):
        from engine.distributed.draft_audit import Draft, decide

        with self.assertRaises(ValueError):
            validate_report(
                {
                    "summary": "Fill SEO title",
                    "findings": [
                        {
                            "code": "EMPTY_SEO_TITLE",
                            "field": "seoTitle",
                            "severity": "high",
                            "evidence": "Empty",
                            "suggestion": "Fill",
                            "after": "Christian Handbag",
                        }
                    ],
                },
                {"title": "Christian Handbag", "seoTitle": ""},
            )

        with self.service.sessions.begin() as db:
            row = db.get(Draft, (self.store, self.gid))
            row.snapshot = {**self.live, "fields": {"title": "Christian Handbag", "seoTitle": ""}}
            row.report = {
                "summary": "Legacy report",
                "findings": [
                    {
                        "id": "legacy-seo-title",
                        "code": "EMPTY_SEO_TITLE",
                        "field": "seoTitle",
                        "severity": "high",
                        "evidence": "Empty",
                        "suggestion": "Fill",
                        "before": "",
                        "after": "Christian Handbag",
                    }
                ],
            }
            row.status = "attention"
            row.revision = 5

        client = self.service.gateway.request
        client.reset_mock()
        unchanged_live = {**self.live, "fields": {"title": "Christian Handbag", "seoTitle": ""}}
        client.side_effect = [unchanged_live, {"written": True}, unchanged_live]
        result = decide(
            self.service,
            self.store,
            {"action": "batch", "gid": self.gid, "revision": 5, "apply": ["legacy-seo-title"], "keep": []},
            "operator",
        )
        self.assertEqual(result["status"], "passed")
        self.assertEqual(result["report"]["findings"], [])

    def test_batch_decision_applies_multiple_fields_in_one_shopify_write_and_keeps_others(self):
        from engine.distributed.draft_audit import Draft, decide

        with self.service.sessions.begin() as db:
            row = db.get(Draft, (self.store, self.gid))
            row.snapshot = {
                **self.live,
                "fields": {"title": "Old Bag", "seoTitle": "", "seoDescription": ""},
            }
            row.report = {
                "summary": "Multiple issues",
                "findings": [
                    {
                        "id": "f-seo-title",
                        "code": "EMPTY_SEO_TITLE",
                        "field": "seoTitle",
                        "severity": "high",
                        "evidence": "Missing",
                        "suggestion": "Add SEO title",
                        "before": "",
                        "after": "Floral Leather Handbag | PreAureum",
                    },
                    {
                        "id": "f-seo-desc",
                        "code": "EMPTY_SEO_DESC",
                        "field": "seoDescription",
                        "severity": "high",
                        "evidence": "Missing",
                        "suggestion": "Add SEO desc",
                        "before": "",
                        "after": "Shop floral leather handbag with custom name option.",
                    },
                    {
                        "id": "f-title-keep",
                        "code": "TITLE_STYLE",
                        "field": "title",
                        "severity": "suggestion",
                        "evidence": "Optional tweak",
                        "suggestion": "Keep or tweak",
                        "before": "Old Bag",
                        "after": "New Bag",
                    },
                ],
            }
            row.status = "attention"
            row.revision = 2

        client = self.service.gateway.request
        client.reset_mock()
        before_live = {**self.live, "fields": {"title": "Old Bag", "seoTitle": "", "seoDescription": ""}}
        after_live = {
            **self.live,
            "updatedAt": "t2",
            "hash": "new-hash",
            "fields": {
                "title": "Old Bag",
                "seoTitle": "Floral Leather Handbag | PreAureum",
                "seoDescription": "Shop floral leather handbag with custom name option.",
            },
        }
        client.side_effect = [before_live, {"written": True}, after_live]
        result = decide(
            self.service,
            self.store,
            {
                "action": "batch",
                "gid": self.gid,
                "revision": 2,
                "apply": ["f-seo-title", "f-seo-desc"],
                "keep": [{"id": "f-title-keep", "note": "Giữ tên cũ"}],
            },
            "operator",
        )
        self.assertEqual(result["status"], "passed")
        self.assertEqual(result["report"]["findings"], [])
        write_calls = [call.args[2]["write"] for call in client.call_args_list if "write" in call.args[2]]
        self.assertEqual(len(write_calls), 1)
        self.assertEqual(
            write_calls[0]["changes"],
            {
                "seoTitle": "Floral Leather Handbag | PreAureum",
                "seoDescription": "Shop floral leather handbag with custom name option.",
            },
        )

    def test_multi_field_feedback_revises_only_requested_fields(self):
        import json
        import uuid
        from engine.distributed.draft_audit import Draft
        from engine.distributed.draft_audit_mcp import review_rpc

        with self.service.sessions.begin() as db:
            row = db.get(Draft, (self.store, self.gid))
            row.snapshot = {
                **self.live,
                "fields": {"title": "Bag Bag", "seoTitle": "Old SEO", "seoDescription": "Old Desc"},
            }
            row.report = {
                "summary": "3 issues",
                "findings": [
                    {
                        "id": "f-title",
                        "code": "TITLE_ISSUE",
                        "field": "title",
                        "severity": "medium",
                        "evidence": "Repeat",
                        "suggestion": "Shorten",
                        "before": "Bag Bag",
                        "after": "Bag",
                    },
                    {
                        "id": "f-seo-title",
                        "code": "SEO_TITLE_ISSUE",
                        "field": "seoTitle",
                        "severity": "medium",
                        "evidence": "Generic",
                        "suggestion": "Improve",
                        "before": "Old SEO",
                        "after": "Better SEO",
                    },
                    {
                        "id": "f-seo-desc",
                        "code": "SEO_DESC_ISSUE",
                        "field": "seoDescription",
                        "severity": "medium",
                        "evidence": "Short",
                        "suggestion": "Expand",
                        "before": "Old Desc",
                        "after": "Keep this untouched",
                    },
                ],
            }
            row.status = "proposed"
            row.revision = 4

        self.service.gateway.request.reset_mock()
        self.service.gateway.request.return_value = {
            **self.live,
            "fields": {"title": "Bag Bag", "seoTitle": "Old SEO", "seoDescription": "Old Desc"},
        }
        feedback = {
            "items": [
                {"field": "title", "text": "Ngắn hơn"},
                {"field": "seoTitle", "text": "Thêm từ Handbag"},
            ],
            "revisions": {self.gid: 4},
        }
        batch = self.service.start(
            self.store, self.request.model_copy(update={"requestId": uuid.uuid4(), "feedback": feedback})
        )
        assignment = self.service.claim("agent")

        def call(name, **args):
            return review_rpc(
                self.service,
                batch,
                assignment["ticket"],
                {"id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}},
            )["result"]

        ctx = json.loads(call("review_get_context")["content"][0]["text"])
        self.assertEqual(ctx["feedback"]["fields"], ["title", "seoTitle"])
        self.assertEqual(len(ctx["feedback"]["items"]), 2)
        res = call(
            "review_submit_findings",
            summary="Revised both",
            findings=[
                {
                    "code": "TITLE_ISSUE",
                    "field": "title",
                    "severity": "medium",
                    "evidence": "Fixed",
                    "suggestion": "Short",
                    "after": "Floral Bag",
                },
                {
                    "code": "SEO_TITLE_ISSUE",
                    "field": "seoTitle",
                    "severity": "medium",
                    "evidence": "Fixed",
                    "suggestion": "With Handbag",
                    "after": "Floral Leather Handbag | PreAureum",
                },
            ],
        )
        self.assertNotIn("isError", res)
        self.service.receive("agent", assignment)
        with self.service.sessions() as db:
            row = db.get(Draft, (self.store, self.gid))
            by_field = {f["field"]: f.get("after") for f in row.report["findings"]}
            self.assertEqual(by_field["title"], "Floral Bag")
            self.assertEqual(by_field["seoTitle"], "Floral Leather Handbag | PreAureum")
            self.assertEqual(by_field["seoDescription"], "Keep this untouched")

    def test_variant_preset_switch_validates_writes_and_injects_kept_findings_into_context(self):
        import json
        import uuid
        from engine.distributed.draft_audit import AuditEvent, Draft, decide, store_variant_presets
        from engine.distributed.draft_audit_mcp import review_rpc

        # Store presets are exposed cleanly for all 3 stores
        self.assertEqual(len(store_variant_presets("preaureum_real")["presets"]), 2)
        self.assertEqual(len(store_variant_presets("jeminise-real")["presets"]), 2)
        self.assertEqual(len(store_variant_presets("chillgen-real")["presets"]), 6)

        # Reject invented or cross-store variant preset values
        with self.assertRaises(ValueError):
            validate_report(
                {
                    "summary": "Bad preset",
                    "findings": [{
                        "code": "BAD_PRESET",
                        "field": "variants",
                        "severity": "high",
                        "evidence": "Has wallet",
                        "suggestion": "Switch",
                        "after": "jeminise_blanket_v1",
                    }],
                },
                {"title": "Bag"},
                store="preaureum",
            )

        # Accept valid PreAureum wallet preset
        valid = validate_report(
            {
                "summary": "Add wallet preset",
                "findings": [{
                    "code": "MISSING_WALLET_VARIANT",
                    "field": "variants",
                    "severity": "high",
                    "evidence": "Ảnh có ví đi kèm",
                    "suggestion": "Đổi sang bộ 6 biến thể có ví",
                    "after": "preaureum_handbag_wallet_v1",
                }],
            },
            {"title": "Bag"},
            store="preaureum",
            current_variants=[{"title": 'Medium (11.4" W x 7.9" H x 4.7" D)', "price": "48.90"}],
        )
        self.assertEqual(valid[0]["after"], "preaureum_handbag_wallet_v1")

        # Set up a PreAureum Etsy draft with a previously kept finding and apply direct variantPreset switch
        pre_store = "preaureum"
        pre_gid = "gid://shopify/Product/10657011433767"
        wallet_preset = store_variant_presets(pre_store)["presets"][1]
        with self.service.sessions.begin() as db:
            db.add(
                Draft(
                    store=pre_store,
                    gid=pre_gid,
                    item="item-pre",
                    source="etsy:1891141833",
                    title="Christian Cross Floral Leather Handbag",
                    synced="2026-12-14",
                    status="attention",
                    revision=13,
                    snapshot={
                        **self.live,
                        "variants": [
                            {"title": 'Medium (11.4" W x 7.9" H x 4.7" D)', "price": "48.90", "sku": "ETSY-1891141833-D7FE97C3"}
                        ],
                    },
                    report={
                        "summary": "Missing wallet",
                        "findings": [{
                            "id": "f-var-1",
                            "code": "VARIANT_WALLET_AND_OPTIONS",
                            "field": "variants",
                            "severity": "high",
                            "evidence": "Ảnh có ví",
                            "suggestion": "Bổ sung ví",
                        }],
                    },
                )
            )
            db.add(
                AuditEvent(
                    id=str(uuid.uuid4()),
                    store=pre_store,
                    gid=pre_gid,
                    at=1798103735,
                    kind="kept",
                    payload={
                        "actor": "admin",
                        "note": "Chuẩn PreAureum",
                        "finding": {"field": "variants", "code": "SIZE_LABELS_CONFLICT", "evidence": "S/M/L"},
                    },
                )
            )

        # Verify review_get_context exposes storeVariantPresets and keptFindings
        req = self.request.model_copy(update={"requestId": uuid.uuid4(), "draftIds": [pre_gid]})
        before_live = {
            **self.live,
            "variants": [{"title": 'Medium (11.4" W x 7.9" H x 4.7" D)', "price": "48.90", "sku": "ETSY-1891141833-D7FE97C3"}],
        }
        self.service.gateway.request.reset_mock()
        self.service.gateway.request.return_value = before_live
        batch = self.service.start(pre_store, req)
        assignment = self.service.claim("agent")
        ctx_res = review_rpc(
            self.service,
            batch,
            assignment["ticket"],
            {"id": 1, "method": "tools/call", "params": {"name": "review_get_context", "arguments": {}}},
        )["result"]
        ctx = json.loads(ctx_res["content"][0]["text"])
        self.assertEqual(ctx["storeVariantPresets"]["family"], "preaureum")
        self.assertEqual(len(ctx["keptFindings"]), 1)
        self.assertEqual(ctx["keptFindings"][0]["code"], "SIZE_LABELS_CONFLICT")
        # Finish audit batch by returning findings so reservation releases
        review_rpc(
            self.service,
            batch,
            assignment["ticket"],
            {
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "review_submit_findings",
                    "arguments": {
                        "summary": "Cần thêm ví",
                        "findings": [{
                            "code": "MISSING_WALLET",
                            "field": "variants",
                            "severity": "high",
                            "evidence": "Ảnh có ví",
                            "suggestion": "Áp dụng bộ 6 biến thể có ví",
                            "after": "preaureum_handbag_wallet_v1",
                        }],
                    },
                },
            },
        )
        self.service.receive("agent", assignment)

        with self.service.sessions() as db:
            refreshed = db.get(Draft, (pre_store, pre_gid))
            rev = refreshed.revision

        # Apply direct variantPreset via batch decision
        after_live = {
            **before_live,
            "updatedAt": "t2",
            "hash": "new-hash",
            "variants": [{"title": v["title"], "price": v["price"]} for v in wallet_preset["variants"]],
        }
        self.service.gateway.request.reset_mock()
        self.service.gateway.request.side_effect = [before_live, {"written": True}, after_live]
        result = decide(
            self.service,
            pre_store,
            {
                "action": "batch",
                "gid": pre_gid,
                "revision": rev,
                "apply": [],
                "keep": [],
                "variantPreset": "preaureum_handbag_wallet_v1",
            },
            "operator",
        )
        self.assertEqual(result["status"], "attention")  # gallery unverified finding still open
        self.assertFalse(any(f["field"] == "variants" for f in result["report"]["findings"]))
        write_payload = self.service.gateway.request.call_args_list[1].args[2]["write"]
        self.assertEqual(write_payload["changes"], {})
        self.assertEqual(write_payload["variantSet"]["presetId"], "preaureum_handbag_wallet_v1")
        self.assertEqual(write_payload["variantSet"]["sourcePlatform"], "etsy")
        self.assertEqual(write_payload["variantSet"]["sourceId"], "1891141833")
        self.assertEqual(len(write_payload["variantSet"]["variants"]), 6)

    def test_rejects_manual_advisory_findings_and_missing_after(self):
        for field in ("customize", "gallery", "price", "category", "collections", "tags", "channels", "other"):
            with self.assertRaises(ValueError):
                validate_report(
                    {
                        "summary": "Manual check",
                        "findings": [{
                            "code": "MANUAL_CHECK",
                            "field": field,
                            "severity": "medium",
                            "evidence": "Check manually",
                            "suggestion": "Verify on Shopify",
                        }],
                    },
                    {"title": "Bag"},
                    store="preaureum",
                )
        with self.assertRaises(ValueError):
            validate_report(
                {
                    "summary": "No after",
                    "findings": [{
                        "code": "TITLE_HINT",
                        "field": "title",
                        "severity": "medium",
                        "evidence": "Could be better",
                        "suggestion": "Improve title",
                    }],
                },
                {"title": "Bag"},
                store="preaureum",
            )

    def test_requires_only_main_image_zero_and_attaches_critical_structural_checks(self):
        import uuid
        from unittest.mock import patch
        from engine.distributed.draft_audit import Draft, critical_structural_findings
        from engine.distributed.draft_audit_mcp import review_rpc

        # 5-image product only requires inspecting image index 0 (not 1..4)
        self.live["images"] = [
            {"mediaGid": f"gid://shopify/MediaImage/{100 + i}", "imageUrl": f"https://cdn.shopify.com/img{i}"}
            for i in range(5)
        ]
        batch = self.service.start(self.store, self.request.model_copy(update={"requestId": uuid.uuid4()}))
        assignment = self.service.claim("agent")

        def call(name, **args):
            return review_rpc(
                self.service,
                batch,
                assignment["ticket"],
                {"id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}},
            )["result"]

        self.assertNotIn("isError", call("review_get_context"))
        # Submitting before viewing image 0 is rejected
        before_img = call("review_submit_findings", summary="Clean", findings=[])
        self.assertTrue(before_img.get("isError"))
        # Viewing ONLY index 0 is sufficient to pass with zero findings
        with patch("engine.distributed.draft_audit_mcp.image_block", return_value={"type": "image", "data": "ok"}):
            self.assertNotIn("isError", call("review_get_image", index=0))
        after_img = call("review_submit_findings", summary="Clean", findings=[])
        self.assertNotIn("isError", after_img)
        self.service.receive("agent", assignment)
        with self.service.sessions() as db:
            row = db.get(Draft, (self.store, self.gid))
            self.assertEqual(row.status, "passed")
            self.assertEqual(row.report["findings"], [])

        # Critical structural checks cover only the 3 fatal sync issues
        self.assertEqual(critical_structural_findings(self.live), [])
        broken = {
            "variants": [],
            "images": [],
            "customize": "{invalid-json",
        }
        codes = {item["code"] for item in critical_structural_findings(broken)}
        self.assertEqual(codes, {"MISSING_VARIANTS", "MISSING_GALLERY", "INVALID_CUSTOMIZE_JSON"})

    def test_apply_proposals_batch_updates_eligible_products_and_skips_ineligible(self):
        from engine.distributed.draft_audit import Draft, apply_proposals_batch

        gid_clean = self.gid
        gid_versioned = "gid://shopify/Product/124"
        live_123 = {
            "status": "DRAFT",
            "updatedAt": "t1",
            "hash": "h1",
            "fields": {"title": "Bag Bag", "seoTitle": ""},
            "variants": [{"title": "Default", "price": "48.90"}],
            "images": [{"mediaGid": "gid://shopify/MediaImage/1", "imageUrl": "https://cdn.shopify.com/1"}],
        }
        live_123_after = {
            **live_123,
            "updatedAt": "t2",
            "hash": "h2",
            "fields": {"title": "Floral Bag", "seoTitle": "Christian Floral Handbag"},
        }
        with self.service.sessions.begin() as db:
            row1 = db.get(Draft, (self.store, gid_clean))
            row1.status = "proposed"
            row1.revision = 3
            row1.snapshot = live_123
            row1.report = {
                "summary": "2 fixes",
                "findings": [
                    {
                        "id": "f1",
                        "code": "TITLE_REPEAT",
                        "field": "title",
                        "severity": "medium",
                        "evidence": "Repeat",
                        "suggestion": "Fix title",
                        "before": "Bag Bag",
                        "after": "Floral Bag",
                    },
                    {
                        "id": "f2",
                        "code": "SEO_TITLE_EMPTY",
                        "field": "seoTitle",
                        "severity": "medium",
                        "evidence": "Empty",
                        "suggestion": "Add SEO title",
                        "before": "",
                        "after": "Christian Floral Handbag",
                    },
                ],
            }
            row2 = db.get(Draft, (self.store, gid_versioned))
            row2.status = "proposed"
            row2.revision = 2
            row2.snapshot = {**live_123, "versioned": True}
            row2.report = {
                "summary": "Versioned",
                "findings": [
                    {
                        "id": "f3",
                        "code": "TITLE_ISSUE",
                        "field": "title",
                        "severity": "medium",
                        "evidence": "Repeat",
                        "suggestion": "Fix",
                        "before": "Bag Bag",
                        "after": "Clean Bag",
                    }
                ],
            }

        client = self.service.gateway.request
        client.reset_mock()
        client.side_effect = [live_123, {"written": True}, live_123_after]
        res = apply_proposals_batch(
            self.service,
            self.store,
            {"gids": [gid_clean, gid_versioned]},
            "operator",
        )
        self.assertEqual(res["applied"], [gid_clean])
        self.assertEqual(len(res["skipped"]), 1)
        self.assertEqual(res["skipped"][0]["gid"], gid_versioned)
        self.assertEqual(res["failed"], [])
        with self.service.sessions() as db:
            updated = db.get(Draft, (self.store, gid_clean))
            self.assertEqual(updated.status, "passed")
            self.assertEqual(updated.report["findings"], [])

    def test_delete_drafts_batch_deletes_selected_drafts_without_code(self):
        from engine.distributed.draft_audit import Draft, delete_drafts_batch

        gid2 = "gid://shopify/Product/124"
        client = self.service.gateway.request
        client.reset_mock()
        client.side_effect = [
            self.live, {"deleted": True}, {"status": "DELETED"},
            self.live, {"deleted": True}, {"status": "DELETED"},
        ]
        res = delete_drafts_batch(
            self.service,
            self.store,
            {"gids": [self.gid, gid2], "updatedAtByGid": {self.gid: "t1", gid2: "t1"}},
            "operator",
        )
        self.assertEqual(res["deleted"], [self.gid, gid2])
        self.assertEqual(res["failed"], [])
        self.assertEqual(res["skipped"], [])
        with self.service.sessions() as db:
            self.assertEqual(db.get(Draft, (self.store, self.gid)).status, "excluded")
            self.assertEqual(db.get(Draft, (self.store, gid2)).status, "excluded")

    def test_legacy_publication_reconciliation_reads_channels_before_success(self):
        from engine.distributed.draft_audit import Draft, decide

        with self.service.sessions.begin() as db:
            draft = db.get(Draft, (self.store, self.gid))
            draft.intent = {"action": "publish", "requestId": "legacy"}
            draft.status = "uncertain"
            body = {"gid": self.gid, "action": "reconcile", "revision": draft.revision}
        client = self.service.gateway.request
        channels = [{"id": "p1", "name": "Online Store", "shop": False}]
        card = {"id": self.gid, "status": "ACTIVE", "updatedAt": "v2", "hasCustomize": False}
        client.side_effect = [
            {"products": [card]}, {"channels": channels},
            {"status": "ACTIVE", "publicationStatus": "partial", "published": False},
            {"products": [card]}, {"channels": channels},
            {"status": "ACTIVE", "publicationStatus": "completed", "published": True,
             "publishedChannels": ["Online Store"]},
        ]
        self.assertEqual(decide(self.service, self.store, body, "op")["status"], "uncertain")
        self.assertEqual(decide(self.service, self.store, body, "op")["status"], "excluded")
        self.assertEqual(client.call_args.args[2]["channelAction"], "check")

    def test_publish_batch_skips_an_audit_changed_after_confirmation_preview(self):
        from engine.distributed.draft_audit import publish_drafts_batch

        client = self.service.gateway.request
        client.reset_mock()
        result = publish_drafts_batch(self.service, self.store, {
            "gids": [self.gid], "updatedAtByGid": {self.gid: "t1"}, "revisions": {self.gid: -1},
        }, "operator")
        self.assertEqual(result["published"], [])
        self.assertEqual(result["skipped"][0]["gid"], self.gid)
        client.assert_not_called()

    def test_publish_draft_and_batch_enforce_customize_channel_rule_and_log_event(self):
        from engine.distributed.draft_audit import AuditEvent, Draft, publish_drafts_batch
        from sqlalchemy import select

        gid2 = "gid://shopify/Product/124"
        client = self.service.gateway.request
        client.reset_mock()
        client.side_effect = [
            self.live,
            {
                "published": True,
                "status": "ACTIVE",
                "hasCustomize": True,
                "publicationStatus": "completed",
                "publishedChannels": ["Online Store", "POS", "Google & YouTube", "Facebook & Instagram", "Inbox"],
                "excludedChannels": ["Shop"],
                "failedChannels": [],
            },
            self.live,
            {
                "published": True,
                "status": "ACTIVE",
                "hasCustomize": False,
                "publicationStatus": "completed",
                "publishedChannels": ["Online Store", "Shop", "POS", "Google & YouTube", "Facebook & Instagram", "Inbox"],
                "excludedChannels": [],
                "failedChannels": [],
            },
        ]
        res = publish_drafts_batch(
            self.service,
            self.store,
            {"gids": [self.gid, gid2], "updatedAtByGid": {self.gid: "t1", gid2: "t1"}},
            "operator",
        )
        self.assertEqual(res["published"], [self.gid, gid2])
        self.assertEqual(res["withCustomize"], 1)
        self.assertEqual(res["withoutCustomize"], 1)
        self.assertEqual(res["failed"], [])
        self.assertEqual(res["partialChannels"], [])
        with self.service.sessions() as db:
            row1 = db.get(Draft, (self.store, self.gid))
            row2 = db.get(Draft, (self.store, gid2))
            self.assertEqual(row1.status, "excluded")
            self.assertEqual(row2.status, "excluded")
            self.assertIn("trừ Shop app", row1.report["summary"])
            self.assertIn("gồm Shop app", row2.report["summary"])
            ev1 = db.scalars(select(AuditEvent).where(AuditEvent.gid == self.gid, AuditEvent.kind == "published")).one()
            self.assertTrue(ev1.payload["hasCustomize"])
            self.assertEqual(ev1.payload["excludedChannels"], ["Shop"])

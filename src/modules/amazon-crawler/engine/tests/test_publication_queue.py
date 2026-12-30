import unittest
import uuid
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from engine.distributed.coordinator_models import Base
from engine.distributed.draft_audit import Draft
from engine.distributed import publication_queue as queue
from engine.distributed.seo_cli_gateway import GatewayError


class PublicationTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.svc = SimpleNamespace(sessions=sessionmaker(engine), gateway=None)
        self.store = "demo"
        self.channels = [{"id": "gid://shopify/Publication/1", "name": "Online Store", "shop": False}]
        self.entries = [{"gid": f"gid://shopify/Product/{i}", "revision": 0,
                         "updatedAt": "v1", "hasCustomize": False} for i in range(1, 442)]
        with self.svc.sessions.begin() as db:
            for entry in self.entries:
                db.add(Draft(store=self.store, gid=entry["gid"], title="Test", item="x", synced="today", source="etsy:123456"))
        self.body = {"requestId": str(uuid.uuid4()), "items": self.entries, "channels": self.channels}
        self.gateway = self.enterContext(patch.object(queue, "gateway_call", side_effect=self.fake))
        self.writes = []
        self.missing = False
        self.changed = False

    def fake(self, gateway, request):
        if request.get("salesPlan"):
            return {"channels": self.channels}
        if "publish" in request or "channelAction" in request:
            self.writes.append(request)
            return {"status": "ACTIVE", "updatedAt": "v2", "publishedChannels": [] if self.missing else ["Online Store"],
                    "failedChannels": [{"name": "Online Store"}] if self.missing else [],
                    "publicationStatus": "partial" if self.missing else "completed", "hasCustomize": False}
        return {"status": "DRAFT", "updatedAt": "v3" if self.changed else "v1", "hash": "hash"}

    def create(self, count=441):
        return queue.enqueue(self.svc, self.store, {**self.body, "items": self.entries[:count]}, "op")["id"]

    def test_441_durable_unique_cancel_preserves_completed(self):
        key = self.create()
        self.assertEqual(key, self.create())
        self.body["requestId"] = str(uuid.uuid4())
        with self.assertRaises(HTTPException):
            self.create()
        queue.control(self.svc, self.store, key, "pause", "op")
        self.assertFalse(queue.step(self.svc, self.store))
        queue.control(self.svc, self.store, key, "resume", "op")
        self.assertTrue(queue.step(self.svc, self.store))
        queue.control(self.svc, self.store, key, "stop", "op")
        with self.svc.sessions() as db:
            self.assertEqual(db.get(Draft, (self.store, self.entries[0]["gid"])).status, "excluded")
            self.assertFalse(any(r.intent for r in db.scalars(select(Draft))))
        counts = queue.summary(self.svc, self.store)[0]["counts"]
        self.assertEqual(counts, {"completed": 1, "cancelled": 440})
        self.assertEqual(len(self.writes), 1)

    def test_partial_repairs_only_channels(self):
        key = self.create(1)
        self.missing = True
        queue.step(self.svc, self.store)
        self.assertEqual(queue.summary(self.svc, self.store)[0]["counts"], {"partial": 1})
        queue.control(self.svc, self.store, key, "repair", "op")
        self.missing = False
        queue.step(self.svc, self.store)
        self.assertEqual(self.writes[-1]["channelAction"], "repair")
        self.assertEqual(queue.summary(self.svc, self.store)[0]["counts"], {"completed": 1})

    def test_before_acceptance_enforce_scope_limit_and_channel_version(self):
        for items in ([], self.entries[:1] * 5001, self.entries[:1] * 2):
            with self.assertRaises(HTTPException) as caught:
                queue.enqueue(self.svc, self.store, {**self.body, "items": items}, "op")
            self.assertEqual(caught.exception.status_code, 422)
        with self.assertRaises(HTTPException) as caught:
            queue.enqueue(self.svc, self.store, {**self.body, "channels": []}, "op")
        self.assertEqual(caught.exception.status_code, 409)
        self.assertEqual(queue.summary(self.svc, self.store), [])

    def test_only_two_slots_and_no_replacement_for_a_changed_revision(self):
        self.entries[1]["revision"] = 1
        self.create(4)
        first = queue.claim(self.svc, self.store)
        second = queue.claim(self.svc, self.store)
        self.assertEqual((first["position"], second["position"]), (0, 2))
        self.assertIsNone(queue.claim(self.svc, self.store))
        self.assertEqual(queue.summary(self.svc, self.store)[0]["counts"],
                         {"running": 2, "skipped": 1, "queued": 1})

    def test_only_failed_drafts_are_retried(self):
        key = self.create(2)
        self.gateway.side_effect = GatewayError("SHOPIFY_READ_FAILED")
        queue.step(self.svc, self.store)
        self.gateway.side_effect = self.fake
        queue.step(self.svc, self.store)
        queue.control(self.svc, self.store, key, "retry", "op")
        queue.step(self.svc, self.store)
        self.assertEqual([w["id"] for w in self.writes], [self.entries[1]["gid"], self.entries[0]["gid"]])
        self.assertEqual(queue.summary(self.svc, self.store)[0]["counts"], {"completed": 2})

    def test_active_without_verified_shop_exclusion_never_succeeds(self):
        self.entries[0]["hasCustomize"] = True
        self.channels.append({"name": "Shop", "id": "gid://shopify/Publication/2", "shop": True})
        self.create(1)
        queue.step(self.svc, self.store)
        self.assertEqual(queue.summary(self.svc, self.store)[0]["counts"], {"partial": 1})

    def test_first_batch_shown_is_the_one_that_blocks_the_store(self):
        key = self.create(1)
        queue.control(self.svc, self.store, key, "pause", "op")
        with patch.object(queue.time, "time", return_value=2000000000):
            queue.enqueue(self.svc, self.store, {**self.body, "requestId": str(uuid.uuid4()),
                          "items": self.entries[1:3]}, "op")
        batches = queue.summary(self.svc, self.store)
        self.assertEqual(batches[0]["id"], key)
        self.assertEqual(batches[1]["waitingFor"], key)

    def test_changed_never_activates_and_store_isolated(self):
        key = self.create(1)
        with self.assertRaises(HTTPException):
            queue.control(self.svc, "other", key, "stop", "op")
        self.changed = True
        queue.step(self.svc, self.store)
        self.assertEqual(self.writes, [])
        self.assertEqual(queue.summary(self.svc, self.store)[0]["counts"], {"skipped": 1})

    def test_expired_claim_only_verifies(self):
        self.create(1)
        with patch.object(queue.time, "time", return_value=1):
            self.assertTrue(queue.claim(self.svc, self.store))
        queue.step(self.svc, self.store)
        self.assertEqual([p["channelAction"] for p in self.writes], ["check"])

    def test_timeout_does_not_replay_activation(self):
        key = self.create(1)
        self.gateway.side_effect = [self.fake(None, {}), GatewayError("GATEWAY_UNAVAILABLE")]
        queue.step(self.svc, self.store)
        self.assertEqual(queue.summary(self.svc, self.store)[0]["counts"], {"uncertain": 1})
        self.gateway.side_effect = self.fake
        queue.control(self.svc, self.store, key, "check", "op")
        queue.step(self.svc, self.store)
        self.assertEqual(self.writes[0]["channelAction"], "check")

    def test_stop_while_verifying_retains_uncertain_lock(self):
        key = self.create(1)
        self.gateway.side_effect = [self.fake(None, {}), GatewayError("GATEWAY_UNAVAILABLE")]
        queue.step(self.svc, self.store)
        queue.control(self.svc, self.store, key, "check", "op")
        queue.control(self.svc, self.store, key, "stop", "op")
        with self.svc.sessions() as db:
            self.assertEqual(db.get(Draft, (self.store, self.entries[0]["gid"])).intent["batch"], key)
        self.assertEqual(queue.summary(self.svc, self.store)[0]["counts"], {"uncertain": 1})

    def test_queue_routes_are_consistent_with_the_ui_and_worker(self):
        from fastapi import APIRouter, FastAPI
        from fastapi.testclient import TestClient
        from sqlalchemy.pool import StaticPool
        engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.svc.sessions = sessionmaker(engine)
        with self.svc.sessions.begin() as db:
            db.add(Draft(store=self.store, gid=self.entries[0]["gid"], title="Test", item="x",
                         synced="today", source="etsy:123456"))
        app, router = FastAPI(), APIRouter()
        queue.install_publications(router, self.svc, lambda: "operator")
        app.include_router(router)
        path = "/demo/publications"
        with TestClient(app) as client:
            self.assertEqual(client.get(path + "/channels").json(), self.channels)
            receipt = client.post(path, json={**self.body, "items": self.entries[:1]})
            self.assertEqual(receipt.status_code, 200)
            url = path + "/" + receipt.json()["id"]
            self.assertEqual(client.post(url + "/pause", json={}).status_code, 200)
            self.assertEqual(client.post(url + "/resume", json={}).status_code, 200)
            queue.step(self.svc, self.store)
            self.assertEqual(client.get(path + "?offset=0").json()[0]["status"], "done")
            rows = client.get(url + "?status=completed&offset=0").json()
            self.assertEqual(rows[0]["detail"]["publishedChannels"], ["Online Store"])

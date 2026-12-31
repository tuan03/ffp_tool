import unittest
from datetime import date
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from engine.distributed.amazon_sales import install_amazon_sales
from engine.distributed.coordinator_models import Base
from engine.distributed.draft_audit import Draft
from engine.distributed.heyetsy_agent import listing_metrics
from engine.distributed.sales_collection import receive_results
from engine.distributed.seo_cli_models import SeoCliGrant


class EtsyTests(unittest.TestCase):
    def test_sidebar_metrics_preserve_missing_sales_and_parse_compact_values(self):
        sample = {"sold": "-", "total": "2", "views": "47,269", "views24h": "7", "favorites": "3",
                  "conversion": "~1%", "revenue": "24.2K USD", "created": "16/11/2026"}
        self.assertEqual(listing_metrics(sample, date(2026, 12, 31)), {
            "totalOrders": 2, "daily": round(2/45, 6), "totalViews": 47269,
            "views24h": 7, "favorites": 3, "conversionRate": 1, "revenueUsd": 24200,
            "createdOn": "2026-11-16"})
        self.assertEqual(listing_metrics({"views24h": "-", "conversion": "102%", "revenue": "30 EUR"}), {})

    def test_rank_fallback_separately_and_reuse_only_rankable_metrics(self):
        path = self.create()
        self.client.post(path+"/collect", json=self.options)
        job = self.send.await_args.args[1]
        self.assertTrue(job["sidebarMetrics"])
        for index, metrics in enumerate([{"orders24h": 0}, {"daily": 1, "totalOrders": 2},
                {"views24h": 7, "favorites": 2, "conversionRate": 1, "createdOn": "2026-11-16"},
                {"daily": 0.1, "totalOrders": 4}, {"totalViews": 15}]):
            listing = job["groups"][index][0]
            self.assertTrue(receive_results(self.service, "pc", {**job, "index": index,
                "reason": "NO_DATA" if index else "", "metrics": {listing: metrics}}))
        run = self.client.get(path).json()
        self.assertEqual(run["covered"], 5)
        self.assertEqual([r["gid"] for r in run["rows"]], list("021347"))
        self.assertEqual([r.get("fallbackScore") for r in run["rows"]], [None, 50, 45, 14, 14, None])
        self.assertNotIn("orders24h", run["rows"][1])
        self.assertIsNone(run["rows"][-1]["rank"])
        self.assertEqual(run["collection"]["errors"], {"555555":"NO_DATA"})
        self.client.post(self.create()+"/collect", json=self.options)
        self.assertEqual(self.send.await_args.args[1]["groups"], [["555555"]])

    def test_listing_metrics_are_specific_to_listing_and_period(self):
        sample = {"sold": "2", "total": "175", "created": "04/09/2026 (3 months)", "avgView": "20"}
        self.assertEqual(listing_metrics(sample, date(2026, 12, 28)),
                         {"orders24h": 2, "totalOrders": 175, "daily": round(175/115, 6), "createdOn": "2026-09-04"})
        self.assertEqual(listing_metrics({"sold": "0", "daily": "0.25"}), {"orders24h": 0, "daily": 0.25})
        for missing in ("-", "", "1+", "2.5", "N/A"):
            self.assertEqual(listing_metrics({"sold": missing, "shopSold": "12", "avgView": "5"}), {})
        self.assertEqual(listing_metrics({"sold": "1", "total": "0", "created": "01/01/2020"}),
                         {"orders24h": 1, "totalOrders": 0})

    def setUp(self):
        engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        sessions = sessionmaker(engine)
        machine = {"name": "PC", "key": "abc", "etsyChrome": [{"id": "Default", "name": "Test"}], "etsyReady": True}
        self.service = SimpleNamespace(sessions=sessions, gateway=Mock(), online={"pc": machine})
        self.service.gateway.request.side_effect = lambda path, auth, body: {
            "products": [{"id": gid, "status": "ACTIVE" if gid == "6" else "DRAFT"} for gid in body["ids"]]}
        self.send = AsyncMock(return_value=True)
        self.options = {"action": "start", "agent": "pc", "profile": "Default"}
        self.gids = list("01234567")
        with sessions.begin() as db:
            db.add(SeoCliGrant(agent="pc", public_key="abc", protected_token="test", token_id="a", issued_store="s"))
            for gid, source in zip(self.gids, ["etsy:12345678901234567890", "etsy:222222", "etsy:333333",
                    "etsy:444444", "etsy:444444", "amazon:B000000001", "etsy:999999", "legacy"]):
                db.add(Draft(store="s", gid=gid, source=source, item=gid, title="Bag", synced="2026-01-01",
                             snapshot={"variants": [{"sku": "ETSY-555555-XL"}]} if gid == "7" else {}))
        app, router = FastAPI(), APIRouter()
        install_amazon_sales(router, self.service, lambda: "tester", self.send)
        app.include_router(router)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.auth = patch.dict("os.environ", {"GATEWAY_AUTH_TOKEN": "test"})
        self.auth.start()
        self.addCleanup(self.auth.stop)
        self.path = "/s/drafts/etsy-sales"

    def create(self):
        response = self.client.post(self.path, json={"gids": self.gids})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["total"], 6)
        return self.path + "/" + response.json()["id"]

    def test_isolation_resume_ranking_and_cache(self):
        path = self.create()
        self.assertEqual(self.client.get(path.replace("etsy-", "amazon-")).status_code, 404)
        self.assertEqual(self.client.get("/s/drafts/amazon-sales").json()["runs"], [])
        self.assertEqual(self.client.post(path+"/collect", json=self.options).status_code, 200)
        job = self.send.await_args.args[1]
        self.assertEqual(job["provider"], "heyetsy")
        self.assertEqual(len(job["groups"]), 5)
        self.assertTrue(self.client.get(self.path+"/chrome/machines").json()["machines"][0]["busy"])
        def send(index, **values):
            return receive_results(self.service, "pc", {**job, "index": index, "type": "sales_result", **values})
        self.assertFalse(send(0, metrics={"12345678901234567890": {"units": 20}}))
        self.assertTrue(send(0, type="sales_captcha", waiting=True))
        self.assertTrue(self.client.get(path+"/progress").json()["waitingCaptcha"])
        self.assertTrue(send(0, metrics={"12345678901234567890": {"orders24h": 2}}))
        self.assertTrue(send(1, reason="AUTH_REQUIRED"))
        self.assertEqual(self.client.post(path+"/collect", json={**self.options, "action":"resume"}).status_code, 200)
        job = self.send.await_args.args[1]
        self.assertEqual(job["index"], 1)
        for index, (listing, orders, daily) in enumerate([
            ("222222", 0, 3), ("333333", 0, 4), ("444444", 1, 1)], 1):
            self.assertTrue(send(index, metrics={listing: {"orders24h": orders, "daily": daily}}))
        self.assertTrue(send(4, reason="NO_DATA", metrics={}))
        run = self.client.get(path).json()
        self.assertEqual(run["covered"], 5)
        self.assertEqual([r["gid"] for r in run["rows"]], list("034217"))
        self.assertIsNone(run["rows"][-1]["rank"])
        retry = self.client.post(self.create()+"/collect", json=self.options).json()
        self.assertEqual(retry["collection"]["cached"], 4)
        self.assertEqual(self.send.await_args.args[1]["groups"], [["555555"]])

import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient
from engine.distributed.coordinator_server import create_coordinator_app
from engine.distributed.protocol import AgentLimits, hello_message
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from engine.distributed.asin_discovery import Discovery, Run, Candidate, DiscoveryProfile
from engine.distributed.etsy_discovery import search_page, parse_seeds
from engine.etsy_presets import apply_etsy_profile


class EtsyFlowTests(unittest.TestCase):
    def test_store_catalog_keeps_source_intact_and_waits_for_wallet_evidence(self):
        variants = [{"options": {"Size": size, "Color": color}, "price": {"amount": 1}}
                    for size in ("Small", "Medium", "Wallet only") for color in ("Blue", "Red")]
        source = {"listingId": "12345678", "variants": variants, "title": "Leather Handbag",
                  "customization": {"textInputs": [{"maxLength": 30}]}, "variantMatrix": {"complete": True}}
        out = apply_etsy_profile(source, "preaurem")
        self.assertEqual(3, len(out["variants"]))
        self.assertEqual({48.90, 68.90, 99.90, 74.90, 94.90, 125.90}, {v["price"]["amount"] for v in out["etsyWalletCatalog"]["variants"]})
        self.assertEqual(3, len({v["id"] for v in out["variants"]}))
        self.assertEqual(6, len(source["variants"]))
        self.assertEqual(source["customization"], out["customization"])
        self.assertEqual(source, apply_etsy_profile(source, "default"))
        self.assertEqual(out, apply_etsy_profile(out, "preaurem"))

    def test_coordinator_fetches_etsy_and_only_assigns_ai_to_agent(self):
        api = "/api/v1/asin-discovery/preaureum"
        listing = {"asin": "12345678", "listingId": "12345678", "title": "Custom Handbag"}
        with tempfile.TemporaryDirectory() as folder, \
                patch("engine.distributed.asin_discovery.collections", return_value=[]), \
                patch("engine.distributed.asin_discovery.exact_index", return_value={}), \
                patch("engine.distributed.etsy_discovery.search_page", return_value={"rows": [listing], "more": False}) as search:
            app = create_coordinator_app(database_url="sqlite:///" + str(Path(folder) / "test.db"), operator_auth_disabled=True)
            with TestClient(app) as client, client.websocket_connect("/api/v1/worker/connect") as ws:
                ws.send_json(hello_message(client_id="alpha", display_name="Alpha", available_slots=1,
                                           max_concurrent_inputs=1, limits=AgentLimits()))
                self.assertEqual("hello_ack", ws.receive_json()["type"])
                heartbeat = {"type": "heartbeat", "capabilities": {"amazon": True, "etsy": True},
                             "discoveryRelevance": True, "discoveryModels": {"codex": ["test"]},
                             "availableSlots": 1, "status": "online", "appliedExecutionState": "RUNNING", "running": [],
                             "machineCli": {"version": 1, "etsyDiscovery": True, "seoDefault": "codex",
                                "runners": {"codex": {"model": "test", "effort": None, "discovery": "", "seo": ""}}}}

                def wait_for(check):
                    for _ in range(100):
                        snapshot = client.get(api + "?sourcePlatform=etsy").json()
                        if check(snapshot):
                            return snapshot
                        time.sleep(.03)
                    self.fail(str(snapshot.get("run")))

                ws.send_json(heartbeat)
                wait_for(lambda s: s["machines"])
                run = client.post(api, json={"sourcePlatform": "etsy", "agent": "alpha",
                                              "keyword": "custom leather handbag", "target": 1})
                run.raise_for_status()
                for phase in ("queries", "assessments"):
                    ws.send_json(heartbeat)
                    for _ in range(16):
                        frame = ws.receive_json()
                        if frame["type"] == "discovery_assignment":
                            break
                    self.assertEqual("etsy", frame["sourcePlatform"])
                    self.assertEqual([] if phase == "queries" else ["12345678"], [p["asin"] for p in frame["products"]])
                    ws.send_json({"type": "discovery_result", "id": frame["id"], "lease": frame["lease"],
                                  phase: ["handbag"] if phase == "queries" else {"12345678": {"fit": "match", "reason": "bag"}}})
                    if phase == "queries":
                        wait_for(lambda s: s["run"]["status"] == "queued")
                        ws.send_json(heartbeat)
                        wait_for(lambda s: search.called and s["run"]["status"] == "queued")
                done = wait_for(lambda s: s["run"]["status"] == "done")
                self.assertEqual(1, done["run"]["matched"])
                search.assert_called_once()

    def test_store_specific_catalog_accepts_manual_product_type(self):
        source = {"listingId": "12345678", "variants": [{"options": {"Design": "Moon"}}],
                  "variantMatrix": {"complete": True}}
        for profile, product_type in [("jeminise", "Bedding"), ("jeminise", "Blanket"), ("chillgen", "Doormat")]:
            with self.subTest(profile=profile, product_type=product_type):
                product = apply_etsy_profile(source, profile, product_type)
                self.assertEqual(profile, product["etsyPriceProfile"])
                self.assertGreater(len(product["variants"]), 1)
                for variant in product["variants"]:
                    self.assertNotIn("Design", variant["options"])
                    self.assertGreater(variant["price"]["amount"], 0)
                    self.assertLessEqual(len(variant["options"]), 3)

    def test_seeds_and_search(self):
        self.assertEqual(parse_seeds(["https://www.etsy.com/listing/12345678/name", "12345678"]), ["12345678"])
        auth = Mock()
        auth.request_json.side_effect = [({"count": 2, "results": [{"listing_id": 12345678},
            {"listing_id": 12345679, "listing_type": "download"}]}, {}),
            ({"results": [{"listing_id": 12345678, "title": "Handbag", "images": [
                {"url_570xN": "https://i.etsystatic.com/x.jpg"}], "is_personalizable": True}]}, {})]
        page = search_page(auth, "custom leather handbag", 1)
        self.assertEqual(["12345678"], [r["listingId"] for r in page["rows"]])
        self.assertFalse(page["more"])
        self.assertTrue(page["rows"][0]["personalizable"])

    def test_store_source_isolation_and_target(self):
        engine = create_engine("sqlite://")
        for cls in (Run, Candidate, DiscoveryProfile):
            cls.__table__.create(engine)
        store = Mock()
        service = Discovery(sessionmaker(engine), store)
        service.register_models("agent", {"codex": ["m"]}, {})
        service.fleet.machines["agent"] = {"etsyDiscovery": True}
        with service.sessions.begin() as db:
            db.add(Run(id="r", store="test", agent="agent", status="running", lease="l", created=1, state={
                "sourcePlatform": "etsy", "mode": "keyword_only", "keyword": "purse", "queries": ["purse"],
                "index": 0, "page": 1, "pages": 0, "dry": 0, "target": 1, "screening": True,
                "runner": "codex", "model": "m", "niche": "bag", "request": "purse", "collections": []}))
        ids = ["11111111", "22222222", "33333333", "44444444"]
        lease = service.receive("agent", {"id": "r", "lease": "l", "more": True,
            "rows": [{"asin": lid, "listingId": lid, "title": "Purse"} for lid in ids]})
        store.filter_etsy_activity.return_value = {"activity": [
            {"listingId": lid, "status": "processing" if lid == ids[1] else "available"} for lid in ids]}
        with patch("engine.distributed.asin_discovery.exact_index", return_value={ids[0]: {"title": "old"}}):
            service.verify("r", lease=lease)
        work = service.claim("agent")
        self.assertEqual([ids[2]], [p["asin"] for p in work["products"]])
        service.receive("agent", {"id": "r", "lease": work["lease"],
            "assessments": {ids[2]: {"fit": "match", "reason": "bag"}}})
        service.fleet.machines.clear()
        self.assertIsNone(service.snapshot("test", "")["run"])
        latest = service.snapshot("test", "", "etsy")["run"]
        self.assertEqual((latest["status"], latest["matched"]), ("done", 1))

    def test_coordinator_surfaces_specific_etsy_auth_error_message(self):
        from engine.distributed.etsy_auth_store import EtsyAuthError

        api = "/api/v1/asin-discovery/preaureum"
        auth_error = EtsyAuthError(
            "Không thể giải mã thông tin xác thực Etsy (FFP_ETSY_TOKEN_ENCRYPTION_KEY không khớp).",
            code="ETSY_DECRYPT_FAILED",
            status_code=500,
        )
        with tempfile.TemporaryDirectory() as folder, \
                patch("engine.distributed.asin_discovery.collections", return_value=[]), \
                patch("engine.distributed.asin_discovery.exact_index", return_value={}), \
                patch("engine.distributed.etsy_discovery.search_page", side_effect=auth_error):
            app = create_coordinator_app(database_url="sqlite:///" + str(Path(folder) / "test.db"), operator_auth_disabled=True)
            with TestClient(app) as client, client.websocket_connect("/api/v1/worker/connect") as ws:
                ws.send_json(hello_message(client_id="alpha", display_name="Alpha", available_slots=1,
                                           max_concurrent_inputs=1, limits=AgentLimits()))
                self.assertEqual("hello_ack", ws.receive_json()["type"])
                heartbeat = {"type": "heartbeat", "capabilities": {"amazon": True, "etsy": True},
                             "discoveryRelevance": True, "discoveryModels": {"codex": ["test"]},
                             "availableSlots": 1, "status": "online", "appliedExecutionState": "RUNNING", "running": [],
                             "machineCli": {"version": 1, "etsyDiscovery": True, "seoDefault": "codex",
                                "runners": {"codex": {"model": "test", "effort": None, "discovery": "", "seo": ""}}}}

                def wait_for(check):
                    for _ in range(100):
                        snapshot = client.get(api + "?sourcePlatform=etsy").json()
                        if check(snapshot):
                            return snapshot
                        time.sleep(.03)
                    self.fail(str(snapshot.get("run")))

                ws.send_json(heartbeat)
                wait_for(lambda s: s["machines"])
                run = client.post(api, json={"sourcePlatform": "etsy", "agent": "alpha",
                                              "keyword": "custom leather handbag", "target": 1})
                run.raise_for_status()
                ws.send_json(heartbeat)
                for _ in range(16):
                    frame = ws.receive_json()
                    if frame["type"] == "discovery_assignment":
                        break
                ws.send_json({"type": "discovery_result", "id": frame["id"], "lease": frame["lease"],
                              "queries": ["handbag"]})
                wait_for(lambda s: s["run"]["status"] == "queued")
                ws.send_json(heartbeat)
                paused = wait_for(lambda s: s["run"] and s["run"]["status"] == "paused")
                self.assertIn("FFP_ETSY_TOKEN_ENCRYPTION_KEY", paused["run"]["reason"])

    def test_delete_etsy_run_notifies_agent_cli_activity_and_degraded_ram_agent_remains_usable(self):
        api = "/api/v1/asin-discovery/preaureum"
        with tempfile.TemporaryDirectory() as folder, \
                patch("engine.distributed.asin_discovery.collections", return_value=[]), \
                patch("engine.distributed.asin_discovery.exact_index", return_value={}):
            app = create_coordinator_app(database_url="sqlite:///" + str(Path(folder) / "test.db"), operator_auth_disabled=True)
            with TestClient(app) as client, client.websocket_connect("/api/v1/worker/connect") as ws:
                ws.send_json(hello_message(client_id="alpha", display_name="Máy công ty", available_slots=1,
                                           max_concurrent_inputs=3, limits=AgentLimits()))
                self.assertEqual("hello_ack", ws.receive_json()["type"])

                def send_hb(status, slots, *, resource_pressure=False, failures=0):
                    ws.send_json({
                        "type": "heartbeat",
                        "capabilities": {"amazon": True, "etsy": True},
                        "observability": {"workerHealth": {
                            "state": "degraded" if status == "degraded" else "healthy",
                            "resourcePressure": resource_pressure,
                            "failuresInWindow": failures,
                            "failureLimit": 5,
                        }},
                        "discoveryRelevance": True,
                        "discoveryModels": {"agy": ["gemini-4-hydrogen-low"]},
                        "discoveryEfforts": {"agy": {"gemini-4-hydrogen-low": {"levels": ["low"], "default": "low"}}},
                        "availableSlots": slots,
                        "status": status,
                        "appliedExecutionState": "RUNNING",
                        "running": [],
                        "machineCli": {
                            "version": 1, "etsyDiscovery": True, "maxSeoRunners": 2, "parallelDiscovery": True,
                            "seoDefault": "agy",
                            "runners": {"agy": {"model": "gemini-4-hydrogen-low", "effort": "low", "discovery": "", "seo": ""}},
                        },
                    })

                def wait_machine(predicate):
                    for _ in range(80):
                        snap = client.get(api + "?sourcePlatform=etsy").json()
                        machines = snap.get("machines") or []
                        if machines and predicate(machines[0]):
                            return machines[0]
                        time.sleep(0.03)
                    self.fail(str(snap.get("machines")))

                # 1. Degraded due to RAM pressure with 1 free slot MUST stay ready for CLI work
                send_hb("degraded", 1, resource_pressure=True, failures=0)
                m = wait_machine(lambda x: x["reason"] == "")
                self.assertEqual(m["lanes"][0]["reason"], "")

                # 2. Degraded due to RAM pressure with 0 free slots explains RAM/CPU clearly
                send_hb("degraded", 0, resource_pressure=True, failures=0)
                m = wait_machine(lambda x: "RAM/CPU" in x["reason"])
                self.assertIn("RAM/CPU", m["lanes"][0]["reason"])

                # 3. Degraded due to repeated failures stays blocked even with slots > 0
                send_hb("degraded", 2, resource_pressure=False, failures=5)
                m = wait_machine(lambda x: "lỗi liên tiếp" in x["reason"])
                self.assertIn("lỗi liên tiếp", m["lanes"][0]["reason"])

                # 4. Restore ready state, start Etsy run, then delete_run and confirm cli_activity deleted frame arrives
                send_hb("degraded", 1, resource_pressure=True, failures=0)
                wait_machine(lambda x: x["reason"] == "")
                run_id = client.post(api, json={"sourcePlatform": "etsy", "agent": "alpha",
                                                "keyword": "leather handbag", "target": 10}).json()["id"]
                send_hb("degraded", 1, resource_pressure=True, failures=0)
                for _ in range(16):
                    frame = ws.receive_json()
                    if frame["type"] == "discovery_assignment":
                        break
                self.assertEqual(frame["type"], "discovery_assignment")
                client.post(f"{api}/{run_id}", json={"action": "delete_run"}).raise_for_status()
                seen = []
                for _ in range(8):
                    msg = ws.receive_json()
                    seen.append(msg)
                    if msg.get("type") == "cli_activity" and msg.get("status") == "deleted":
                        break
                deleted_frames = [m for m in seen if m.get("type") == "cli_activity" and m.get("status") == "deleted"]
                self.assertEqual(len(deleted_frames), 1)
                self.assertEqual(deleted_frames[0]["sourcePlatform"], "etsy")
                self.assertEqual(deleted_frames[0]["id"], run_id)

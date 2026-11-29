import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from engine.distributed.coordinator_server import create_coordinator_app
from engine.distributed.protocol import AgentLimits, hello_message
from engine.distributed.discovery_worker import parse_results
from engine.distributed.asin_discovery import apply_page


class DiscoveryTests(unittest.TestCase):
    def test_reasoning_effort_uses_runner_specific_arguments(self):
        from engine.distributed.discovery_ai import effort_arguments
        self.assertEqual(effort_arguments("codex", "local", "high"), ["-c", 'model_reasoning_effort="high"'])
        self.assertEqual(effort_arguments("agy", "model-high", "high"), [])
        self.assertEqual(effort_arguments("agy", "model", "high"), ["--effort", "high"])
        self.assertEqual(effort_arguments("codex", "local", None), [])

    def test_search_card_only_and_pagination(self):
        html = """<div data-component-type="s-search-result" data-asin="B000000001">
            <h2>Brand Name</h2><a href="/dp/B000000001"><h2><span>Fishing rug</span></h2></a><img class="s-image" src="https://m.media-amazon.com/a.jpg">
            </div><div data-asin="B000000002">sidebar</div>
            <a class="s-pagination-next" href="/s?page=2">Next</a>"""
        rows, more = parse_results(html)
        self.assertEqual([(row["asin"], row["title"]) for row in rows], [("B000000001", "Fishing rug")])
        self.assertTrue(more)

    def test_handbag_with_conflicting_shape_requires_photo(self):
        from engine.distributed.discovery_worker import needs_photo
        title = "Personalized Christmas Leather Handbag - Winter Tote Bag"
        self.assertTrue(needs_photo({"seed": "leather handbag christmas"}, title, {"fit": "match"}))
        self.assertFalse(needs_photo({"seed": "leather tote"}, title, {"fit": "match"}))
        self.assertFalse(needs_photo({"seed": "leather handbag christmas"}, title, {"fit": "reject"}))

    def test_unknown_layout_is_not_an_empty_page(self):
        with self.assertRaises(ValueError):
            parse_results("<html>Unexpected layout</html>")

    def test_duplicate_query_keeps_first_match_and_all_keywords(self):
        rows = {}
        page = [{"asin": asin, "title": "Rug", "image": "", "collection": "Fishing"}
                for asin in ["B000000001", "B000000002"]]
        apply_page(rows, page, "fishing rug")
        rows["B000000001"]["status"] = "existing"
        apply_page(rows, page[:1], "angler rug")
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows["B000000001"]["keywords"], ["fishing rug", "angler rug"])
        self.assertEqual(rows["B000000001"]["status"], "existing")
        self.assertEqual(rows["B000000002"]["status"], "unknown")

    def test_socket_resume_exact_matches_review_history_and_store_isolation(self):
        import time
        heartbeat = {"type": "heartbeat", "capabilities": {"amazon": True}, "discoveryRelevance": True, "discoveryModels": {"codex": ["local"]},
                     "discoveryEfforts": {"codex": {"local": {"levels": ["low", "high"], "default": "low"}}},
                     "availableSlots": 1, "status": "online", "running": []}
        draft = {"title": "Draft rug", "adminUrl": "https://example.myshopify.com/admin/products/123", "status": "DRAFT"}
        api = "/api/v1/asin-discovery/test"
        def wait_until(predicate):
            for _ in range(120):
                value = predicate()
                if value:
                    return value
                time.sleep(.025)
            self.fail("Discovery did not reach expected state")

        with tempfile.TemporaryDirectory() as directory, patch("engine.distributed.asin_discovery.collections", return_value=["Fishing"]), patch(
            "engine.distributed.asin_discovery.exact_index", side_effect=[ValueError("offline"), {"B000000001": draft}, {}]):
            app = create_coordinator_app(database_url="sqlite:///" + str(Path(directory) / "test.db"), operator_auth_disabled=True)
            with TestClient(app) as client, client.websocket_connect("/api/v1/worker/connect") as ws:
                ws.send_json(hello_message(client_id="agent-1", display_name="Windows", available_slots=1,
                             max_concurrent_inputs=1, limits=AgentLimits()))
                self.assertEqual(ws.receive_json()["type"], "hello_ack")
                ws.send_json(heartbeat)
                wait_until(lambda: client.get(api).json()["agents"])
                payload = {"agent": "agent-1", "keyword": "fishing rug", "target": 1, "runner": "codex", "model": "local"}
                self.assertEqual(client.post(api, json={**payload, "effort": "ultra"}).status_code, 409)
                payload["effort"] = "high"
                rid = client.post(api, json=payload).json()["id"]
                uri = api + "/" + rid
                def next_assignment():
                    ws.send_json(heartbeat)
                    msg = ws.receive_json()
                    while msg["type"] == "work_available":
                        msg = ws.receive_json()
                    self.assertEqual(msg["type"], "discovery_assignment")
                    return msg
                def finish(work, **result):
                    ws.send_json({"type": "discovery_result", "id": rid, "lease": work["lease"], **result})
                plan = next_assignment()
                self.assertEqual(plan["effort"], "high")
                self.assertEqual(plan["seed"], "fishing rug")
                finish(plan, queries=["angler rug", "Fishing Rug"])
                page = next_assignment()
                self.assertEqual(page["keyword"], "fishing rug")
                client.post(uri, json={"action": "stop"}).raise_for_status()
                self.assertEqual(ws.receive_json()["type"], "discovery_cancel")
                finish(page, rows=[], more=False)
                client.post(uri, json={"action": "resume"}).raise_for_status()
                page = next_assignment()
                finish(page, rows=[{"asin": asin, "title": "Fishing rug", "collection": "Fishing"} for asin in
                                  ("B000000001", "B000000002", "B000000003")], more=True)
                classify = next_assignment()
                self.assertEqual(len(classify["products"]), 3)
                finish(classify, error="CLI quota")
                wait_until(lambda: client.get(api).json()["run"]["status"] == "paused")
                self.assertEqual(len(client.get(api).json()["rows"]), 3)
                client.post(uri, json={"action": "resume"}).raise_for_status()
                retry = next_assignment()
                self.assertEqual(retry["effort"], "high")
                self.assertEqual(retry["products"], classify["products"])
                finish(retry, assessments={a: {"fit": fit, "reason": "Test evidence", "collection": "Fishing"} for a, fit in
                        [("B000000001","match"), ("B000000002","review"), ("B000000003","reject")]})
                wait_until(lambda: client.get(api).json()["run"]["status"] == "paused")
                self.assertTrue(all(r["status"] == "unknown" for r in client.get(api).json()["rows"]))
                client.post(uri, json={"action": "retry"}).raise_for_status()
                state = client.get(api).json()
                self.assertEqual(state["run"]["status"], "queued")
                page = next_assignment()
                finish(page, rows=[{"asin": "B000000004", "title": "Fishing rug"}], more=False)
                finish(next_assignment(), assessments={"B000000004": {"fit":"match","collection":"Fishing","reason":"Fishing design"}})
                state = wait_until(lambda: (s if (s := client.get(api).json())["run"]["status"] == "done" else None))
                self.assertEqual(state["rows"][0]["shopify"], draft)
                self.assertEqual(state["rows"][3]["status"], "missing")
                for action in ("select", "exported", "select", "dismissed"):
                    client.post(uri, json={"action": action, "asins": ["B000000001", "B000000002", "B000000003", "B000000004"]}).raise_for_status()
                rows = client.get(api).json()["rows"]
                self.assertEqual(rows[0]["decision"], "")
                self.assertEqual(rows[1]["decision"], "")
                self.assertEqual(rows[2]["decision"], "")
                self.assertEqual(set(rows[3]["history"]), {"exported", "dismissed"})
                self.assertEqual(client.get("/api/v1/asin-discovery/other", params={"runId": rid}).status_code, 404)
                self.assertEqual(client.post("/api/v1/asin-discovery/other/" + rid, json={"action": "clear"}).status_code, 404)
                for action in ("remove_results", "delete_run"):
                    self.assertEqual(client.post("/api/v1/asin-discovery/other/" + rid,
                                     json={"action": action, "asins": ["B000000002"]}).status_code, 404)
                self.assertEqual(client.get(api).json()["rows"], rows)
                client.post(uri, json={"action": "remove_results", "asins": ["B000000002", "B000000004"]}).raise_for_status()
                client.post(uri, json={"action": "select", "asins": ["B000000004"]}).raise_for_status()
                self.assertEqual([r["asin"] for r in client.get(api).json()["rows"]], ["B000000001", "B000000003"])
                client.post(uri, json={"action": "delete_run"}).raise_for_status()
                self.assertEqual(client.get(api).json()["runs"], [])
                self.assertIsNone(client.get(api).json()["run"])
                self.assertEqual(client.post(uri, json={"action": "resume"}).status_code, 404)
                rid = client.post(api, json=payload).json()["id"]
                active = next_assignment()
                uri = api + "/" + rid
                client.post(uri, json={"action": "delete_run"}).raise_for_status()
                self.assertEqual(ws.receive_json()["type"], "discovery_cancel")
                finish(active, queries=["late keyword"])
                client.post(uri, json={"action": "delete_run"}).raise_for_status()
                self.assertEqual(client.get(api).json()["runs"], [])

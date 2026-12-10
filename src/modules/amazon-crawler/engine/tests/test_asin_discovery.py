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

    def test_page_budget_stops_exactly_after_verified_matches(self):
        from sqlalchemy import create_engine
        from sqlalchemy.orm import sessionmaker
        from engine.distributed.asin_discovery import Discovery, Run, Candidate
        from unittest.mock import Mock

        for target, pages, verdicts, expected_sizes, expected_count in (
            (10, [60], [7, 2, 1], [10, 3, 1], 10),
            (100, [60, 60], [], [12, 12, 12, 12, 10, 12, 12, 12, 6], 100),
            (None, [18], [], [12, 4], 16),
            (100, [18], [], [12, 4], 16),
        ):
            with self.subTest(target=target, pages=pages):
                engine = create_engine("sqlite://")
                for model in (Run, Candidate):
                    model.__table__.create(engine)
                service = Discovery(sessionmaker(engine), Mock())
                service.register_models("agent", {"agy":["local"]}, {})
                service.store.filter_asin_activity.side_effect = lambda store, ids: {
                    "entries": [{"asin": asin, "status": "unknown"} for asin in ids]}
                with service.sessions.begin() as db:
                    db.add(Run(id="run", store="store", agent="agent", status="queued", created=1, state={
                        "queries":["keyword"], "index":0, "page":1, "pages":0, "dry":0, "target":target,
                        "screening":True, "runner":"agy","model":"local","niche":"","request":"","collections":[]}))
                sizes, seen, page_index = [], set(), 0
                with patch("engine.distributed.asin_discovery.exact_index", return_value={
                        "B000000000":{"title":"already listed"}}):
                    while (work := service.claim("agent")):
                        if work["products"]:
                            ids = [r["asin"] for r in work["products"]]
                            self.assertNotIn("B000000000", ids)
                            self.assertFalse(seen.intersection(ids))
                            seen.update(ids)
                            accepted = verdicts[len(sizes)] if verdicts else len(ids)
                            sizes.append(len(ids))
                            reply = {"assessments": {asin: {"fit":"match" if n < accepted else "review",
                                     "reason":"test", "collection":""} for n, asin in enumerate(ids)}}
                        else:
                            size = pages[page_index]
                            rows = [{"asin":f"B{n:09}", "title":"Fixture"} for n in range(page_index*60, page_index*60+size-1)]
                            page_index += 1
                            reply = {"rows":[*rows, rows[0]], "more":page_index < len(pages)}
                        lease = service.receive("agent", {**reply,"id":"run","lease":work["lease"]})
                        if lease:
                            service.verify("run", lease=lease)
                with service.sessions() as db:
                    self.assertEqual(db.get(Run,"run").status, "done")
                    self.assertEqual(sum(row.details["fit"] == "match" for row in db.query(Candidate)), expected_count)
                self.assertEqual(sizes, expected_sizes)
                engine.dispose()

    def test_two_connected_agents_only_selected_runner_receives_discovery_and_probe_is_non_mutating(self):
        import time
        from contextlib import ExitStack
        with tempfile.TemporaryDirectory() as directory, patch("engine.distributed.asin_discovery.collections", return_value=[]):
            app = create_coordinator_app(database_url="sqlite:///" + str(Path(directory) / "test.db"), operator_auth_disabled=True)
            with TestClient(app) as client, ExitStack() as stack:
                api = "/api/v1/asin-discovery/test"
                probe = "/api/v1/worker/seo-cli/probe/"
                self.assertEqual(client.post(probe + "progress").json()["protocol"], "ffp-cli-probe-v1")
                self.assertEqual(client.post(probe + "mcp", json={"method": "tools/call", "id": 1}).status_code, 400)
                self.assertEqual(client.post(probe + "mcp", json={"method": "initialize", "id": 1}).status_code, 200)
                self.assertEqual(client.post("/api/v1/worker/seo-cli/00000000-0000-0000-0000-000000000001/progress").status_code, 403)
                sockets = {}
                for runner in ("codex", "agy"):
                    ws = stack.enter_context(client.websocket_connect("/api/v1/worker/connect"))
                    ws.send_json(hello_message(client_id=runner, display_name=runner.upper(), available_slots=1,
                                 max_concurrent_inputs=1, limits=AgentLimits()))
                    self.assertEqual(ws.receive_json()["type"], "hello_ack")
                    heartbeat = {"type": "heartbeat", "capabilities": {"amazon": True}, "discoveryRelevance": True,
                                 "discoveryModels": {runner: ["fixture"]}, "availableSlots": 1, "status": "online",
                                 "appliedExecutionState": "RUNNING", "running": [], "machineCli": {"version": 1,
                                 "seoDefault": runner, "runners": {runner: {"model": "fixture", "effort": None,
                                 "discovery": "", "seo": ""}}}}
                    ws.send_json(heartbeat)
                    sockets[runner] = (ws, heartbeat)
                for _ in range(120):
                    if len(client.get(api).json()["agents"]) == 2:
                        break
                    time.sleep(.025)
                self.assertEqual(len(client.get(api).json()["agents"]), 2)
                request = {"keyword": "winter rug", "target": 3, "runner": "agy"}
                first = client.post(api, json=request)
                first.raise_for_status()
                self.assertEqual(client.post(api, json=request).status_code, 409)
                ws, heartbeat = sockets["agy"]
                ws.send_json(heartbeat)
                for _ in range(8):
                    frame = ws.receive_json()
                    if frame["type"] == "discovery_assignment":
                        break
                self.assertEqual((frame["type"], frame["id"], frame["store"], frame["runner"], frame["model"]),
                                 ("discovery_assignment", first.json()["id"], "test", "agy", "fixture"))
                ws.send_json({"type": "discovery_result", "id": frame["id"], "lease": frame["lease"], "error": "fixture error"})
                for _ in range(8):
                    frame = ws.receive_json()
                    if frame["type"] == "cli_activity":
                        break
                self.assertEqual((frame["status"], frame["reason"]), ("paused", "fixture error"))

    def test_machine_selection_uses_its_local_cli_and_never_falls_back_to_another_machine(self):
        import time
        from contextlib import ExitStack

        api = "/api/v1/asin-discovery/test"
        with tempfile.TemporaryDirectory() as folder, patch("engine.distributed.asin_discovery.collections", return_value=[]) as catalog:
            app = create_coordinator_app(database_url="sqlite:///" + str(Path(folder) / "test.db"), operator_auth_disabled=True)
            with TestClient(app) as client, ExitStack() as stack:
                sockets = {}
                for name in ("alpha", "beta"):
                    ws = stack.enter_context(client.websocket_connect("/api/v1/worker/connect"))
                    ws.send_json(hello_message(client_id=name, display_name=name.title(), available_slots=1,
                                               max_concurrent_inputs=1, limits=AgentLimits()))
                    self.assertEqual(ws.receive_json()["type"], "hello_ack")
                    models = {cli: [f"{cli}-{name}"] for cli in ("agy", "codex")}
                    heartbeat = {"type": "heartbeat", "capabilities": {"amazon": True}, "discoveryRelevance": True,
                                 "discoveryModels": models, "availableSlots": 1, "status": "online",
                                 "appliedExecutionState": "RUNNING", "running": [], "machineCli": {"version": 1,
                                 "seoDefault": "agy" if name == "beta" else "codex", "runners": {
                                     cli: {"model": choices[0], "effort": None, "discovery": "", "seo": ""}
                                     for cli, choices in models.items()}}}
                    ws.send_json(heartbeat)
                    sockets[name] = (ws, heartbeat)
                for _ in range(120):
                    snapshot = client.get(api).json()
                    if len(snapshot["agents"]) == 2 and len(snapshot["machines"]) == 2:
                        break
                    time.sleep(.025)
                machines = {machine["id"]: machine for machine in snapshot["machines"]}
                self.assertEqual((machines["beta"]["name"], machines["beta"]["runner"], machines["beta"]["model"],
                                  machines["beta"]["reason"]), ("Beta", "agy", "agy-beta", ""))
                request = {"agent": "beta", "keyword": "winter rugs"}
                self.assertEqual(client.post(api, json={"keyword": "winter rugs"}).status_code, 422)
                self.assertEqual(client.post(api, json={**request, "agent": "offline"}).status_code, 409)
                catalog.assert_not_called()
                run = client.post(api, json=request)
                run.raise_for_status()
                uri = api + "/" + run.json()["id"]
                self.assertEqual(client.post(api, json=request).status_code, 409)
                self.assertTrue(next(m for m in client.get(api).json()["machines"] if m["id"] == "beta")["reason"])
                self.assertEqual(catalog.call_count, 1)
                ws, heartbeat = sockets["beta"]
                ws.send_json(heartbeat)
                for _ in range(8):
                    frame = ws.receive_json()
                    if frame["type"] == "discovery_assignment":
                        break
                self.assertEqual((frame["type"], frame["id"], frame["runner"], frame["model"]),
                                 ("discovery_assignment", run.json()["id"], "agy", "agy-beta"))
                ws.close()
                for _ in range(120):
                    snapshot = client.get(api).json()
                    if snapshot["run"]["status"] == "paused" and len(snapshot["machines"]) == 1:
                        break
                    time.sleep(.025)
                self.assertEqual([m["id"] for m in snapshot["machines"]], ["alpha"])
                self.assertEqual(client.post(uri, json={"action": "resume"}).status_code, 409)
                self.assertEqual(client.get(api).json()["run"]["agent"], "beta")
                client.post(uri, json={"action": "resume", "agent": "alpha"}).raise_for_status()
                resumed = client.get(api).json()["run"]
                self.assertEqual((resumed["id"], resumed["agent"], resumed["runner"], resumed["model"]),
                                 (run.json()["id"], "alpha", "codex", "codex-alpha"))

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
                older_machine = client.get(api).json()["machines"][0]
                self.assertEqual(older_machine["id"], "agent-1")
                self.assertIsNone(older_machine["runner"])
                self.assertIn("Cập nhật Windows Agent", older_machine["reason"])
                self.assertEqual(client.post(api, json={"agent": "agent-1", "keyword": "winter rugs"}).status_code, 409)
                payload = {"agent": "agent-1", "keyword": "fishing rug", "target": 1, "runner": "codex", "model": "local"}
                self.assertEqual(client.post(api, json={**payload, "effort": "ultra"}).status_code, 409)
                payload["effort"] = "high"
                rid = client.post(api, json=payload).json()["id"]
                uri = api + "/" + rid
                def next_assignment():
                    ws.send_json(heartbeat)
                    msg = ws.receive_json()
                    while msg["type"] == "work_available":
                        ws.send_json(heartbeat)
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
                self.assertTrue(client.get(api).json()["run"]["canResumeWithSavedCli"])
                client.post(uri, json={"action": "resume", "agent": "agent-1"}).raise_for_status()
                page = next_assignment()
                finish(page, rows=[{"asin": asin, "title": "Fishing rug", "collection": "Fishing"} for asin in
                                  ("B000000001", "B000000002", "B000000003")], more=False)
                wait_until(lambda: client.get(api).json()["run"]["status"] == "paused")
                self.assertTrue(all(r["status"] == "unknown" for r in client.get(api).json()["rows"]))
                client.post(uri, json={"action": "retry"}).raise_for_status()
                classify = next_assignment()
                self.assertEqual([r["asin"] for r in classify["products"]], ["B000000002"])
                finish(classify, error="CLI quota")
                wait_until(lambda: client.get(api).json()["run"]["status"] == "paused")
                client.post(uri, json={"action": "resume"}).raise_for_status()
                retry = next_assignment()
                self.assertEqual(retry["products"], classify["products"])
                self.assertEqual(retry["effort"], "high")
                finish(retry, assessments={"B000000002": {"fit":"review","reason":"Insufficient evidence","collection":""}})
                classify = next_assignment()
                self.assertEqual([r["asin"] for r in classify["products"]], ["B000000003"])
                finish(classify, assessments={"B000000003": {"fit":"reject","reason":"Wrong type","collection":""}})
                page = next_assignment()
                self.assertEqual((page["keyword"], page["page"]), ("angler rug", 1))
                finish(page, rows=[{"asin": "B000000002", "title": "Duplicate"}, {"asin": "B000000004", "title": "Fishing rug"}], more=False)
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
                client.post(uri, json={"action": "approve_review", "asins": ["B000000002", "B000000003"]}).raise_for_status()
                promoted_state = client.get(api).json()
                promoted_by_asin = {r["asin"]: r for r in promoted_state["rows"]}
                self.assertEqual(promoted_by_asin["B000000002"]["fit"], "match")
                self.assertEqual(promoted_by_asin["B000000003"]["fit"], "reject")
                self.assertEqual(promoted_state["run"]["matched"], 2)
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

    def test_approve_review_verifies_unknown_status_against_shopify(self):
        from sqlalchemy import create_engine
        from sqlalchemy.orm import Session
        from engine.distributed.discovery_models import DiscoveryCandidate, DiscoveryRun
        existing_product = {"title": "Already Live", "status": "ACTIVE", "adminUrl": "https://test.myshopify.com/admin/products/9"}
        with tempfile.TemporaryDirectory() as directory, patch(
            "engine.distributed.asin_discovery.exact_index",
            return_value={"B000000012": existing_product},
        ):
            db_url = "sqlite:///" + str(Path(directory) / "test.db")
            app = create_coordinator_app(database_url=db_url, operator_auth_disabled=True)
            with TestClient(app) as client:
                engine = create_engine(db_url)
                with Session(engine) as session, session.begin():
                    session.add(DiscoveryRun(
                        id="run-legacy",
                        created=1700000000,
                        store="jeminise",
                        agent="agent-1",
                        status="paused",
                        state={
                            "screening": True, "runner": "agy", "model": "local", "niche": "bag",
                            "request": "handbag", "target": 10, "collections": [], "queries": ["handbag"],
                            "index": 0, "page": 1, "pages": 1, "dry": 0, "reason": "", "matched": 0,
                        },
                    ))
                    session.add(DiscoveryCandidate(
                        run_id="run-legacy",
                        store="jeminise",
                        asin="B000000011",
                        details={"asin": "B000000011", "title": "New Bag", "image": "", "collection": "", "fit": "review", "keywords": ["handbag"], "status": "unknown"},
                    ))
                    session.add(DiscoveryCandidate(
                        run_id="run-legacy",
                        store="jeminise",
                        asin="B000000012",
                        details={"asin": "B000000012", "title": "Existing Bag", "image": "", "collection": "", "fit": "review", "keywords": ["handbag"], "status": "unknown"},
                    ))
                uri = "/api/v1/asin-discovery/jeminise/run-legacy"
                client.post(uri, json={"action": "approve_review", "asins": ["B000000011", "B000000012"]}).raise_for_status()
                snapshot = client.get("/api/v1/asin-discovery/jeminise", params={"runId": "run-legacy"}).json()
                by_asin = {r["asin"]: r for r in snapshot["rows"]}
                self.assertEqual(by_asin["B000000011"]["fit"], "match")
                self.assertEqual(by_asin["B000000011"]["status"], "missing")
                self.assertEqual(by_asin["B000000012"]["fit"], "match")
                self.assertEqual(by_asin["B000000012"]["status"], "existing")
                self.assertEqual(by_asin["B000000012"]["shopify"], existing_product)
                self.assertEqual(snapshot["run"]["matched"], 1)
                client.post(uri, json={"action": "select", "asins": ["B000000011"]}).raise_for_status()
                selected_by_asin = {r["asin"]: r for r in client.get("/api/v1/asin-discovery/jeminise", params={"runId": "run-legacy"}).json()["rows"]}
                self.assertEqual(selected_by_asin["B000000011"]["decision"], "selected")

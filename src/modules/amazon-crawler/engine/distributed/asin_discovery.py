"""Durable, store-scoped discovery cursor. Only the holder of a page lease may advance it."""
import re
import time
import uuid
from sqlalchemy import delete, func, select
from fastapi import HTTPException
from .discovery_models import DiscoveryCandidate as Candidate, DiscoveryProfile, DiscoveryRun as Run
from .discovery_shopify import collections, exact_index
from .cli_fleet import CliFleet

ASIN = re.compile(r"[A-Z0-9]{10}")
MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}")


def catalog(value):
    if not isinstance(value, dict):
        return {}
    return {cli: [m for m in models[:128] if isinstance(m, str) and MODEL.fullmatch(m)]
            for cli, models in value.items() if cli in ("codex", "agy") and isinstance(models, list)}


def model_catalog(models, capabilities):
    models = catalog(models)
    capabilities = capabilities if isinstance(capabilities, dict) else {}
    details = {}
    for cli, names in models.items():
        offered = capabilities.get(cli)
        if not isinstance(offered, dict):
            continue
        details[cli] = {}
        for name in names:
            spec = offered.get(name)
            if not isinstance(spec, dict) or not isinstance(spec.get("levels"), list):
                continue
            levels = list(dict.fromkeys(level for level in spec["levels"][:16]
                                        if isinstance(level, str) and re.fullmatch(r"[a-z][a-z0-9_-]{0,23}", level)))
            if levels:
                default = spec.get("default")
                details[cli][name] = {"levels": levels, "default": default if default in levels else None}
    return models, details


def apply_page(rows, page, keyword):
    for item in page:
        asin = item.get("asin")
        if not isinstance(asin, str) or not ASIN.fullmatch(asin) or not isinstance(item.get("title"), str):
            raise ValueError("Dòng sản phẩm Amazon không hợp lệ.")
        if asin not in rows:
            rows[asin] = {"asin": asin, "title": item["title"][:600], "image": str(item.get("image") or "")[:1500],
                          "collection": "", "fit": "pending", "keywords": [], "status": "unknown"}
        if keyword not in rows[asin]["keywords"]:
            rows[asin]["keywords"] = [*rows[asin]["keywords"], keyword]


def locked(session, run_id):
    run = session.scalar(select(Run).where(Run.id == run_id).with_for_update())
    if not run:
        raise HTTPException(404, "Không tìm thấy lượt tìm ASIN.")
    return run


class Discovery:
    def __init__(self, sessions, store, fleet=None):
        self.fleet = fleet or CliFleet()
        self.sessions = sessions
        self.store = store
        self.agents = {}
        self.efforts = {}
        self.agent_names = {}

    def register_models(self, agent, models, capabilities):
        self.agents[agent], self.efforts[agent] = model_catalog(models, capabilities)

    def supports(self, agent, runner, model, effort):
        return model in self.agents.get(agent, {}).get(runner, []) and (
            effort is None or effort in self.efforts.get(agent, {}).get(runner, {}).get(model, {}).get("levels", []))

    def can_resume_with_saved_cli(self, run):
        return (run.status == "paused" and not run.state.get("managedCli") and run.agent not in self.fleet.machines
                and self.supports(run.agent, run.state["runner"], run.state["model"], run.state.get("effort")))

    def choose_machine(self, db, *, agent, runner=None):
        # A selected machine uses its local CLI configuration; an optional runner selects a specific CLI lane.
        chosen, execution = self.fleet.choose(db, "discovery", agent=agent, runner=runner)
        if agent:
            if not self.supports(chosen, execution["runner"], execution["model"], execution["effort"]):
                raise HTTPException(409, "Máy đã chọn chưa xác nhận cấu hình CLI cho tác vụ tìm ASIN.")
            execution["agentPinned"] = True
        execution["managedCli"] = True
        return chosen, execution

    def start(self, store, body):
        agent, runner, model = body.agent, body.runner, body.model
        if not body.keyword and not body.niche:
            raise HTTPException(422, "Hãy nhập từ khóa muốn tìm.")
        if not agent and not runner:
            raise HTTPException(422, "Hãy chọn máy xử lý để bắt đầu tìm ASIN.")
        legacy = bool(agent and runner and model and agent not in self.fleet.machines)
        if legacy and not self.supports(agent, runner, model, body.effort):
            raise HTTPException(409, "Agent, model hoặc mức suy luận đã chọn chưa khả dụng.")
        if not legacy:
            # Report unavailable machines before contacting Shopify. Recheck under lock when reserving.
            with self.sessions() as db:
                self.choose_machine(db, agent=agent, runner=runner)
        try:
            titles = collections(store)
        except (ValueError, KeyError, TypeError) as error:
            raise HTTPException(502, "Chưa tải được collection của store. Hãy thử lại.") from error
        with self.fleet.lock, self.sessions.begin() as session:
            execution = {"runner": runner, "model": model, "effort": body.effort}
            if not legacy:
                agent, execution = self.choose_machine(session, agent=body.agent, runner=runner)
            run = Run(id=uuid.uuid4().hex, created=int(time.time()), store=store, agent=agent, status="queued",
                      state={"screening": True, "seed": body.keyword, **execution, "niche": body.niche or "", "request": body.keyword or body.request,
                             "target": body.target, "collections": titles, "queries": [], "index": 0,
                             "page": 1, "pages": 0, "dry": 0, "reason": ""})
            session.add(run)
            return run.id

    def assigned_agent(self, run_id):
        with self.sessions() as db:
            return db.scalar(select(Run.agent).where(Run.id == run_id))

    def activity(self, run_id):
        with self.sessions() as db:
            run = db.get(Run, run_id)
            if run is None:
                return None
            s = run.state
            return {"type": "cli_activity", "kind": "discovery", "id": run.id, "store": run.store, "agent": run.agent,
                    "status": run.status, "reason": s.get("reason", ""), "runner": s["runner"],
                    "model": s["model"], "matched": s.get("matched", 0), "target": s.get("target"),
                    "keyword": s.get("lastKeyword") or s.get("seed"), "displayPage": s.get("lastPage", s["page"])}

    def claim(self, agent):
        return self.claim_and_report(agent)[0]

    def claim_and_report(self, agent, occupied=()):
        with self.sessions.begin() as session:
            run = session.scalar(select(Run).where(Run.agent == agent, Run.status == "queued")
                                 .order_by(Run.created, Run.id).limit(1).with_for_update(skip_locked=True))
            if not run:
                return None, None
            state = run.state
            if state["runner"] in occupied:
                return None, None
            if not self.supports(agent, state["runner"], state["model"], state.get("effort")):
                run.status = "paused"
                run.state = {**state, "reason": "Model đã ngắt kết nối. Kiểm tra CLI trên máy Windows."}
                return None, run.id
            if state.get("pending") and "assessmentLimit" not in state:
                # Queued pages saved by older servers still need their Shopify precheck.
                run.status, run.lease = "checking", uuid.uuid4().hex
                run_id, lease = run.id, run.lease
            else:
                run.status, run.lease = "running", uuid.uuid4().hex
                products = []
                keyword = None
                if state.get("pending"):
                    records = session.scalars(select(Candidate).where(Candidate.run_id == run.id, Candidate.asin.in_(state["pending"][:state["assessmentLimit"]])).order_by(Candidate.asin))
                    products = [{"asin": r.asin, "title": r.details["title"], "image": r.details.get("image", "")} for r in records]
                    keyword = state["lastKeyword"]
                elif state["queries"]:
                    keyword = state["queries"][state["index"]]
                return {"type": "discovery_assignment", "id": run.id, "lease": run.lease, "store": run.store, "matched": state.get("matched", 0),
                        "displayPage": state.get("lastPage", state["page"]) if products else state["page"], "products": products,
                        **{k: state[k] for k in ("niche", "request", "target", "collections", "runner", "model", "page")},
                        "seed": state.get("seed"), "keyword": keyword, "effort": state.get("effort")}, run.id
        self.verify(run_id, lease=lease)
        return None, run_id

    def disconnected(self, agent):
        with self.sessions.begin() as session:
            for run in session.scalars(select(Run).where(Run.agent == agent, Run.status.in_(["running", "queued"])).with_for_update()):
                run.lease, run.status = "", "paused"
                run.state = {**run.state, "reason": "Agent mất kết nối. Có thể tiếp tục từ trang đã lưu."}

    def receive(self, agent, msg):
        with self.sessions.begin() as session:
            run = locked(session, str(msg.get("id", "")))
            if run.agent != agent or run.status != "running" or run.lease != msg.get("lease"):
                return False
            state = dict(run.state)
            run.lease = ""
            try:
                if msg.get("error"):
                    raise ValueError(str(msg["error"])[:300])
                if not state["queries"]:
                    queries = msg.get("queries")
                    if not isinstance(queries, list):
                        raise ValueError("Model chưa trả từ khóa.")
                    state["queries"] = list(dict.fromkeys(q.strip() for q in queries[:100]
                                                           if isinstance(q, str) and 0 < len(q.strip()) <= 160))
                    if state.get("seed"):
                        seed = state["seed"]
                        state["queries"] = [seed, *(q for q in state["queries"] if q.casefold() != seed.casefold())]
                    if not state["queries"]:
                        raise ValueError("Model chưa trả từ khóa hợp lệ.")
                    count = msg.get("requestedCount")
                    if not state.get("seed") and state["target"] is None and type(count) is int and count > 0 and re.search(
                            rf"(?<!\d){count}(?!\d)", state["request"]):
                        state["target"] = count
                    run.status = "queued"
                elif state.get("pending"):
                    batch = state["pending"][:state["assessmentLimit"]]
                    assessments = msg.get("assessments")
                    if not isinstance(assessments, dict) or set(assessments) != set(batch):
                        raise ValueError("Chưa nhận đủ đánh giá theo ASIN. Có thể tiếp tục từ nhóm đã lưu.")
                    for asin in batch:
                        verdict = assessments[asin]
                        if (not isinstance(verdict, dict) or verdict.get("fit") not in ("match", "reject", "review")
                                or not isinstance(verdict.get("reason"), str) or not verdict["reason"].strip()
                                or not isinstance(verdict.get("collection", ""), str)):
                            raise ValueError("Model trả đánh giá không hợp lệ.")
                    for row in session.scalars(select(Candidate).where(Candidate.run_id == run.id, Candidate.asin.in_(batch))):
                        verdict = assessments[row.asin]
                        row.details = {**row.details, "fit": verdict["fit"], "reason": verdict["reason"].strip()[:350],
                                       "collection": verdict.get("collection", "").strip()[:200] if verdict["fit"] == "match" else ""}
                        title = verdict.get("resolvedTitle")
                        if isinstance(title, str) and title.strip():
                            row.details = {**row.details, "title": title.strip()[:600]}
                    state["pending"] = state["pending"][len(batch):]
                    self._advance_verified_page(session, run, state)
                else:
                    items = msg.get("rows")
                    if not isinstance(items, list) or len(items) > 150 or not isinstance(msg.get("more"), bool):
                        raise ValueError("Kết quả trang Amazon không hợp lệ.")
                    candidates = {}
                    apply_page(candidates, items, state["queries"][state["index"]])
                    added = 0
                    stored = {r.asin: r for r in session.scalars(select(Candidate).where(
                        Candidate.run_id == run.id, Candidate.asin.in_(candidates)))}
                    for asin, details in candidates.items():
                        record = stored.get(asin)
                        if record:
                            details = {**record.details, "keywords": list(dict.fromkeys(record.details["keywords"] + details["keywords"]))}
                            record.details = details
                        else:
                            session.add(Candidate(run_id=run.id, store=run.store, asin=asin, details=details))
                            added += 1
                    state["pending"] = [a for a in candidates if a not in stored]
                    state["lastPage"] = state["page"]
                    state["lastKeyword"] = state["queries"][state["index"]]
                    state["pages"] += 1
                    state["dry"] = 0 if added else state["dry"] + 1
                    if msg["more"] and state["dry"] < 3:
                        state["page"] += 1
                    else:
                        state.update(index=state["index"] + 1, page=1, dry=0)
                    run.status, run.lease = "checking", uuid.uuid4().hex
            except (TypeError, AttributeError, ValueError) as error:
                run.status, state["reason"] = "paused", str(error)[:300]
            run.state = state
            return run.lease if run.status == "checking" else None

    def resolve_unknown_statuses(self, store, asins):
        if not asins:
            return {}, {}
        matches = exact_index(store, False)
        activity = {}
        for offset in range(0, len(asins), 200):
            entries = self.store.filter_asin_activity(store, asins[offset:offset + 200])["entries"]
            activity.update({e["asin"]: e["status"] for e in entries})
        if set(asins) != activity.keys():
            raise ValueError("Incomplete ASIN verification")
        return matches, activity

    def verify(self, run_id, fresh=False, lease=None):
        with self.sessions() as session:
            run = session.get(Run, run_id)
            store = run.store
            if run.status != "checking" or run.lease != lease:
                return
            unknown = select(Candidate.asin).where(Candidate.run_id == run_id, Candidate.decision != "removed",
                Candidate.details["status"].as_string() == "unknown")
            asins = list(session.scalars(unknown))
        try:
            matches = exact_index(store, fresh) if asins else {}
            activity = {}
            for offset in range(0, len(asins), 200):
                entries = self.store.filter_asin_activity(store, asins[offset:offset + 200])["entries"]
                activity.update({e["asin"]: e["status"] for e in entries})
            if set(asins) != activity.keys():
                raise ValueError("Incomplete ASIN verification")
        except Exception:
            with self.sessions.begin() as session:
                run = locked(session, run_id)
                if run.status == "checking" and run.lease == lease:
                    run.status, run.lease = "paused", ""
                    run.state = {**run.state, "reason": "Chưa xác minh được Shopify hoặc Queue. Thử kiểm tra lại."}
            return
        with self.sessions.begin() as session:
            run = locked(session, run_id)
            if run.status != "checking" or run.lease != lease:
                return
            run.lease = ""
            active = (Candidate.run_id == run_id, Candidate.decision != "removed")
            for row in session.scalars(select(Candidate).where(*active, Candidate.asin.in_(asins))):
                match = matches.get(row.asin)
                row.details = {**row.details, "status": "existing" if match else "missing",
                               "shopify": match, "activity": activity[row.asin]}
            state = dict(run.state)
            self._advance_verified_page(session, run, state)
            run.state = state

    def _advance_verified_page(self, session, run, state):
        active = (Candidate.run_id == run.id, Candidate.decision != "removed")
        session.flush()
        missing = (*active, Candidate.details["status"].as_string() == "missing")
        matched = select(func.count()).select_from(Candidate).where(*missing)
        if state.get("screening"):
            matched = matched.where(Candidate.details["fit"].as_string() == "match")
        count = session.scalar(matched)
        state["matched"] = count
        pending = state.get("pending", [])
        eligible = set(session.scalars(select(Candidate.asin).where(*missing, Candidate.asin.in_(pending))))
        state["pending"] = [asin for asin in pending if asin in eligible]
        state["assessmentLimit"] = min(12, max(0, state["target"] - count)) if state["target"] else 12
        if state["target"] and count >= state["target"]:
            session.execute(delete(Candidate).where(*missing, Candidate.asin.in_(state["pending"]),
                Candidate.details["fit"].as_string() == "pending"))
            state["pending"] = []
            state["reason"], run.status = "Đã đạt số ASIN chưa có theo yêu cầu.", "done"
        elif not state["pending"] and state["queries"] and state["index"] >= len(state["queries"]):
            run.status = "done"
            state["reason"] = (f"Đã tìm hết từ khóa, đạt {count}/{state['target']} ASIN phù hợp chưa có."
                               if state["target"] else "Đã tìm hết các từ khóa và trang còn kết quả mới.")
        elif run.agent not in self.agents:
            state["reason"], run.status = "Agent đã ngắt kết nối. Chọn máy để tiếp tục.", "paused"
        else:
            state["reason"], run.status = "", "queued"

    def snapshot(self, store, requested):
        with self.sessions() as session:
            profile = session.get(DiscoveryProfile, store)
            runs = session.execute(select(Run.id, Run.created, Run.state["request"].as_string().label("request"))
                                   .where(Run.store == store, Run.status != "deleted").order_by(Run.created.desc(), Run.id.desc())).mappings().all()
            current = requested or (runs[0]["id"] if runs else None)
            run = session.scalar(select(Run).where(Run.store == store, Run.id == current)) if current else None
            if requested and not run:
                raise HTTPException(404, "Không tìm thấy lượt tìm của store.")
            if run and run.status == "deleted":
                run = session.get(Run, runs[0]["id"]) if runs else None
            rows = []
            if run:
                records = list(session.scalars(select(Candidate).where(Candidate.run_id == run.id, Candidate.decision != "removed").order_by(Candidate.asin)))
                prior = {}
                if records:
                    # A selection may change after exporting; keep the audit label independently.
                    statement = select(Candidate.asin, Candidate.details["reviewHistory"]).where(
                        Candidate.store == store, Candidate.asin.in_(select(Candidate.asin).where(Candidate.run_id == run.id)))
                    for asin, history in session.execute(statement):
                        if history:
                            prior.setdefault(asin, set()).update(history)
                    prior = {asin: sorted(labels) for asin, labels in prior.items()}
                rows = [{**r.details, "decision": r.decision, "history": prior.get(r.asin, [])} for r in records]
            agents_snapshot = self.agents.copy()
            agent_names_snapshot = self.agent_names.copy()
            efforts_snapshot = self.efforts.copy()
            machines = self.fleet.discovery_machines(session, self.supports)
            machine_ids = {machine["id"] for machine in machines}
            for agent in agents_snapshot:
                if agent not in machine_ids:
                    machines.append({"id": agent, "name": agent_names_snapshot.get(agent, agent),
                                     "runner": None, "model": "", "effort": None,
                                     "reason": "Cập nhật Windows Agent để bắt đầu lượt tìm mới trên máy này."})
            return {"niche": profile.niche if profile else "", "machines": machines,
                    "agents": agents_snapshot, "agentNames": agent_names_snapshot,
                    "efforts": efforts_snapshot, "runs": [dict(r) for r in runs],
                    "run": ({"id": run.id, "agent": run.agent, "status": run.status, **run.state,
                             "canResumeWithSavedCli": self.can_resume_with_saved_cli(run)} if run else None),
                    "rows": rows}

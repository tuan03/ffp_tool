"""Reserve an operator-selected list and process one leased product per CLI."""
import hashlib
import hmac
import re
import secrets
import time
import uuid
from collections import defaultdict

from fastapi import HTTPException
from sqlalchemy import delete, select, text
from sqlalchemy.exc import IntegrityError
from .seo_cli_gateway import GatewayError, PRODUCT_BLOCKERS, SEO_DIAGNOSTIC_CODES, SeoGateway
from .draft_audit import Draft, feedback_entries, prepare_review
from .cli_fleet import CliFleet
from .coordinator_models import ClientRecord
from .machine_cli import REASONS, RUNNERS
from .seo_cli_models import SeoCliBatch as Batch, SeoCliCredential, SeoCliGrant as Grant, SeoCliReservation, active_slot_key


AUTO_RECHECK = {"AGENT_DISCONNECTED", "LEASE_RECOVERY_PENDING", "CHECK_DELIVERY", "CLI_GATEWAY_RETRY"}
GATEWAY_DELAYS = (3, 10, 30)
TRANSIENT_GATEWAY_ERRORS = {"GATEWAY_UNAVAILABLE", "GATEWAY_HTTP_408", "GATEWAY_HTTP_429",
                            "GATEWAY_HTTP_500", "GATEWAY_HTTP_502", "GATEWAY_HTTP_503", "GATEWAY_HTTP_504"}
ARGUMENT_FAILURE_LIMIT = 3  # Initial validation and two corrections.
SCHEMA_ERRORS = {"MCP_INVALID_ARGUMENTS", "INVALID_ANALYSIS"}
AWAITING_DELIVERY = {"VALIDATING", "REVIEW_READY"}
CONSECUTIVE_NO_PROGRESS_LIMIT = 3
CLASSIFICATION_CANDIDATE_CODES = frozenset((
    "CLASSIFICATION_AMBIGUOUS",
    "CLASSIFICATION_RULES_NOT_MET",
    "CLASSIFICATION_RULES_UNSUPPORTED",
))


def public_batch(batch):
    state = batch.state
    last_tool_error = state.get("lastToolError")
    return {"audit": state.get("mode") == "audit", "id": batch.id, "agent": batch.agent, "status": batch.status,
            "agentName": state.get("agentName", ""), "total": len(state["jobIds"]), "current": state["jobIds"][state["cursor"]] if state["cursor"] < len(state["jobIds"]) else None,
            "productLabel": state.get("productLabel", ""),
            "progressRetry": state.get("progressRetry", 0),
            "lastToolError": last_tool_error if isinstance(last_tool_error, dict) else None,
            "diagnostic": str(state.get("diagnostic") or ""),
            "pausing": bool(state.get("pauseRequested")) and batch.status == "running",
            "autoResume": batch.status == "paused" and state.get("reason") in AUTO_RECHECK and not state.get("pauseRequested"),
            "outcomes": state["outcomes"], "reason": state.get("reason", ""),
            **{key: state[key] for key in ("runner", "model", "effort")}}


def apply_outcome(batch, outcome, reason, db=None, detail=None, *, stall_signature=None):
    state = dict(batch.state)
    state.pop("ticketHash", None)
    state.pop("progressRetry", None)
    state["reason"] = reason
    if outcome == "pause":
        batch.status = "paused"
        if isinstance(detail, str) and detail.strip():
            state["diagnostic"] = detail.strip()[:300]
        else:
            state.pop("diagnostic", None)
        if reason in AUTO_RECHECK and "deadline" in state:
            state["secondsLeft"] = max(0, int(state.pop("deadline") - time.time()))
        if reason in ("LEASE_RECOVERY_PENDING", "CHECK_DELIVERY"):
            state["recheckAfter"] = time.time() + 15
    else:
        job = state["jobIds"][state["cursor"]]
        if db is not None:
            db.execute(delete(SeoCliReservation).where(SeoCliReservation.batch_id == batch.id, SeoCliReservation.job_id == job))
        entry = {"jobId": job, "status": outcome, "reason": reason}
        if outcome != "delivered" and state.get("productLabel") and state["productLabel"] != job:
            entry["productLabel"] = state["productLabel"]
        if isinstance(detail, str) and detail.strip():
            entry["detail"] = detail.strip()[:300]
        state["outcomes"] = [*state["outcomes"], entry]
        state["cursor"] += 1
        if stall_signature:
            previous = state.get("consecutiveNoProgress", 0) if state.get("stallSignature") == stall_signature else 0
            state.update(stallSignature=stall_signature, consecutiveNoProgress=previous + 1)
        else:
            state["consecutiveNoProgress"] = 0
            state.pop("stallSignature", None)
        for key in ("argumentFailures", "gatewayAttempts", "pendingResult"):
            state.pop(key, None)
        for key in ("submitted", "contextRead", "seen", "run", "lease", "claimKey", "blocker", "blockerCollectionIds", "productLabel", "recheckAfter", "turnProgress", "deadline", "secondsLeft", "resetConversation", "lastToolError", "diagnostic", "mcpActive"):
            state.pop(key, None)
        if state["cursor"] == len(state["jobIds"]):
            batch.status, batch.active_agent = "done", None
        else:
            batch.status = "paused" if state.get("pauseRequested") else "queued"
        state.pop("pauseRequested", None)
    batch.state = state


class SeoCli:
    def __init__(self, sessions, fleet=None):
        self.fleet = fleet or CliFleet()
        self.sessions = sessions
        self.gateway = SeoGateway()
        self.online = {}

    def snapshot(self, store):
        with self.sessions() as db:
            if db.get_bind().dialect.name == "postgresql":
                # Read batch state and reservations at the same commit boundary.
                db.connection(execution_options={"isolation_level": "REPEATABLE READ"})
            grants = dict(db.execute(select(Grant.agent, Grant.public_key)).all())
            owners = db.execute(select(Batch.agent, Batch.state["runner"].as_string(), Batch.store)
                                .where(Batch.active_agent.is_not(None))).all()
            active = db.scalars(select(Batch).where(Batch.store == store, Batch.active_agent.is_not(None))
                                .order_by(Batch.created.desc(), Batch.id)).all()
            reservations = defaultdict(list)
            for batch_id, job_id in db.execute(select(SeoCliReservation.batch_id, SeoCliReservation.job_id)
                                               .where(SeoCliReservation.store == store)):
                reservations[batch_id].append(job_id)
            recent = db.scalars(select(Batch).where(Batch.store == store, Batch.active_agent.is_(None))
                                .order_by(Batch.created.desc(), Batch.id.desc()).limit(15))
            machines = []
            for agent, info in list(self.online.items()):
                busy = {runner: s for owner, runner, s in owners if owner == agent}
                machine = self.fleet.machines.get(agent)
                lanes = []
                if machine:
                    record = db.get(ClientRecord, agent)
                    dual = bool(record and record.max_concurrent_inputs >= 2 and machine["dual"])
                    for runner in RUNNERS if dual else [machine["seoDefault"]]:
                        lane = self._machine_profile(agent, runner)
                        reason = lane["reason"] or self.fleet.capacity_reason(db, agent, machine, record, "seo", runner)
                        if not reason and (machine["slots"] <= 0 or machine["expires"] <= time.monotonic()):
                            reason = self.fleet.unavailable_reason(machine, record)
                        lanes.append({**lane, "reason": reason, "busyStore": busy.get(runner)})
                machines.append({**{k: info[k] for k in ("name", "models", "efforts")}, "id": agent,
                                 "audit": info.get("audit", False), "profile": self._machine_profile(agent), "lanes": lanes, "busyStore": next(iter(busy.values()), None),
                                 "granted": agent in grants, "enabled": grants.get(agent) == info["key"]})
            return {"machines": machines, "batches": [
                {**public_batch(b), "reservedJobIds": reservations[b.id]} for b in [*active, *recent]]}

    def _machine_profile(self, agent, runner=None):
        machine = self.fleet.machines.get(agent)
        if not machine:
            return None
        runner = runner or machine["seoDefault"]
        config = machine["runners"].get(runner, {})
        return {"runner": runner or "", "model": config.get("model", ""), "effort": config.get("effort"),
                "reason": config.get("seo", "CLI_NOT_CONFIGURED")}

    def grant(self, store, agent):
        if agent not in self.online:
            raise HTTPException(409, "Máy chưa kết nối hoặc cần cập nhật Windows Agent.")
        with self.sessions.begin() as db:
            existing = db.get(Grant, agent)
            if existing:
                if existing.public_key != self.online[agent]["key"]:
                    raise HTTPException(409, "Danh tính máy đã đổi. Thu hồi quyền cũ trong Agent Access trước khi cấp lại.")
                return
            cipher = self.gateway.cipher()
            issued = self.gateway.admin("tokens", store, {"workerId": "windows-" + agent})
            try:
                db.add(Grant(agent=agent, public_key=self.online[agent]["key"], issued_store=store, token_id=issued["tokenId"],
                             protected_token=cipher.encrypt(issued["token"].encode()).decode()))
                db.flush()
            except Exception:
                self.gateway.admin("revoke", store, {"tokenId": issued["tokenId"]})
                raise

    def revoke(self, agent):
        with self.sessions.begin() as db:
            grant = db.get(Grant, agent, with_for_update=True)
            if not grant:
                return
            if db.scalar(select(Batch.id).where(Batch.agent == agent, Batch.active_agent.is_not(None))):
                raise HTTPException(409, "Hãy kết thúc lô đang gắn với máy trước khi thu hồi quyền.")
            for credential in db.scalars(select(SeoCliCredential).where(SeoCliCredential.agent == agent)):
                self.gateway.admin("revoke", credential.issued_store, {"tokenId": credential.token_id})
                db.delete(credential)
            self.gateway.admin("revoke", grant.issued_store, {"tokenId": grant.token_id})
            db.delete(grant)

    def start(self, store, body):
        agent = self.online.get(body.agent) or {}
        managed = body.agent in self.fleet.machines or not body.model or not body.runner
        if not managed and (body.model not in agent.get("models", {}).get(body.runner, []) or (body.effort and
                body.effort not in agent.get("efforts", {}).get(body.runner, {}).get(body.model, {}).get("levels", []))):
            raise HTTPException(409, "Máy, model hoặc mức suy luận chưa sẵn sàng.")
        with self.fleet.lock, self.sessions.begin() as db:
            if db.get_bind().dialect.name == "sqlite":
                db.execute(text("BEGIN IMMEDIATE"))
            grant = db.get(Grant, body.agent, with_for_update=True)
            if not grant or grant.public_key != agent.get("key"):
                raise HTTPException(403, "Hãy bật quyền SEO cho máy.")
            previous = db.get(Batch, str(body.requestId))
            selection = [store, body.agent, body.mode, body.query, body.jobId] if managed else [
                store, body.agent, body.runner, body.model, body.effort, body.mode, body.query, body.jobId]
            if body.mode == "audit":
                if not agent.get("audit") or not managed:
                    raise HTTPException(409, "Cần cập nhật Agent hỗ trợ SEO Review.")
                selection.extend([body.draftIds, body.feedback])
            if body.mode == "selected":
                selection.append([[job.id, job.mode] for job in body.jobs])
            if managed and body.runner:
                selection.append(body.runner)
            if body.quantity is not None:
                selection.append({"quantity": body.quantity})
            if previous:
                if previous.state.get("selection") != selection:
                    raise HTTPException(409, "Mã yêu cầu đã thuộc một lựa chọn khác.")
                return previous.id
            execution = {"runner": body.runner, "model": body.model, "effort": body.effort, "agentName": agent.get("name", "")}
            if managed:
                _, execution = self.fleet.choose(db, "seo", runner=body.runner, agent=body.agent)
            elif db.scalar(select(Batch.id).where(Batch.agent == body.agent, Batch.active_agent.is_not(None))):
                raise HTTPException(409, "Máy đang có lô SEO.")
            if db.get_bind().dialect.name == "postgresql":
                db.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"), {"key": "seo-reserve:" + store})
            reserved = set(db.scalars(select(SeoCliReservation.job_id).where(SeoCliReservation.store == store)))
            retry_ids = []
            if body.mode == "audit":
                jobs = list(dict.fromkeys(body.draftIds))
                rows = db.scalars(select(Draft).where(Draft.store == store, Draft.gid.in_(jobs)).order_by(Draft.gid).with_for_update()).all()
                if len(rows) != len(jobs) or any(row.gid in reserved or row.intent for row in rows):
                    raise HTTPException(409, "Có sản phẩm đã được giao hoặc đang chờ đối chiếu.")
                if body.feedback:
                    for row in rows:
                        entries = feedback_entries(body.feedback, row)
                        existing_fields = {f["field"] for f in row.report.get("findings", [])}
                        if (row.revision != body.feedback.get("revisions", {}).get(row.gid)
                                or not entries
                                or any(entry["field"] not in existing_fields for entry in entries)):
                            raise HTTPException(409, "Đề xuất đã thay đổi.")
            elif body.mode == "selected":
                jobs = [job.id for job in body.jobs]
                overlap = [job for job in jobs if job in reserved]
                if overlap:
                    raise HTTPException(409, f"{len(overlap)} sản phẩm đã thuộc lô khác (job {overlap[0]}). Hãy kiểm tra các dòng còn trống.")
                for mode in ("waiting", "attention"):
                    expected = [job.id for job in body.jobs if job.mode == mode]
                    if not expected:
                        continue
                    candidates = self.gateway.admin("cli-candidates", store, mode=mode, query="",
                                                    jobId=expected[0] if len(expected) == 1 else "")["jobIds"]
                    if not set(expected).issubset(candidates):
                        raise HTTPException(409, "Sản phẩm đã đổi trạng thái. Hãy làm mới hàng đợi và kiểm tra lựa chọn.")
                    if mode == "attention":
                        retry_ids = expected
            else:
                filters = {"quantity": body.quantity} if body.quantity is not None else {}
                found = self.gateway.admin("cli-candidates", store, mode=body.mode, query=body.query, jobId=body.jobId, **filters)["jobIds"]
                jobs = [job for job in dict.fromkeys(found) if job not in reserved]
                if body.quantity is not None:
                    jobs = jobs[:body.quantity]
            if not jobs:
                raise HTTPException(409, "Không còn sản phẩm phù hợp với lựa chọn này.")
            runner = execution["runner"]
            separate = managed and self.fleet.machines[body.agent]["dual"]
            batch = Batch(id=str(body.requestId), agent=body.agent, active_agent=active_slot_key(body.agent, runner), store=store,
                          status="queued", created=int(time.time()), state={"selection": selection, "jobIds": jobs, "cursor": 0, "outcomes": [],
                          **execution, "mode": body.mode, "feedback": getattr(body, "feedback", None), "retryIds": retry_ids, "runnerCredential": separate})
            db.add(batch)
            try:
                db.flush()
                db.add_all(SeoCliReservation(store=store, job_id=job, batch_id=batch.id) for job in jobs)
                db.flush()
            except IntegrityError:
                raise HTTPException(409, "Máy đã nhận lô khác.") from None
            if body.mode != "audit" and separate and not db.get(SeoCliCredential, (body.agent, runner)):
                cipher = self.gateway.cipher()
                worker = "windows-" + hashlib.sha256(body.agent.encode()).hexdigest()[:32] + "-" + runner
                issued = self.gateway.admin("tokens", store, {"workerId": worker})
                try:
                    db.add(SeoCliCredential(agent=body.agent, runner=runner, issued_store=store, token_id=issued["tokenId"],
                                            protected_token=cipher.encrypt(issued["token"].encode()).decode()))
                    db.commit()
                except Exception:
                    self.gateway.admin("revoke", store, {"tokenId": issued["tokenId"]})
                    raise
            return str(body.requestId)

    def action(self, store, batch_id, action):
        with self.fleet.lock, self.sessions.begin() as db:
            batch = db.get(Batch, batch_id, with_for_update=True)
            if not batch or batch.store != store:
                raise HTTPException(404, "Không tìm thấy lô SEO.")
            if action == "pause" and batch.status == "running":
                batch.state = {**batch.state, "pauseRequested": True}
            elif action == "pause" and (batch.status == "queued" or batch.status == "paused" and batch.state.get("reason") in AUTO_RECHECK):
                batch.status = "paused"
                batch.state = {**batch.state, "reason": "", "pauseRequested": True}
            elif action == "resume" and batch.status == "paused":
                if batch.agent not in self.online:
                    raise HTTPException(409, "Máy đang ngoại tuyến.")
                if batch.agent in self.fleet.machines:
                    self.fleet.choose(db, "seo", runner=batch.state["runner"], agent=batch.agent, expected=batch.state, exclude=batch.id)
                batch.status = "queued"
                reset_conversation = batch.state.get("reason") in ("CLI_NO_PROGRESS", "CLI_REPEATED_SCHEMA_ERROR")
                state = {**batch.state, "pauseRequested": False, "reason": ""}
                if state.get("pendingResult", {}).get("reason") in ("CLI_NO_PROGRESS", "PRODUCT_FAILED"):
                    # Resume the outstanding receipt first, including evidence for the failure code.
                    for key in ("gatewayAttempts", "progressRetry", "diagnostic"):
                        state.pop(key, None)
                    batch.state = state
                    return
                if reset_conversation:
                    state["resetConversation"] = True
                state.pop("turnProgress", None)
                state.pop("deadline", None)
                state.pop("secondsLeft", None)
                state.pop("lastToolError", None)
                state.pop("diagnostic", None)
                state.pop("mcpActive", None)
                state["consecutiveNoProgress"] = 0
                for key in ("argumentFailures", "stallSignature", "gatewayAttempts", "pendingResult", "progressRetry"):
                    state.pop(key, None)
                batch.state = state
            elif action == "stop" and batch.status in ("paused", "queued"):
                if batch.state.get("run"):
                    token = self.token(db, batch)
                    run = self.gateway.tool(token, "run_status", runId=batch.state["run"])
                    if run["successful"] == 1:
                        apply_outcome(batch, "delivered", "", db)
                    else:
                        self.gateway.tool(token, "run_finish", sessionId=batch.state["session"],
                                          runId=batch.state["run"], requestId="stop-" + batch.id)
                if batch.status != "done":
                    batch.status, batch.active_agent = "stopped", None
                db.execute(delete(SeoCliReservation).where(SeoCliReservation.batch_id == batch.id))
            else:
                raise HTTPException(409, "Trạng thái lô SEO đã thay đổi.")

    def activity(self, batch_id):
        with self.sessions() as db:
            batch = db.get(Batch, batch_id)
            if batch:
                row = public_batch(batch)
                return {"type": "cli_activity", "kind": "seo", "store": batch.store,
                        **{k: row[k] for k in ("id", "agent", "status", "reason", "runner", "model", "total", "current")},
                        "productLabel": batch.state.get("productLabel", ""), "processed": batch.state["cursor"]}

    def token(self, db, batch):
        grant = (db.get(SeoCliCredential, (batch.agent, batch.state["runner"]))
                 if batch.state.get("runnerCredential") else db.get(Grant, batch.agent))
        if not grant:
            raise GatewayError("SEO_ACCESS_REVOKED")
        return self.gateway.cipher().decrypt(grant.protected_token.encode()).decode()

    def disconnected(self, agent=None):
        with self.sessions.begin() as db:
            query = select(Batch).where(Batch.status == "running")
            if agent:
                query = query.where(Batch.agent == agent)
            for batch in db.scalars(query.with_for_update()):
                apply_outcome(batch, "pause", "OPERATOR_PAUSED" if batch.state.get("pauseRequested") else "AGENT_DISCONNECTED")

    def claim(self, agent):
        return self.claim_and_report(agent)[0]

    def claim_and_report(self, agent, occupied=()):
        with self.fleet.lock, self.sessions.begin() as db:
            candidates = db.scalars(select(Batch).where(Batch.agent == agent, Batch.status.in_(("queued", "paused")))
                                    .order_by(Batch.created, Batch.id).with_for_update(skip_locked=True))
            batch = None
            for row in candidates:
                state = row.state
                if state["runner"] in occupied:
                    continue
                if row.status == "paused":
                    if (state.get("pauseRequested") or state.get("reason") not in AUTO_RECHECK
                            or state.get("recheckAfter", 0) > time.time()):
                        continue
                    if agent in self.fleet.machines:
                        try:
                            self.fleet.choose(db, "seo", runner=state["runner"], agent=agent, expected=state, exclude=row.id)
                        except HTTPException:
                            continue
                batch = row
                break
            if not batch:
                return None, None
            try:
                grant = db.get(Grant, agent)
                if not grant or grant.public_key != self.online.get(agent, {}).get("key"):
                    raise GatewayError("AGENT_IDENTITY_CHANGED")
                machine = self.fleet.machines.get(agent)
                if machine:
                    state = batch.state
                    spec = machine["runners"].get(state["runner"], {})
                    record = db.get(ClientRecord, agent)
                    if (not machine["dual"] or record is None or record.max_concurrent_inputs < 2) and state["runner"] != machine["seoDefault"]:
                        apply_outcome(batch, "pause", "CLI_CAPACITY_CHANGED")
                        return None, batch.id
                    if spec.get("seo") or (spec.get("model"), spec.get("effort")) != (state["model"], state.get("effort")):
                        apply_outcome(batch, "pause", spec.get("seo") or "CLI_CONFIG_CHANGED")
                        return None, batch.id
                if batch.state.get("mode") == "audit":
                    return self.prepare_audit(db, batch), batch.id
                return self.prepare(db, batch), batch.id
            except GatewayError as error:
                self._pause_gateway_error(batch, error)
                return None, batch.id

    @staticmethod
    def _pause_gateway_error(batch, error):
        reason = str(error)
        if batch.state.get("lease") and reason in ("STALE_LEASE", "JOB_NOT_FOUND"):
            reason = "LEASE_RECOVERY_PENDING"
        elif reason in TRANSIENT_GATEWAY_ERRORS and batch.state.get("mode") != "audit":
            attempts = batch.state.get("gatewayAttempts", 0)
            if attempts < len(GATEWAY_DELAYS):
                apply_outcome(batch, "pause", "CLI_GATEWAY_RETRY", detail=reason)
                batch.state = {**batch.state, "gatewayAttempts": attempts + 1, "progressRetry": attempts + 1,
                               "recheckAfter": time.time() + GATEWAY_DELAYS[attempts]}
                return
            apply_outcome(batch, "pause", "CLI_PROGRESS_UNAVAILABLE", detail=reason)
            return
        apply_outcome(batch, "pause", reason)

    def _settle_product_blocker(self, db, batch, token, product, *, reported_failure=False):
        state = batch.state
        code = state.get("blocker")
        if not code and product["status"] == "NEEDS_CHANGES":
            # Older gateways did not expose a repair count in job_status.
            exhausted = product["repairCount"] >= 2 if "repairCount" in product else reported_failure
            if exhausted:
                code = "VALIDATION_REPAIR_EXHAUSTED"
                batch.state = {**state, "blocker": code}
        if not code:
            return False
        last_error = state.get("lastToolError") or {}
        detail = last_error.get("summary") if code in SEO_DIAGNOSTIC_CODES and code == last_error.get("code") else None
        if product["status"] in AWAITING_DELIVERY:
            raise GatewayError("CHECK_DELIVERY")
        lease = state["lease"]
        collection_ids = state.get("blockerCollectionIds")
        self.gateway.tool(token, "job_report_failure", lease=lease, code=code, retryable=False,
                          requestId="failed-" + lease["leaseId"],
                          **({"collectionIds": collection_ids} if collection_ids else {}))
        # A delivery can win the race with release. Preserve its run until
        # run_status confirms the receipt, even if the agent reported a blocker.
        if self.gateway.tool(token, "job_status", jobId=lease["jobId"])["status"] in AWAITING_DELIVERY:
            raise GatewayError("CHECK_DELIVERY")
        run = self.gateway.tool(token, "run_finish", sessionId=state["session"], runId=state["run"],
                                requestId="finish-" + lease["leaseId"])
        if run.get("successful") == 1:
            apply_outcome(batch, "delivered", "", db)
        else:
            apply_outcome(batch, "failed", code, db, detail=detail)
        return True

    def prepare_audit(self, db, batch):
        state = dict(batch.state)
        if state.get("submitted"):
            apply_outcome(batch, "delivered", "", db)
            return None
        if not self.online[batch.agent].get("audit"):
            apply_outcome(batch, "pause", "AGENT_UPDATE_REQUIRED")
            return None
        if not prepare_review(db, batch, self.gateway):
            apply_outcome(batch, "skipped", "DRAFT_CHANGED", db)
            return None
        ticket = secrets.token_urlsafe(32)
        job = state["jobIds"][state["cursor"]]
        state.update(ticketHash=hashlib.sha256(ticket.encode()).hexdigest(), reason="", contextRead=False, seen=[],
                     productLabel="SEO Review · " + job.split("/")[-1])
        batch.state, batch.status = state, "running"
        return {"type": "seo_cli_assignment", "audit": True, "id": batch.id, "ticket": ticket,
                "jobId": job, "store": batch.store, "productLabel": state["productLabel"],
                "processed": state["cursor"], "total": len(state["jobIds"]), "secondsLeft": 2700,
                **{k: state[k] for k in ("runner", "model", "effort")}}

    def prepare(self, db, batch):
        token = self.token(db, batch)
        state = dict(batch.state)
        job = state["jobIds"][state["cursor"]]
        base = batch.id + "-" + str(state["cursor"])
        reservation = db.get(SeoCliReservation, (batch.store, job))
        if (not reservation or reservation.batch_id != batch.id) and not state.get("run"):
            # Before reservations existed, different machines could select the same queued job.
            apply_outcome(batch, "skipped", "JOB_RESERVED_BY_OTHER", db)
            return
        def call(name, **args):
            return self.gateway.tool(token, name, **args)
        if "session" not in state:
            current = call("worker_status")["storeId"]
            if current != batch.store:
                call("worker_select_store", storeId=batch.store, expectedStoreId=current, requestId=batch.id)
            state["session"] = call("worker_register", requestId=batch.id)["sessionId"]
        if "run" not in state:
            if state["mode"] == "attention" or job in state.get("retryIds", []):
                self.gateway.admin("cli-retry", batch.store, {"jobId": job, "requestId": batch.id})
            state["run"] = call("run_start", sessionId=state["session"], targetCount=1, requestId=base)["id"]
        batch.state = dict(state)
        if call("run_status", runId=state["run"])["successful"] == 1:
            apply_outcome(batch, "delivered", "", db)
            return
        if state.get("lease"):
            try:
                call("queue_heartbeat", lease=state["lease"], requestId=uuid.uuid4().hex)
            except GatewayError as error:
                if str(error) != "STALE_LEASE":
                    raise
                # Retain the old lease until recovery completes so a second resume
                # during backoff cannot misclassify this product as skipped.
                observed = self.gateway.admin("cli-job-state", batch.store, jobId=job)
                if observed["state"] != "READY":
                    if observed["runId"] == state["run"] and observed["state"] in ("LEASED", "PROCESSING", "SUBMITTING", "RETRY_WAIT"):
                        raise GatewayError("LEASE_RECOVERY_PENDING")
                    if call("run_status", runId=state["run"])["successful"] == 1:
                        apply_outcome(batch, "delivered", "", db)
                        return
                    call("run_finish", sessionId=state["session"], runId=state["run"], requestId="recover-" + base)
                    failed = observed["state"] in ("FAILED_FINAL", "BLOCKED") and observed["runId"] == state["run"]
                    reason = observed.get("errorCode")
                    code = reason if failed and isinstance(reason, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", reason) else (
                        state.get("blocker") or "CLI_PRODUCT_FAILED")
                    apply_outcome(batch, "failed" if failed else "skipped", code if failed else "JOB_UNAVAILABLE", db)
                    return
                state.pop("lease")
                state["claimKey"] = uuid.uuid4().hex
                batch.state = dict(state)
        if not state.get("lease"):
            claimed = call("queue_claim_next", sessionId=state["session"], runId=state["run"],
                           jobId=job, requestId=state.get("claimKey", base))
            if not claimed["lease"]:
                call("run_finish", sessionId=state["session"], runId=state["run"], requestId="skip-" + base)
                apply_outcome(batch, "skipped", claimed.get("stopReason", "JOB_UNAVAILABLE"), db)
                return
            state["lease"] = claimed["lease"]
            batch.state = dict(state)
        product_status = call("job_status", jobId=job)
        job_status = product_status["status"]
        pending = state.get("pendingResult")
        if pending and pending["leaseId"] == state["lease"]["leaseId"]:
            # Settlement may itself lose its response. Keep the receipt until it returns.
            self._settle_result(db, batch, token, product_status, pending["reason"], pending["diagnostic"])
            batch.state = {k: v for k, v in batch.state.items() if k not in ("pendingResult", "gatewayAttempts")}
            return
        state.pop("pendingResult", None)
        if self._settle_product_blocker(db, batch, token, product_status):
            return
        state.pop("gatewayAttempts", None)
        state.pop("progressRetry", None)
        state.pop("diagnostic", None)
        label = str(product_status.get("sourceIdentity") or job)
        child = product_status.get("sourceAsin")
        if isinstance(child, str) and re.fullmatch(r"[A-Z0-9]{10}", child):
            label = re.sub(r"^(?:amazon:)?[A-Z0-9]{10}(?=:|$)", "amazon:" + child, label, flags=re.I)
        state["productLabel"] = label[:200]
        bootstrap_prompt = str(product_status.get("bootstrapPrompt") or "").strip()
        ticket = secrets.token_urlsafe(32)
        state["ticketHash"] = hashlib.sha256(ticket.encode()).hexdigest()
        deadline = state.setdefault("deadline", int(time.time()) + state.pop("secondsLeft", 45 * 60))
        if deadline <= time.time():
            raise GatewayError("CHECK_DELIVERY" if job_status in AWAITING_DELIVERY else "CLI_TIMEOUT")
        reset_conversation = bool(state.pop("resetConversation", False))
        state["reason"] = ""
        batch.state, batch.status = state, "running"
        return {"type": "seo_cli_assignment", "supportsProgressRetry": True, "id": batch.id, "ticket": ticket, "jobId": job, "store": batch.store,
                "productLabel": state["productLabel"], "processed": state["cursor"], "total": len(state["jobIds"]),
                "awaitDelivery": job_status in AWAITING_DELIVERY, "secondsLeft": max(1, int(deadline - time.time())),
                **({"bootstrapPrompt": bootstrap_prompt} if bootstrap_prompt else {}),
                **({"resetConversation": True} if reset_conversation else {}),
                **{k: state[k] for k in ("runner", "model", "effort")}}

    @staticmethod
    def authorized(batch, ticket):
        return bool(batch and batch.status == "running" and ticket and hmac.compare_digest(
            batch.state.get("ticketHash", ""), hashlib.sha256(ticket.encode()).hexdigest()))

    def access(self, batch_id, ticket):
        with self.sessions() as db:
            batch = db.get(Batch, batch_id)
            if not self.authorized(batch, ticket):
                raise HTTPException(403, "Phiên xử lý đã kết thúc.")
            if batch.state.get("mode") == "audit":
                return None, {"audit": True}
            return self.token(db, batch), batch.state["lease"]

    def record_blocker(self, batch_id, ticket, code, collection_ids=None):
        if not isinstance(code, str) or code not in PRODUCT_BLOCKERS:
            raise HTTPException(422, "Mã lỗi sản phẩm không hợp lệ.")
        if collection_ids is not None:
            if not code.startswith("CLASSIFICATION_") or not isinstance(collection_ids, list) or len(collection_ids) > 3:
                raise HTTPException(422, "Danh sách collection cần kiểm tra không hợp lệ.")
            if any(not isinstance(value, str) or len(value) > 100 or not re.fullmatch(r"gid://shopify/Collection/[0-9]+", value)
                   for value in collection_ids):
                raise HTTPException(422, "ID collection cần kiểm tra không hợp lệ.")
        distinct_ids = list(dict.fromkeys(collection_ids or []))
        if code == "CLASSIFICATION_AMBIGUOUS" and len(distinct_ids) < 2:
            raise HTTPException(422, "Cần ít nhất hai collection khác nhau để báo chưa phân biệt được.")
        if code in ("CLASSIFICATION_RULES_NOT_MET", "CLASSIFICATION_RULES_UNSUPPORTED") and not distinct_ids:
            raise HTTPException(422, "Cần chọn collection có điều kiện phải kiểm tra.")
        with self.sessions.begin() as db:
            batch = db.get(Batch, batch_id, with_for_update=True)
            if not self.authorized(batch, ticket):
                raise HTTPException(403)
            if code == "KEYWORD_CONFLICT" and (batch.state.get("lastToolError") or {}).get("code") != code:
                raise HTTPException(422, "Keyword reuse is allowed for Amazon and Etsy. Submit grounded keywords. Only report KEYWORD_CONFLICT after a server rejection.")
            batch.state = {**batch.state, "blocker": code, "blockerCollectionIds": distinct_ids}

    def record_progress_retry(self, batch_id, ticket, attempt):
        if type(attempt) is not int or not 0 <= attempt <= 3:
            return
        with self.sessions.begin() as db:
            batch = db.get(Batch, batch_id, with_for_update=True)
            if self.authorized(batch, ticket):
                batch.state = {**batch.state, "progressRetry": attempt}

    def repair_exhausted(self, batch_id, ticket):
        with self.sessions() as db:
            batch = db.get(Batch, batch_id)
            if not self.authorized(batch, ticket):
                raise HTTPException(403)
            return any(n >= ARGUMENT_FAILURE_LIMIT for n in batch.state.get("argumentFailures", {}).values())

    def record_tool_activity(self, batch_id, ticket, tool=None):
        with self.sessions.begin() as db:
            batch = db.get(Batch, batch_id, with_for_update=True)
            if not self.authorized(batch, ticket):
                return
            state = batch.state
            last_error = state.get("lastToolError") or {}
            resolved = tool and last_error.get("tool") == tool
            failures = dict(state.get("argumentFailures", {}))
            repaired = failures.pop(tool, None) if isinstance(tool, str) else None
            if resolved or repaired or not state.get("mcpActive"):
                next_state = {**state, "mcpActive": True}
                if repaired:
                    next_state["argumentFailures"] = failures
                if resolved:
                    next_state.pop("lastToolError", None)
                batch.state = next_state

    def record_tool_error(self, batch_id, ticket, tool, code, summary):
        with self.sessions.begin() as db:
            batch = db.get(Batch, batch_id, with_for_update=True)
            if not self.authorized(batch, ticket):
                return
            previous = batch.state.get("lastToolError") or {}
            if previous.get("code") in SEO_DIAGNOSTIC_CODES and code in ("INVALID_BLOCKER", "TOOL_ERROR", "CHECKPOINT_REQUIRED"):
                return
            failures = dict(batch.state.get("argumentFailures", {}))
            if code in SCHEMA_ERRORS and isinstance(tool, str):
                failures[tool] = min(ARGUMENT_FAILURE_LIMIT, failures.get(tool, 0) + 1)
            batch.state = {**batch.state, "mcpActive": True, "argumentFailures": failures, "lastToolError": {
                "tool": str(tool)[:80],
                "code": str(code)[:80],
                "summary": str(summary)[:300],
                "at": int(time.time()),
            }}

    def turn_progress(self, batch_id, ticket, status, completed_turn=None):
        with self.sessions.begin() as db:
            batch = db.get(Batch, batch_id, with_for_update=True)
            if not self.authorized(batch, ticket):
                raise HTTPException(403)
            state = batch.state
            marker = [status.get("checkpoint"), status.get("repairCount", 0)]
            turns = dict(state.get("turnProgress") or {})
            if not turns:
                turns = {"marker": marker, "stalled": 0}
                batch.state = {**state, "turnProgress": turns}
            if completed_turn and turns.get("lastTurn") != completed_turn:
                stalled = turns["stalled"] + 1 if turns.get("lastTurn") and turns["marker"] == marker else 0
                turns = {"marker": marker, "stalled": stalled, "lastTurn": completed_turn}
                batch.state = {**state, "turnProgress": turns}
            exhausted = any(n >= ARGUMENT_FAILURE_LIMIT for n in state.get("argumentFailures", {}).values())
            return {"delivered": False, "status": status["status"], "blocker": state.get("blocker"),
                    "repairExhausted": exhausted,
                    "checkpoint": status.get("checkpoint") if status.get("hasCheckpoint", True) else None,
                    "stalled": turns["stalled"],
                    "mcpActive": bool(state.get("mcpActive")),
                    "lastToolError": state.get("lastToolError"),
                    "repairCount": status.get("repairCount", 0), "canContinue": not exhausted and turns["stalled"] < 2}

    def _settle_isolated_no_progress(self, db, batch, token, product):
        state = batch.state
        if product["status"] in AWAITING_DELIVERY:
            raise GatewayError("CHECK_DELIVERY")
        mcp_alive = bool(state.get("mcpActive") or state.get("lastToolError") or product.get("hasCheckpoint", product.get("checkpoint")))
        if not mcp_alive:
            return False
        last_error = state.get("lastToolError") if isinstance(state.get("lastToolError"), dict) else None
        raw_code = str(last_error.get("code") or "").strip() if last_error else ""
        if raw_code in ("STALE_LEASE", "JOB_NOT_FOUND", "CHECK_DELIVERY"):
            raise GatewayError(raw_code)
        if raw_code != "CLI_NO_PROGRESS" and (raw_code.startswith(("GATEWAY_", "WORKER_", "TOKEN_", "AUTH_")) or raw_code in REASONS):
            apply_outcome(batch, "pause", raw_code)
            return True
        # A run of unrelated catalog problems is not evidence that the CLI is broken.
        signature = None
        if raw_code in SCHEMA_ERRORS or raw_code in ("TOOL_ERROR", "CLI_NO_PROGRESS", ""):
            signature = [str((last_error or {}).get("tool") or ""), raw_code]
            if raw_code == "MCP_INVALID_ARGUMENTS":
                signature.append(last_error.get("summary", ""))
            if state.get("stallSignature") == signature and state.get("consecutiveNoProgress", 0) + 1 >= CONSECUTIVE_NO_PROGRESS_LIMIT:
                reason = "CLI_REPEATED_SCHEMA_ERROR" if raw_code in SCHEMA_ERRORS else "CLI_NO_PROGRESS"
                apply_outcome(batch, "pause", reason)
                return True
        report_code = (
            raw_code
            if re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", raw_code) and raw_code not in CLASSIFICATION_CANDIDATE_CODES
            else "CLI_NO_PROGRESS"
        )
        detail = None
        if last_error:
            parts = [p for p in (last_error.get("tool"), last_error.get("code"), last_error.get("summary")) if p]
            detail = " · ".join(str(p) for p in parts)
        lease = state["lease"]
        self.gateway.tool(token, "job_report_failure", lease=lease, code=report_code, retryable=False,
                          requestId="stalled-" + lease["leaseId"])
        if self.gateway.tool(token, "job_status", jobId=lease["jobId"])["status"] in AWAITING_DELIVERY:
            raise GatewayError("CHECK_DELIVERY")
        run = self.gateway.tool(token, "run_finish", sessionId=state["session"], runId=state["run"],
                                requestId="finish-" + lease["leaseId"])
        if run.get("successful") == 1:
            apply_outcome(batch, "delivered", "", db)
        else:
            apply_outcome(batch, "failed", report_code, db, detail=detail, stall_signature=signature)
        return True

    def _settle_result(self, db, batch, token, product, reason, diagnostic):
        if product["status"] in AWAITING_DELIVERY:
            reason = "CHECK_DELIVERY"
        elif self._settle_product_blocker(db, batch, token, product, reported_failure=reason == "PRODUCT_FAILED"):
            return
        elif reason == "CLI_NO_PROGRESS" and self._settle_isolated_no_progress(db, batch, token, product):
            return
        elif reason == "PRODUCT_FAILED":
            reason = "CLI_NO_DRAFT"
        allowed = ("CLI_TIMEOUT", "CLI_SESSION_UNAVAILABLE", "CLI_IMAGE_UNAVAILABLE", "CLI_PROMPT_UNAVAILABLE",
                   "CLI_NO_DRAFT", "AGENT_BUSY", "LEASE_RECOVERY_PENDING", "WORKER_STORE_DISABLED")
        apply_outcome(batch, "pause", reason if reason in REASONS or reason in allowed else "CHECK_DELIVERY",
                      detail=diagnostic)

    def receive(self, agent, body):
        with self.sessions.begin() as db:
            batch = db.get(Batch, body.get("id"), with_for_update=True)
            if not self.authorized(batch, body.get("ticket")) or batch.agent != agent:
                return
            if batch.state.get("mode") == "audit":
                if batch.state.get("submitted"):
                    apply_outcome(batch, "delivered", "", db)
                else:
                    reason = str(body.get("reason", ""))
                    apply_outcome(batch, "pause", reason if re.fullmatch("[A-Z_]{2,60}", reason) else "CLI_NO_PROGRESS")
                return
            token, state = self.token(db, batch), batch.state
            token_usage = body.get("tokenUsage")
            if isinstance(token_usage, dict) and isinstance(state.get("lease"), dict) and "leaseVersion" in state["lease"]:
                try:
                    self.gateway.tool(token, "job_record_usage", lease=state["lease"], tokenUsage=token_usage)
                except GatewayError:
                    pass
            reason = body.get("reason") if isinstance(body.get("reason"), str) else ""
            diagnostic = body["diagnostic"][:300] if isinstance(body.get("diagnostic"), str) else None
            try:
                status = self.gateway.tool(token, "run_status", runId=state["run"])
                if status["successful"] == 1:
                    apply_outcome(batch, "delivered", "", db)
                    return
                product = self.gateway.tool(token, "job_status", jobId=state["lease"]["jobId"])
                self._settle_result(db, batch, token, product, reason, diagnostic)
            except GatewayError as error:
                if str(error) in TRANSIENT_GATEWAY_ERRORS:
                    # Retry the receipt for this lease before ever dispatching the model again.
                    batch.state = {**batch.state, "pendingResult": {
                        "leaseId": state["lease"]["leaseId"], "reason": reason[:64], "diagnostic": diagnostic}}
                self._pause_gateway_error(batch, error)

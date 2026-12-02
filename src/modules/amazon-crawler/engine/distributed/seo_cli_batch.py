"""One immutable job list and one in-flight product per operator-selected machine."""
import hashlib
import hmac
import secrets
import time
import uuid

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from .seo_cli_gateway import GatewayError, PRODUCT_BLOCKERS, SeoGateway
from .cli_fleet import CliFleet
from .machine_cli import REASONS
from .seo_cli_models import SeoCliBatch as Batch, SeoCliGrant as Grant


def public_batch(batch):
    state = batch.state
    return {"id": batch.id, "agent": batch.agent, "status": batch.status,
            "agentName": state.get("agentName", ""), "total": len(state["jobIds"]), "current": state["jobIds"][state["cursor"]] if state["cursor"] < len(state["jobIds"]) else None,
            "pausing": bool(state.get("pauseRequested")) and batch.status == "running",
            "outcomes": state["outcomes"], "reason": state.get("reason", ""),
            **{key: state[key] for key in ("runner", "model", "effort")}}


def apply_outcome(batch, outcome, reason):
    state = dict(batch.state)
    state.pop("ticketHash", None)
    state["reason"] = reason
    if outcome == "pause":
        batch.status = "paused"
    else:
        job = state["jobIds"][state["cursor"]]
        state["outcomes"] = [*state["outcomes"], {"jobId": job, "status": outcome, "reason": reason}]
        state["cursor"] += 1
        for key in ("run", "lease", "claimKey", "blocker", "productLabel"):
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
            grants = dict(db.execute(select(Grant.agent, Grant.public_key)).all())
            occupied = dict(db.execute(select(Batch.active_agent, Batch.store).where(Batch.active_agent.is_not(None))).all())
            runs = db.scalars(select(Batch).where(Batch.store == store).order_by(Batch.created.desc(), Batch.id.desc()).limit(15))
            return {"machines": [{**{k: info[k] for k in ("name", "models", "efforts")}, "id": agent,
                                  "profile": self._machine_profile(agent), "busyStore": occupied.get(agent), "granted": agent in grants, "enabled": grants.get(agent) == info["key"]}
                                 for agent, info in list(self.online.items())],
                    "batches": [public_batch(r) for r in runs]}

    def _machine_profile(self, agent):
        machine = self.fleet.machines.get(agent)
        if not machine:
            return None
        runner = machine["seoDefault"]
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
            if db.scalar(select(Batch.id).where(Batch.active_agent == agent)):
                raise HTTPException(409, "Hãy kết thúc lô đang gắn với máy trước khi thu hồi quyền.")
            self.gateway.admin("revoke", grant.issued_store, {"tokenId": grant.token_id})
            db.delete(grant)

    def start(self, store, body):
        agent = self.online.get(body.agent) or {}
        managed = body.agent in self.fleet.machines or not body.model or not body.runner
        if not managed and (body.model not in agent.get("models", {}).get(body.runner, []) or (body.effort and
                body.effort not in agent.get("efforts", {}).get(body.runner, {}).get(body.model, {}).get("levels", []))):
            raise HTTPException(409, "Máy, model hoặc mức suy luận chưa sẵn sàng.")
        with self.fleet.lock, self.sessions.begin() as db:
            grant = db.get(Grant, body.agent, with_for_update=True)
            if not grant or grant.public_key != agent.get("key"):
                raise HTTPException(403, "Hãy bật quyền SEO cho máy.")
            previous = db.get(Batch, str(body.requestId))
            selection = [store, body.agent, body.mode, body.query, body.jobId] if managed else [
                store, body.agent, body.runner, body.model, body.effort, body.mode, body.query, body.jobId]
            if body.mode == "selected":
                selection.append([[job.id, job.mode] for job in body.jobs])
            if previous:
                if previous.state.get("selection") != selection:
                    raise HTTPException(409, "Mã yêu cầu đã thuộc một lựa chọn khác.")
                return previous.id
            if db.scalar(select(Batch.id).where(Batch.active_agent == body.agent)):
                raise HTTPException(409, "Máy đang có lô SEO. Hãy tiếp tục hoặc kết thúc lô đó.")
            execution = {"runner": body.runner, "model": body.model, "effort": body.effort, "agentName": agent.get("name", "")}
            if managed:
                _, execution = self.fleet.choose(db, "seo", agent=body.agent)
            retry_ids = []
            if body.mode == "selected":
                jobs = [job.id for job in body.jobs]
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
                jobs = self.gateway.admin("cli-candidates", store, mode=body.mode, query=body.query, jobId=body.jobId)["jobIds"]
            if not jobs:
                raise HTTPException(409, "Không còn sản phẩm phù hợp với lựa chọn này.")
            batch = Batch(id=str(body.requestId), agent=body.agent, active_agent=body.agent, store=store,
                          status="queued", created=int(time.time()), state={"selection": selection, "jobIds": jobs, "cursor": 0, "outcomes": [],
                          **execution, "mode": body.mode, "retryIds": retry_ids})
            db.add(batch)
            try:
                db.flush()
            except IntegrityError:
                raise HTTPException(409, "Máy đã nhận lô khác.") from None
            return batch.id

    def action(self, store, batch_id, action):
        with self.fleet.lock, self.sessions.begin() as db:
            batch = db.get(Batch, batch_id, with_for_update=True)
            if not batch or batch.store != store:
                raise HTTPException(404, "Không tìm thấy lô SEO.")
            if action == "pause" and batch.status == "running":
                batch.state = {**batch.state, "pauseRequested": True}
            elif action == "pause" and batch.status == "queued":
                batch.status = "paused"
            elif action == "resume" and batch.status == "paused":
                if batch.agent not in self.online:
                    raise HTTPException(409, "Máy đang ngoại tuyến.")
                if batch.agent in self.fleet.machines:
                    self.fleet.choose(db, "seo", runner=batch.state["runner"], agent=batch.agent, expected=batch.state)
                batch.status = "queued"
                batch.state = {**batch.state, "pauseRequested": False, "reason": ""}
            elif action == "stop" and batch.status in ("paused", "queued"):
                if batch.state.get("run"):
                    self.gateway.tool(self.token(db, batch), "run_finish", sessionId=batch.state["session"],
                                      runId=batch.state["run"], requestId="stop-" + batch.id)
                batch.status, batch.active_agent = "stopped", None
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
        grant = db.get(Grant, batch.agent)
        if not grant:
            raise GatewayError("SEO_ACCESS_REVOKED")
        return self.gateway.cipher().decrypt(grant.protected_token.encode()).decode()

    def disconnected(self, agent=None):
        with self.sessions.begin() as db:
            query = select(Batch).where(Batch.status == "running")
            if agent:
                query = query.where(Batch.agent == agent)
            for batch in db.scalars(query.with_for_update()):
                apply_outcome(batch, "pause", "AGENT_DISCONNECTED")

    def claim(self, agent):
        return self.claim_and_report(agent)[0]

    def claim_and_report(self, agent):
        with self.sessions.begin() as db:
            batch = db.scalar(select(Batch).where(Batch.active_agent == agent, Batch.status == "queued").with_for_update(skip_locked=True))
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
                    if spec.get("seo") or (spec.get("model"), spec.get("effort")) != (state["model"], state.get("effort")):
                        apply_outcome(batch, "pause", spec.get("seo") or "CLI_CONFIG_CHANGED")
                        return None, batch.id
                return self.prepare(db, batch), batch.id
            except GatewayError as error:
                apply_outcome(batch, "pause", str(error))
                return None, batch.id

    def prepare(self, db, batch):
        token = self.token(db, batch)
        state = dict(batch.state)
        job = state["jobIds"][state["cursor"]]
        base = batch.id + "-" + str(state["cursor"])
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
            apply_outcome(batch, "delivered", "")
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
                    call("run_finish", sessionId=state["session"], runId=state["run"], requestId="recover-" + base)
                    failed = observed["state"] in ("FAILED_FINAL", "BLOCKED") and observed["runId"] == state["run"]
                    apply_outcome(batch, "failed" if failed else "skipped", "CLI_PRODUCT_FAILED" if failed else "JOB_UNAVAILABLE")
                    return
                state.pop("lease")
                state["claimKey"] = uuid.uuid4().hex
                batch.state = dict(state)
        if not state.get("lease"):
            claimed = call("queue_claim_next", sessionId=state["session"], runId=state["run"],
                           jobId=job, requestId=state.get("claimKey", base))
            if not claimed["lease"]:
                call("run_finish", sessionId=state["session"], runId=state["run"], requestId="skip-" + base)
                apply_outcome(batch, "skipped", claimed.get("stopReason", "JOB_UNAVAILABLE"))
                return
            state["lease"] = claimed["lease"]
        product_status = call("job_status", jobId=job)
        job_status = product_status["status"]
        state["productLabel"] = str(product_status.get("sourceIdentity") or job)[:200]
        ticket = secrets.token_urlsafe(32)
        state["ticketHash"] = hashlib.sha256(ticket.encode()).hexdigest()
        batch.state, batch.status = state, "running"
        return {"type": "seo_cli_assignment", "id": batch.id, "ticket": ticket, "jobId": job, "store": batch.store,
                "productLabel": state["productLabel"], "processed": state["cursor"], "total": len(state["jobIds"]),
                "awaitDelivery": job_status in ("VALIDATING", "REVIEW_READY"),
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
            return self.token(db, batch), batch.state["lease"]

    def record_blocker(self, batch_id, ticket, code):
        if not isinstance(code, str) or code not in PRODUCT_BLOCKERS:
            raise HTTPException(422, "Mã lỗi sản phẩm không hợp lệ.")
        with self.sessions.begin() as db:
            batch = db.get(Batch, batch_id, with_for_update=True)
            if not self.authorized(batch, ticket):
                raise HTTPException(403)
            batch.state = {**batch.state, "blocker": code}

    def receive(self, agent, body):
        with self.sessions.begin() as db:
            batch = db.get(Batch, body.get("id"), with_for_update=True)
            if not self.authorized(batch, body.get("ticket")) or batch.agent != agent:
                return
            token, state = self.token(db, batch), batch.state
            try:
                status = self.gateway.tool(token, "run_status", runId=state["run"])
                if status["successful"] == 1:
                    apply_outcome(batch, "delivered", "")
                    return
                reason = body.get("reason")
                if reason == "PRODUCT_FAILED":
                    status = self.gateway.tool(token, "job_status", jobId=state["lease"]["jobId"])["status"]
                    if status not in ("VALIDATING", "REVIEW_READY") and (state.get("blocker") or status == "NEEDS_CHANGES"):
                        code = state.get("blocker") or "VALIDATION_REPAIR_EXHAUSTED"
                        self.gateway.tool(token, "job_report_failure", lease=state["lease"], code=code,
                                          retryable=False, requestId="failed-" + state["lease"]["leaseId"])
                        self.gateway.tool(token, "run_finish", sessionId=state["session"], runId=state["run"],
                                          requestId="finish-" + state["lease"]["leaseId"])
                        apply_outcome(batch, "failed", code)
                        return
                    reason = "CHECK_DELIVERY" if status in ("VALIDATING", "REVIEW_READY") else "CLI_NO_DRAFT"
                apply_outcome(batch, "pause", reason if isinstance(reason, str) and (reason in REASONS or reason in ("CLI_AUTH", "CLI_QUOTA", "CLI_UNAVAILABLE",
                    "CLI_TIMEOUT", "CLI_SESSION_UNAVAILABLE", "CLI_IMAGE_UNAVAILABLE", "CLI_PROMPT_UNAVAILABLE", "CLI_NO_DRAFT", "AGENT_BUSY")) else "CHECK_DELIVERY")
            except GatewayError as error:
                apply_outcome(batch, "pause", str(error))

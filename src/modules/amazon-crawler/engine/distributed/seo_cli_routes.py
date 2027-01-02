import asyncio
import json
import logging
import os
import uuid
from typing import Literal
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field, model_validator
from .draft_audit import install_audit
from .publication_queue import install_publications
from .amazon_sales import install_amazon_sales
from .draft_audit_mcp import review_rpc
from .operator_authorization import OperatorCredentials
from .seo_cli_gateway import GatewayError, extract_mcp_error, scoped_rpc

logger = logging.getLogger(__name__)


class SelectedJob(BaseModel):
    id: str = Field(min_length=1, max_length=200)
    mode: Literal["waiting", "attention"]


class BatchRequest(BaseModel):
    agent: str = Field(min_length=1, max_length=64)
    runner: Literal["codex", "agy"] | None = None
    model: str | None = Field(default=None, min_length=1, max_length=128)
    effort: str | None = Field(default=None, max_length=24)
    requestId: uuid.UUID
    mode: Literal["waiting", "attention", "selected", "audit"]
    draftIds: list[str] | None = Field(default=None, max_length=5000)
    feedback: dict | None = None
    query: str = Field(default="", max_length=250)
    jobId: str = Field(default="", max_length=200)
    quantity: int | None = Field(default=None, gt=0, le=2147483647, strict=True)
    jobs: list[SelectedJob] | None = Field(default=None, min_length=1, max_length=5000)

    @model_validator(mode="after")
    def validate_selection(self):
        if self.mode == "audit":
            if not self.draftIds or not self.runner or self.jobs or self.quantity or self.jobId or self.query:
                raise ValueError("Choose review products and a CLI")
            if self.feedback:
                if not isinstance(self.feedback.get("revisions"), dict):
                    raise ValueError("Invalid feedback")
                if "items" in self.feedback:
                    items = self.feedback.get("items")
                    if (not isinstance(items, list) or not items or len(items) > 50
                            or any(not isinstance(it, dict) or not isinstance(it.get("field"), str)
                                   or not it["field"].strip() or not isinstance(it.get("text"), str)
                                   or not it["text"].strip() or len(it["text"]) > 2000 for it in items)):
                        raise ValueError("Invalid feedback")
                elif (not isinstance(self.feedback.get("text"), str)
                        or not self.feedback["text"].strip() or len(self.feedback["text"]) > 2000
                        or not isinstance(self.feedback.get("field"), str) or not self.feedback["field"].strip()):
                    raise ValueError("Invalid feedback")
        elif self.draftIds or self.feedback:
            raise ValueError("Review parameters require audit mode")
        if (self.mode == "selected") != (self.jobs is not None):
            raise ValueError("Explicit selections require selected mode and at least one job")
        if self.jobs and (self.query or self.jobId or len({job.id for job in self.jobs}) != len(self.jobs)):
            raise ValueError("Choose distinct job IDs without other filters")
        if self.quantity is not None and (self.mode == "selected" or self.jobId):
            raise ValueError("Quantity and explicit job IDs are mutually exclusive")
        return self


class MachineRequest(BaseModel):
    agent: str = Field(min_length=1, max_length=64)


def install_seo_cli(app, service, notify, require_actor):
    def operator(request: Request):
        actor = require_actor(request)
        if actor != "public":
            return actor
        # SEO access can spend model quota and deliver publishable content.
        # Even if crawling is public, require a signed operator session or Basic credentials.
        name, password = os.getenv("FFP_OPERATOR_USERNAME"), os.getenv("FFP_OPERATOR_PASSWORD")
        if not name or not password or not OperatorCredentials(name, password).accepts_request(request.headers):
            raise HTTPException(401, "Cần đăng nhập tài khoản vận hành SEO.", headers={"WWW-Authenticate": 'Basic realm="FFP Tool"'})
        return name

    router = APIRouter(prefix="/api/v1/operator/seo-cli", dependencies=[Depends(operator)])

    @app.exception_handler(GatewayError)
    async def gateway_failed(request, error):
        from fastapi.responses import JSONResponse
        return JSONResponse({"detail": str(error)}, status_code=409)

    install_audit(router, service, operator)
    install_publications(router, service, operator)
    install_amazon_sales(router, service, operator, notify)

    @router.get("/{store}")
    def snapshot(store: str, mode: Literal["waiting", "attention"] | None = None,
                 query: str = Query(default="", max_length=250)):
        snapshot = service.snapshot(store)
        if mode:
            try:
                snapshot["availability"] = service.gateway.admin("cli-availability", store, mode=mode, query=query)
            except GatewayError as error:
                snapshot["availabilityError"] = str(error)
        return snapshot

    @router.post("/{store}/enable")
    def enable(store: str, body: MachineRequest):
        service.grant(store, body.agent)
        return {"enabled": True}

    @router.post("/{store}/revoke")
    def revoke(store: str, body: MachineRequest):
        service.revoke(body.agent)
        return {"enabled": False}

    @router.post("/{store}/start")
    async def start(store: str, body: BatchRequest):
        batch_id = await asyncio.to_thread(service.start, store, body)
        batch = await asyncio.to_thread(service.activity, batch_id)
        await notify(body.agent, {"type": "work_available"})
        return {"id": batch_id, "total": batch["total"]}

    @router.post("/{store}/{batch_id}/{action}")
    async def change(store: str, batch_id: uuid.UUID, action: Literal["pause", "resume", "stop"]):
        await asyncio.to_thread(service.action, store, str(batch_id), action)
        frame = await asyncio.to_thread(service.activity, str(batch_id))
        if frame:
            if frame["agent"] in service.fleet.machines:
                await notify(frame["agent"], frame)
            await notify(frame["agent"], {"type": "work_available"})
        return {"id": str(batch_id)}

    app.include_router(router)

    # Transport-only checks traverse the same worker ingress without granting a lease.
    @app.post("/api/v1/worker/seo-cli/probe/progress")
    def probe_progress():
        return {"protocol": "ffp-cli-probe-v1", "codexRuntimeProbe": True}

    @app.post("/api/v1/worker/seo-cli/probe/mcp")
    def probe_mcp(message: dict):
        method = message.get("method")
        params = message.get("params")
        if method == "tools/call" and not isinstance(params, dict):
            raise HTTPException(400)
        if "id" not in message and method == "notifications/initialized":
            return Response(status_code=202)
        response = {"jsonrpc": "2.0", "id": message.get("id")}
        if method == "initialize":
            result = {"protocolVersion": "2025-03-26", "serverInfo": {"name": "ffp-cli-probe", "version": "1"},
                      "capabilities": {"tools": {}}}
        elif method == "tools/list":
            result = {"tools": [{"name": "ffp_probe", "description": "Test the FFP MCP connection.",
                                 "inputSchema": {"type": "object", "properties": {}}}]}
        elif method == "ping":
            result = {}
        elif method == "tools/call" and params.get("name") == "ffp_probe":
            result = {"content": [{"type": "text", "text": "ok"}]}
        else:
            return {**response, "error": {"code": -32601, "message": "Method unavailable on the connection probe"}}
        return {**response, "result": result}

    @app.post("/api/v1/worker/seo-cli/{batch_id}/{action}")
    async def relay(batch_id: uuid.UUID, action: Literal["mcp", "progress"], request: Request, completedTurn: uuid.UUID | None = None):
        auth = request.headers.get("authorization", "")
        if not auth.startswith("Bearer ") or len(auth) > 128:
            raise HTTPException(403)
        token, lease = await asyncio.to_thread(service.access, str(batch_id), auth[7:])
        if action == "progress" and lease.get("audit"):
            return await asyncio.to_thread(review_rpc, service, str(batch_id), auth[7:])
        if action == "progress":
            run = await asyncio.to_thread(service.gateway.tool, token, "run_status", runId=lease["runId"])
            if run["successful"] == 1:
                return {"delivered": True}
            try:
                await asyncio.to_thread(service.gateway.tool, token, "queue_heartbeat", lease=lease, requestId=uuid.uuid4().hex)
            except GatewayError as error:
                if str(error) == "STALE_LEASE" and (await asyncio.to_thread(
                        service.gateway.tool, token, "run_status", runId=lease["runId"]))["successful"] == 1:
                    return {"delivered": True}
                raise
            status = await asyncio.to_thread(service.gateway.tool, token, "job_status", jobId=lease["jobId"])
            return await asyncio.to_thread(service.turn_progress, str(batch_id), auth[7:], status,
                                           str(completedTurn) if completedTurn else None)
        raw = bytearray()
        async for part in request.stream():
            raw.extend(part)
            if len(raw) > 1000000:
                raise HTTPException(413)
        try:
            message = json.loads(raw)
        except ValueError:
            raise HTTPException(400) from None
        if not isinstance(message, dict) or not isinstance(message.get("params", {}), dict):
            raise HTTPException(400)
        if "id" not in message:
            return Response(status_code=202)
        if lease.get("audit"):
            return await asyncio.to_thread(review_rpc, service, str(batch_id), auth[7:], message)
        params = message.get("params", {})
        blocker_payload = None
        blocker_tool = None
        if message.get("method") == "tools/call":
            if await asyncio.to_thread(service.repair_exhausted, str(batch_id), auth[7:]):
                return {"jsonrpc": "2.0", "id": message["id"], "result": {
                    "isError": True, "content": [{"type": "text", "text":
                        "Two corrections failed validation. End this turn now. FFP will reconcile the job."}]}}
            if params.get("name") == "job_report_blocker":
                blocker_tool = "job_report_blocker"
                blocker_payload = params.get("arguments", {})
            elif (
                params.get("name") == "job_patch_draft"
                and isinstance(params.get("arguments"), dict)
                and isinstance(params["arguments"].get("blocker"), dict)
            ):
                blocker_tool = "job_patch_draft"
                blocker_payload = params["arguments"]["blocker"]
        if blocker_tool is not None:
            if not isinstance(blocker_payload, dict):
                raise HTTPException(422, "Thông tin lỗi sản phẩm không hợp lệ.")
            try:
                await asyncio.to_thread(
                    service.record_blocker,
                    str(batch_id),
                    auth[7:],
                    blocker_payload.get("code"),
                    blocker_payload.get("collectionIds"),
                )
            except HTTPException as error:
                if error.status_code != 422:
                    raise
                logger.warning(
                    "[seo-cli mcp error] batch=%s job=%s tool=%s code=INVALID_BLOCKER summary=%s",
                    batch_id,
                    lease["jobId"],
                    blocker_tool,
                    str(error.detail)[:300],
                )
                await asyncio.to_thread(
                    service.record_tool_error,
                    str(batch_id),
                    auth[7:],
                    blocker_tool,
                    "INVALID_BLOCKER",
                    str(error.detail),
                )
                return {
                    "jsonrpc": "2.0",
                    "id": message["id"],
                    "result": {
                        "isError": True,
                        "content": [{"type": "text", "text": str(error.detail) if blocker_payload.get("code") == "KEYWORD_CONFLICT"
                                     else f"{error.detail} Use catalog collectionIds from this store."}],
                    },
                }
            return {
                "jsonrpc": "2.0",
                "id": message["id"],
                "result": {
                    "content": [{
                        "type": "text",
                        "text": json.dumps({"stage": "STOPPED", "status": "WAITING_INPUT", "blockerRecorded": True}),
                    }],
                },
            }
        reply = await asyncio.to_thread(scoped_rpc, service.gateway, token, lease, message)
        mcp_error = extract_mcp_error(reply)
        if message.get("method") == "tools/call":
            if mcp_error:
                tool_name = params.get("name") or "mcp"
                logger.warning("[seo-cli mcp error] batch=%s job=%s tool=%s code=%s summary=%s",
                               batch_id, lease["jobId"], tool_name, mcp_error[0],
                               "Selected keywords require revision" if mcp_error[0] == "KEYWORD_CONFLICT" else mcp_error[1])
                await asyncio.to_thread(service.record_tool_error, str(batch_id), auth[7:],
                                        tool_name, mcp_error[0], mcp_error[1])
                if mcp_error[0] == "MCP_INVALID_ARGUMENTS":
                    hint = ("Correct the listed fields and resend complete arguments using saved evidence. "
                            "Include required arrays, using [] only when no values apply. Never fabricate values.")
                    if tool_name == "job_analyze_and_research":
                        hint += " Include nonempty visualEntities and sceneContext, and one observation per imageId."
                        if "analysis.evidence" in mcp_error[1]:
                            hint += (
                                " Rebuild each affected entry using the supplied imageId and one nonempty observation string"
                                " (singular, include all reasons here). Remove other keys except applicable overlays,"
                                " matchingWallet, notebookSet and matSurface. Only for doormats, matSurface must be"
                                " coir, regular or uncertain. Preserve the actual overlay findings."
                            )
                    return {"jsonrpc": "2.0", "id": message["id"], "result": {
                        "isError": True, "content": [{"type": "text", "text": mcp_error[1] + " " + hint}]}}
            else:
                await asyncio.to_thread(service.record_tool_activity, str(batch_id), auth[7:], params.get("name"))
        return reply

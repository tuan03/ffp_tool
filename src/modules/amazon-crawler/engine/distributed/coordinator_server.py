"""FastAPI coordinator for distributed Amazon crawler agents."""

from __future__ import annotations

import asyncio
import base64
import gzip
import io
import json
import os
import re
import shutil
import uuid
import zipfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Query, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from sqlalchemy import select, text

from ..image_processing import ImageProcessingService, normalize_profile, process_image_bytes
from ..etsy_presets import uses_etsy_product_profiles
from ..etsy_crawler import EtsyCrawlError, EtsyExcludedListingError, EtsyListingNotFoundError, fetch_etsy_api_baseline
from ..review_export import build_review_workbook
from . import AGENT_VERSION, PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS
from .etsy_auth_store import EtsyAuthError, EtsyRateLimitError
from .release_catalog import cached_release_version
from .pipeline_health import attach_pipeline_health
from .coordinator_models import Base, CrawlTask, create_database_engine, create_session_factory
from .coordinator_store import ActiveJobExistsError, CoordinatorStore, ProductPipelineActiveError
from .asin_discovery import Discovery, Run as DiscoveryRun, model_catalog
from .discovery_routes import install_discovery
from .seo_cli_batch import SeoCli
from .seo_cli_identity import verified_key
from .seo_cli_routes import install_seo_cli
from .publication_queue import run_publications
from . import sales_collection
from .shopify_family_verification import verify_shopify_family, verify_operator_cleared_seo
from .image_profile_repository import ImageProfileRepository
from .coordinator_migrations import migrate_coordinator
from .operator_authorization import OperatorAudit, OperatorCredentials, install_operator_authorization
from .agent_keys import install_agent_key_routes
from .agent_identity import AgentSecurity, install_enrollment_routes
from .agent_key_lifecycle import install_key_lifecycle_routes
from .agent_command_ledger import AgentCommandLedger, AgentCommandRequest, BulkAgentCommandRequest
from .agent_runtime_config import AgentRuntimeConfig
from .global_admission_gate import GlobalAdmissionGateRequest
from .fleet_circuit_breaker import FleetCircuitBreakerResetRequest, reset as reset_fleet_circuit_breaker, snapshot as fleet_circuit_breaker_snapshot
from .protocol import payload_checksum, require_message, utc_iso
from ..observability import safe_fields, write_log


class ResultPayloadTooLarge(ValueError):
    pass


def debug_event(event: str, **details: Any) -> None:
    payload = safe_fields({
        "timestamp": utc_iso(),
        "component": "crawler-coordinator",
        "event": event,
        **details,
    })
    write_log(Path(".runtime/logs/coordinator-debug.jsonl"), payload)
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def positive_environment_integer(name: str, default: int) -> int:
    try:
        return max(1, int(os.environ.get(name, str(default))))
    except ValueError:
        return default


def decompress_gzip_limited(payload: bytes, *, maximum_bytes: int) -> bytes:
    with gzip.GzipFile(fileobj=io.BytesIO(payload), mode="rb") as stream:
        decompressed = stream.read(maximum_bytes + 1)
    if len(decompressed) > maximum_bytes:
        raise ResultPayloadTooLarge(f"Decompressed result payload exceeds {maximum_bytes} bytes.")
    return decompressed


async def read_request_body_limited(request: Request, *, maximum_bytes: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > maximum_bytes:
            raise ResultPayloadTooLarge(f"Result payload exceeds {maximum_bytes} bytes.")
        chunks.append(chunk)
    return b"".join(chunks)


class ConnectionManager:
    def __init__(self) -> None:
        self.connections: dict[str, WebSocket] = {}
        self.runtime: dict[str, dict[str, Any]] = {}
        self.lock = asyncio.Lock()
        self.cache_requests: dict[str, dict[str, Any]] = {}

    async def add(self, client_id: str, websocket: WebSocket) -> bool:
        async with self.lock:
            if client_id in self.connections:
                return False
            self.connections[client_id] = websocket
            return True

    async def remove(self, client_id: str, websocket: WebSocket) -> bool:
        async with self.lock:
            if self.connections.get(client_id) is websocket:
                self.connections.pop(client_id, None)
                self.runtime.pop(client_id, None)
                return True
            return False

    async def update_runtime(
        self,
        client_id: str,
        *,
        active_tasks: int,
        available_slots: int,
        current_tasks: Any = None,
        executing_task_ids: Any = None,
        capabilities: Any = None,
    ) -> None:
        async with self.lock:
            if client_id not in self.connections:
                return
            previous = self.runtime.get(client_id, {})
            runtime = {
                "activeTasks": max(0, int(active_tasks)),
                "availableSlots": max(0, int(available_slots)),
                "readyForTasks": bool(previous.get("readyForTasks", False)),
                "currentTasks": self._bounded_current_tasks(current_tasks) if current_tasks is not None else list(previous.get("currentTasks") or []),
                "executingTaskIds": sorted({str(value) for value in executing_task_ids[:32] if isinstance(value, str) and value}) if isinstance(executing_task_ids, list) else list(previous.get("executingTaskIds") or []),
                "capabilities": self._bounded_capabilities(capabilities) if capabilities is not None else dict(previous.get("capabilities") or {}),
            }
            self.runtime[client_id] = runtime

    async def runtime_snapshot(self) -> dict[str, dict[str, Any]]:
        async with self.lock:
            return {
                client_id: {
                    **status,
                    "currentTasks": [dict(task) for task in status.get("currentTasks") or []],
                    "executingTaskIds": list(status.get("executingTaskIds") or []),
                    "capabilities": dict(status.get("capabilities") or {}),
                }
                for client_id, status in self.runtime.items()
            }

    async def is_connected(self, client_id: str) -> bool:
        async with self.lock:
            return client_id in self.connections

    @staticmethod
    def _bounded_capabilities(value: Any) -> dict[str, bool]:
        source = value if isinstance(value, dict) else {}
        return {
            key: bool(source.get(key))
                for key in (
                    "amazon", "etsy", "pinterest", "pinterestBrowserLoggedIn", "durablePendingPurgeV1",
                    "durableRestartV1", "pauseReleaseV1", "preaureumProfilesV1",
                )
            if key in source
        }

    @staticmethod
    def _bounded_current_tasks(value: Any) -> list[dict[str, Any]]:
        if not isinstance(value, list):
            return []
        allowed_fields = (
            "taskId", "jobId", "leaseId", "channel", "stage", "source", "niche",
            "product", "queryCount", "message", "percent", "updatedAt",
        )
        tasks: list[dict[str, Any]] = []
        for raw_task in value[:32]:
            if not isinstance(raw_task, dict):
                continue
            task = {key: raw_task.get(key) for key in allowed_fields if key in raw_task}
            for key in ("taskId", "jobId", "leaseId", "channel", "stage", "source", "niche", "product", "message", "updatedAt"):
                if key in task:
                    task[key] = str(task[key] or "")[:500]
            for key in ("queryCount", "percent"):
                if key in task:
                    try:
                        task[key] = max(0, int(task[key] or 0))
                    except (TypeError, ValueError):
                        task[key] = 0
            tasks.append(task)
        return tasks

    async def reserve_tasks(self, client_id: str, count: int) -> None:
        async with self.lock:
            status = self.runtime.get(client_id)
            if status is None:
                return
            reserved = max(0, min(int(count), status["availableSlots"]))
            status["activeTasks"] += reserved
            status["availableSlots"] -= reserved

    async def update_available_slots(self, client_id: str, available_slots: int) -> None:
        async with self.lock:
            status = self.runtime.get(client_id)
            if status is None:
                return
            capacity = status["activeTasks"] + status["availableSlots"]
            available = max(0, min(int(available_slots), capacity))
            status["availableSlots"] = available
            status["activeTasks"] = capacity - available
            status["readyForTasks"] = True

    async def update_running_task_ids(self, client_id: str, task_ids: list[str]) -> None:
        async with self.lock:
            if client_id not in self.connections:
                return
            previous = self.runtime.get(client_id, {})
            current_tasks = self._bounded_current_tasks([{"taskId": task_id} for task_id in task_ids])
            self.runtime[client_id] = {
                "activeTasks": len(current_tasks),
                "availableSlots": max(0, int(previous.get("availableSlots", 0))),
                "readyForTasks": bool(previous.get("readyForTasks", False)),
                "currentTasks": current_tasks,
                "executingTaskIds": sorted({str(value) for value in task_ids[:32] if isinstance(value, str) and value}),
                "capabilities": dict(previous.get("capabilities") or {}),
            }

    async def broadcast(self, payload: dict[str, Any]) -> None:
        async with self.lock:
            connections = list(self.connections.values())
        await asyncio.gather(*(connection.send_json(payload) for connection in connections), return_exceptions=True)

    async def send_to_client(self, client_id: str, payload: dict[str, Any]) -> bool:
        async with self.lock:
            connection = self.connections.get(client_id)
        if connection is None:
            return False
        try:
            await connection.send_json(payload)
            return True
        except Exception:
            return False

    async def connected_client_ids(self) -> set[str]:
        async with self.lock:
            return set(self.connections)

    async def record_cache_response(self, client_id: str, payload: dict[str, Any]) -> None:
        request_id = str(payload.get("requestId") or "")
        async with self.lock:
            pending = self.cache_requests.get(request_id)
            if pending is None or client_id not in pending["expected"]:
                return
            pending["responses"][client_id] = payload
            if pending["expected"].issubset(pending["responses"]):
                pending["event"].set()

    async def request_client_cache_operation(
        self, message_type: str, *, payload: dict[str, Any] | None = None,
        timeout_seconds: float = 10.0,
    ) -> dict[str, Any]:
        request_id = uuid.uuid4().hex
        async with self.lock:
            connections = dict(self.connections)
            pending = {
                "expected": set(connections),
                "responses": {},
                "event": asyncio.Event(),
            }
            self.cache_requests[request_id] = pending
        if not connections:
            async with self.lock:
                self.cache_requests.pop(request_id, None)
            return {"requestedClients": 0, "respondedClients": 0, "failedClients": 0,
                    "removedFiles": 0, "removedBytes": 0, "discardedJobs": 0, "clients": []}
        send_results = await asyncio.gather(*(
            connection.send_json({"type": message_type, "requestId": request_id, **(payload or {})})
            for connection in connections.values()
        ), return_exceptions=True)
        failed_clients = {client_id for client_id, result in zip(connections, send_results) if isinstance(result, Exception)}
        async with self.lock:
            pending["expected"].difference_update(failed_clients)
            if pending["expected"].issubset(pending["responses"]):
                pending["event"].set()
        try:
            await asyncio.wait_for(pending["event"].wait(), timeout=timeout_seconds)
        except (TimeoutError, asyncio.TimeoutError):
            pass
        async with self.lock:
            self.cache_requests.pop(request_id, None)
            responses = dict(pending["responses"])
        client_results = [{"clientId": client_id, **response} for client_id, response in responses.items()]
        return {
            "requestedClients": len(connections),
            "respondedClients": len(responses),
            "failedClients": sum(1 for response in responses.values() if response.get("error")),
            "removedFiles": sum(int(response.get("removedFiles") or 0) for response in responses.values()),
            "removedBytes": sum(int(response.get("removedBytes") or 0) for response in responses.values()),
            "discardedJobs": sum(int(response.get("discardedJobs") or 0) for response in responses.values()),
            "clients": client_results,
        }

    async def clear_client_caches(self, *, timeout_seconds: float = 10.0) -> dict[str, Any]:
        return await self.request_client_cache_operation("clear_cache", timeout_seconds=timeout_seconds)


def find_project_root() -> Path:
    current = Path(__file__).resolve()
    for parent in current.parents:
        if (parent / "package.json").is_file() or (parent / "src").is_dir():
            return parent
    if len(current.parents) >= 4:
        return current.parents[3]
    return current.parent


def create_coordinator_app(*, database_url: str | None = None, create_schema: bool = True,
                           operator_credentials: OperatorCredentials | None = None,
                           agent_environment: str | None = None,
                           operator_auth_disabled: bool = False) -> FastAPI:
    if operator_auth_disabled and operator_credentials is not None:
        raise ValueError("Public operator mode cannot also configure operator credentials")
    if agent_environment is not None and operator_credentials is None:
        raise ValueError("Secure agents require operator authorization")
    engine = create_database_engine(database_url)
    sessions = create_session_factory(engine)
    store = CoordinatorStore(sessions)
    command_ledger = AgentCommandLedger(sessions)
    manager = ConnectionManager()
    from .etsy_discovery import listing_rows, search_page
    discovery = Discovery(sessions, store)
    seo_cli = SeoCli(sessions, discovery.fleet)
    discovery_checks: set[asyncio.Task] = set()
    async def notify_cli_activity(client_id, activity, run_id):
        if client_id in discovery.fleet.machines:
            frame = await asyncio.to_thread(activity, run_id)
            if frame and frame["agent"] == client_id:
                await manager.send_to_client(client_id, frame)

    async def check_discovery(run_id, client_id, lease):
        await asyncio.to_thread(discovery.verify, run_id, lease=lease)
        await notify_cli_activity(client_id, discovery.activity, run_id)
        await manager.send_to_client(client_id, {"type": "work_available"})

    async def run_etsy_search(client_id, work):
        # Network I/O is outside the websocket reader and DB locks. receive() fences stale leases.
        reply = {"id": work["id"], "lease": work["lease"]}
        try:
            seed = work.get("expandAsin")
            query = work.get("etsyKeyword") or work["keyword"]
            if not isinstance(query, str) or not query.strip() or len(query) > 160:
                raise ValueError("Invalid Etsy query")
            page = await asyncio.to_thread(search_page, store.etsy_auth, query, 1 if seed else work["page"],
                                           exclude=(seed,) if seed else ())
            reply.update(page)
            if seed:
                reply.update(expandedAsin=seed, seedTitle=work["seedTitle"], etsyKeyword=query)
        except EtsyRateLimitError as error:
            reply["error"] = str(error)
        except EtsyAuthError as error:
            detail = str(error).strip()
            reply["error"] = detail or "Không đọc được khóa API Etsy. Kiểm tra kết nối Etsy trên server."
        except (RuntimeError, ValueError, KeyError, TypeError, AttributeError, OSError):
            reply["error"] = "Không tải được trang kết quả Etsy. Hãy thử tiếp tục từ trang đã lưu."
        lease = await asyncio.to_thread(discovery.receive, client_id, reply)
        if lease:
            await check_discovery(work["id"], client_id, lease)
        else:
            await notify_cli_activity(client_id, discovery.activity, work["id"])
            await manager.send_to_client(client_id, {"type": "work_available"})

    def schedule_etsy_search(client_id, work):
        task = asyncio.create_task(run_etsy_search(client_id, work))
        discovery_checks.add(task)
        task.add_done_callback(discovery_checks.discard)

    cache_maintenance_lock = asyncio.Lock()
    project_root = find_project_root()
    image_processing_root = Path(
        os.environ.get("IMAGE_PROCESSING_CACHE_DIR", str(project_root / ".runtime" / "image-processing"))
    ).resolve()
    pinterest_runtime_root = Path(
        os.environ.get("PINTEREST_RUNTIME_ROOT", str(project_root / ".runtime" / "pinterest-pod"))
    ).resolve()
    pinterest_job_root = pinterest_runtime_root / "jobs"
    image_service = ImageProcessingService(
        image_processing_root,
        workers=positive_environment_integer("IMAGE_PROCESSING_WORKERS", 4),
        cache_ttl_minutes=positive_environment_integer("IMAGE_PROCESSING_CACHE_TTL_MINUTES", 60),
        legacy_profile_root=project_root / "Tool_crawer_New_update" / "config_file" / "image_processing_profiles",
        profile_repository=ImageProfileRepository(sessions) if engine.dialect.name == "postgresql" else None,
    )
    history_retention_minutes = positive_environment_integer(
        "AMAZON_COORDINATOR_JOB_RETENTION_MINUTES",
        60,
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if create_schema:
            migrate_coordinator(engine)
        with sessions.begin() as session:
            for run in session.query(DiscoveryRun).filter(DiscoveryRun.status.in_(['running', 'checking'])):
                run.status, run.lease = 'paused', ''
                run.state = {**run.state, 'reason': 'Server đã khởi động lại. Có thể tiếp tục từ trang đã lưu.'}
        await asyncio.to_thread(seo_cli.disconnected)
        await asyncio.to_thread(sales_collection.disconnect, seo_cli)
        await asyncio.to_thread(store.etsy_auth.bootstrap_from_env_if_empty)
        await asyncio.to_thread(store.backfill_asin_registry)
        await asyncio.to_thread(image_service.profiles.seed_shared, project_root / "config" / "image-processing-profiles")
        stop = asyncio.Event()

        async def run_maintenance_step(
            step_name: str,
            func: Any,
            *args: Any,
            timeout: float = 30.0,
            **kwargs: Any,
        ) -> tuple[bool, Any]:
            try:
                result = await asyncio.wait_for(
                    asyncio.to_thread(func, *args, **kwargs),
                    timeout=timeout,
                )
                return True, result
            except asyncio.CancelledError:
                raise
            except Exception as error:
                debug_event(
                    "maintenance_step_error",
                    step=step_name,
                    error=str(error),
                    errorType=type(error).__name__,
                )
                return False, None

        async def reap_loop() -> None:
            next_cleanup_at = 0.0
            while not stop.is_set():
                await run_maintenance_step("reap_expired", store.reap_expired)
                await run_maintenance_step("purge_stopped_jobs", store.purge_stopped_jobs)
                await run_maintenance_step("expire_pending_commands", command_ledger.expire_pending)
                loop_time = asyncio.get_running_loop().time()
                if loop_time >= next_cleanup_at:
                    next_cleanup_at = loop_time + 60
                    await run_maintenance_step("manual_uploads", clean_manual_uploads)
                    await run_maintenance_step("cleanup_telemetry", store.cleanup_telemetry, timeout=60.0)
                    await run_maintenance_step(
                        "cleanup_history",
                        store.cleanup_history,
                        timeout=60.0,
                        retention_minutes=history_retention_minutes,
                    )
                    await run_maintenance_step("cleanup_attempt_history", store.cleanup_attempt_history, timeout=60.0)
                    tokens_ok, protected_tokens = await run_maintenance_step(
                        "review_image_tokens",
                        store.review_image_tokens,
                        timeout=30.0,
                    )
                    if tokens_ok and protected_tokens is not None:
                        await run_maintenance_step(
                            "clear_expired_images",
                            image_service.clear_expired,
                            protected_tokens,
                            timeout=60.0,
                        )
                try:
                    await asyncio.wait_for(stop.wait(), timeout=5)
                except (TimeoutError, asyncio.TimeoutError):
                    pass

        task = asyncio.create_task(reap_loop())
        publisher = asyncio.create_task(run_publications(seo_cli, stop))
        app.state.maintenance_task = task
        app.state.is_ready = True
        try:
            yield
        finally:
            app.state.is_ready = False
            stop.set()
            await asyncio.gather(task, publisher, return_exceptions=True)
            if discovery_checks:
                await asyncio.gather(*discovery_checks, return_exceptions=True)
            image_service.close()
            engine.dispose()

    app = FastAPI(title="FFP Amazon Crawler Coordinator", version="1.0.0", lifespan=lifespan)

    from .manual_products import clean_manual_uploads, install_manual_products
    install_manual_products(app, store)
    app.state.store = store
    app.state.connection_manager = manager
    app.state.image_processing_service = image_service
    app.state.is_ready = False
    security = AgentSecurity(sessions, agent_environment) if agent_environment is not None else None
    app.state.agent_security = security
    operator_boundary_enabled = operator_credentials is not None or operator_auth_disabled
    unauthenticated_agent_command_types = frozenset({"PAUSE", "RESUME"})

    def require_agent_command_support(command_type: str) -> None:
        if security is not None:
            return
        if operator_boundary_enabled and command_type in unauthenticated_agent_command_types:
            return
        raise HTTPException(status_code=503, detail="Authenticated agent command is unavailable.")

    if security is not None:
        install_enrollment_routes(app, security)
    if operator_credentials is not None or operator_auth_disabled:
        install_operator_authorization(app, sessions, operator_credentials,
            allow_anonymous=operator_auth_disabled)
    if operator_credentials is not None and not operator_auth_disabled:
        install_key_lifecycle_routes(app, sessions, operator_credentials.username)
        install_agent_key_routes(app, sessions, operator_credentials.username)

    if operator_credentials is not None or operator_auth_disabled:

        @app.get("/api/v1/operator/security")
        def operator_security_contract() -> dict[str, int | bool]:
            return {"authRequired": not operator_auth_disabled, "authProtocol": 1}
    origins = [value.strip() for value in os.environ.get(
        "AMAZON_COORDINATOR_CORS_ORIGINS",
        "" if os.environ.get("NODE_ENV") == "production" else "http://localhost:5173,http://127.0.0.1:5173",
    ).split(",") if value.strip()]
    if os.environ.get("NODE_ENV") == "production" and "*" in origins:
        raise ValueError("Production Coordinator CORS requires explicit origins, not wildcard.")
    lan_origin_pattern = (
        r"^https?://(?:localhost|127\.0\.0\.1|10(?:\.\d{1,3}){3}|"
        r"192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::\d+)?$"
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_origin_regex=None if os.environ.get("NODE_ENV") == "production" else lan_origin_pattern,
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/api/v1/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "apiVersion": "v1",
            "protocolVersion": PROTOCOL_VERSION,
            "workerProtocolVersion": PROTOCOL_VERSION,
            "serverVersion": AGENT_VERSION,
        }

    @app.get("/api/v1/ready")
    def ready() -> dict[str, str]:
        task = getattr(app.state, "maintenance_task", None)
        if not app.state.is_ready or task is None or task.done():
            raise HTTPException(status_code=503, detail="Coordinator is not ready.")
        try:
            with engine.connect() as connection:
                connection.execute(text("SELECT 1 FROM coordinator_state LIMIT 1"))
        except Exception:
            raise HTTPException(status_code=503, detail="Coordinator database is unavailable.") from None
        return {"status": "ready"}

    @app.get("/api/v1/crawler-metrics")
    def get_crawler_metrics(job_id: str | None = Query(default=None, alias="jobId", max_length=40)) -> dict[str, Any]:
        return store.crawler_metrics(job_id=job_id)

    @app.get("/api/v1/crawl-jobs/{job_id}/traces/{request_id}")
    def get_crawl_trace(job_id: str, request_id: str, cursor: str | None = Query(default=None, max_length=64),
                        limit: int = Query(default=50, ge=1, le=100)) -> dict[str, Any]:
        try:
            trace = store.crawl_trace(job_id, request_id, cursor=cursor, limit=limit)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        if trace is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        return trace

    @app.post("/api/v1/asin-families/resolve")
    def resolve_asin_families(payload: dict[str, Any]) -> dict[str, Any]:
        try:
            raw_asins = payload.get("asins")
            if not isinstance(raw_asins, list):
                raise ValueError("asins must be an array.")
            return store.resolve_asin_families(
                str(payload.get("storeId") or ""),
                [str(asin) for asin in raw_asins],
            )
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.post("/api/v1/asin-families/activity")
    def filter_asin_activity(payload: dict[str, Any]) -> dict[str, Any]:
        try:
            asins = payload.get("asins")
            if not isinstance(asins, list) or any(not isinstance(asin, str) for asin in asins):
                raise ValueError("asins must be a string array.")
            return store.filter_asin_activity(str(payload.get("storeId") or ""), asins)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.post("/api/v1/etsy-listings/resolve")
    def resolve_etsy_listings(payload: dict[str, Any]) -> dict[str, Any]:
        try:
            raw_listings = payload.get("listingIds") if "listingIds" in payload else payload.get("listings")
            if not isinstance(raw_listings, list):
                raise ValueError("listingIds must be an array.")
            return store.resolve_etsy_listings(
                str(payload.get("storeId") or ""),
                [str(item) for item in raw_listings],
            )
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.post("/api/v1/etsy-listings/activity")
    def filter_etsy_activity(payload: dict[str, Any]) -> dict[str, Any]:
        try:
            listings = payload.get("listingIds") if "listingIds" in payload else payload.get("listings")
            if not isinstance(listings, list) or any(not isinstance(item, str) for item in listings):
                raise ValueError("listingIds must be a string array.")
            return store.filter_etsy_activity(str(payload.get("storeId") or ""), listings)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.get("/api/v1/etsy/auth/status")
    async def get_etsy_auth_status(request: Request) -> JSONResponse:
        require_operator_actor(request)
        status = await asyncio.to_thread(store.etsy_auth.get_status)
        return JSONResponse(status, headers={"Cache-Control": "no-store"})

    @app.post("/api/v1/etsy/auth/test")
    async def test_etsy_auth_connection(request: Request, payload: dict[str, Any] | None = None) -> JSONResponse:
        require_operator_actor(request)
        refresh_oauth = bool((payload or {}).get("refreshOauth", False))
        try:
            outcome = await asyncio.to_thread(store.etsy_auth.test_connection, refresh_oauth=refresh_oauth)
            listing = (payload or {}).get("listingId")
            if listing is not None:
                if not isinstance(listing, str) or not re.fullmatch(r"[0-9]{6,20}", listing):
                    raise HTTPException(422, "Listing ID không hợp lệ.")
                details, _ = await asyncio.to_thread(
                    store.etsy_auth.request_json, f"listings/{listing}", oauth=False)
                outcome["listingVerified"] = (isinstance(details, dict)
                                              and str(details.get("listing_id")) == listing
                                              and details.get("state") == "active")
            return JSONResponse(outcome, headers={"Cache-Control": "no-store"})
        except EtsyRateLimitError as error:
            return JSONResponse(
                {
                    "ok": False,
                    "code": error.code,
                    "detail": str(error),
                    "retryAfterSeconds": error.retry_after_seconds,
                    "quotaExhausted": error.quota_exhausted,
                    "status": await asyncio.to_thread(store.etsy_auth.get_status),
                },
                status_code=429,
                headers={
                    "Cache-Control": "no-store",
                    "Retry-After": str(max(1, int(round(error.retry_after_seconds)))),
                },
            )
        except EtsyAuthError as error:
            raise HTTPException(status_code=error.status_code, detail=str(error)) from error

    @app.put("/api/v1/etsy/auth/credentials")
    async def update_etsy_auth_credentials(request: Request, payload: dict[str, Any]) -> JSONResponse:
        require_operator_actor(request)
        try:
            refresh_enabled = payload.get("refreshEnabled")
            if refresh_enabled is not None and not isinstance(refresh_enabled, bool):
                raise ValueError("refreshEnabled must be a boolean.")
            status = await asyncio.to_thread(
                store.etsy_auth.update_credentials,
                keystring=str(payload["keystring"]) if isinstance(payload.get("keystring"), str) else None,
                shared_secret=str(payload["sharedSecret"]) if isinstance(payload.get("sharedSecret"), str) else None,
                access_token=str(payload["accessToken"]) if isinstance(payload.get("accessToken"), str) else None,
                refresh_token=str(payload["refreshToken"]) if isinstance(payload.get("refreshToken"), str) else None,
                token_expires_at=payload.get("tokenExpiresAt"),
                refresh_enabled=refresh_enabled,
                environment_owner=str(payload["environmentOwner"]) if isinstance(payload.get("environmentOwner"), str) else None,
            )
            return JSONResponse(status, headers={"Cache-Control": "no-store"})
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        except EtsyAuthError as error:
            raise HTTPException(status_code=error.status_code, detail=str(error)) from error

    @app.get("/api/v1/store-vendors/{store_id}")
    async def get_store_vendor(store_id: str, request: Request) -> dict[str, Any]:
        require_operator_actor(request)
        try:
            return await asyncio.to_thread(store.get_store_vendor, store_id)
        except ValueError as error:
            raise HTTPException(422, detail=str(error)) from error

    @app.put("/api/v1/store-vendors/{store_id}")
    async def save_store_vendor(store_id: str, payload: dict[str, Any], request: Request) -> dict[str, Any]:
        require_operator_actor(request)
        try:
            return await asyncio.to_thread(store.save_store_vendor, store_id, payload.get("vendor"))
        except ValueError as error:
            raise HTTPException(422, detail=str(error)) from error

    @app.get("/api/v1/store-vendors/{store_id}/crawl-settings")
    async def get_store_crawl_settings(store_id: str, request: Request) -> dict[str, Any]:
        require_operator_actor(request)
        try:
            return await asyncio.to_thread(store.get_store_crawl_settings, store_id)
        except ValueError as error:
            raise HTTPException(422, detail=str(error)) from error

    @app.put("/api/v1/store-vendors/{store_id}/crawl-settings")
    async def save_store_crawl_settings(store_id: str, payload: dict[str, Any], request: Request) -> dict[str, Any]:
        require_operator_actor(request)
        try:
            slug = payload.get("imageProfileSlug")
            if not isinstance(slug, str) or not slug:
                raise ValueError("Select an image profile.")
            profile = await asyncio.to_thread(image_service.profiles.load, slug)
            if profile["slug"] != slug:
                raise ValueError("Select a valid image profile.")
            return await asyncio.to_thread(store.save_store_crawl_settings, store_id, payload)
        except (ValueError, KeyError) as error:
            raise HTTPException(422, detail=str(error)) from error

    def prepare_job_settings(payload: dict[str, Any]) -> dict[str, Any]:
        enriched = dict(payload)
        requested_source = str(payload.get("sourcePlatform") or payload.get("channel") or "amazon").strip().lower()
        config = store.get_store_crawl_settings(str(payload.get("storeId") or ""))
        expected_revision = payload.get("storeCrawlSettingsUpdatedAt")
        if expected_revision is not None and (expected_revision != config["updatedAt"] or not config["defaults"]):
            raise ValueError("STORE_CRAWL_SETTINGS_CHANGED: Cấu hình store đã thay đổi. Tải lại cấu hình trước khi cào.")
        if config["defaults"]:
            enriched.update(config["defaults"])
            enriched["storeCrawlSettingsUpdatedAt"] = config["updatedAt"]
        if requested_source == "etsy":
            # Etsy reuses store vendor, image profile, and pricing config, never Amazon variant presets.
            enriched["sourcePlatform"] = "etsy"
            enriched["profileSlug"] = "default"
            enriched["applyJeminisePreset"] = False
        image_profile = image_service.profiles.load(str(enriched.get("imageProfileSlug") or "default"))
        enriched["imageProfileSlug"] = image_profile["slug"]
        enriched["imageProfileRevision"] = image_profile["revision"]
        return enriched

    @app.post("/api/v1/crawl-jobs", status_code=202)
    async def create_job(payload: dict[str, Any]) -> dict[str, Any]:
        try:
            enriched_payload = await asyncio.to_thread(prepare_job_settings, payload)
            async with cache_maintenance_lock:
                job = await asyncio.to_thread(store.create_job, enriched_payload, require_store_vendor=True)
            target_client_id = str((job.get("settings") or {}).get("targetClientId") or "").strip()
            if target_client_id:
                await manager.send_to_client(target_client_id, {"type": "work_available"})
            else:
                await manager.broadcast({"type": "work_available"})
            return job
        except KeyError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        except ActiveJobExistsError as error:
            raise HTTPException(
                status_code=409,
                detail=f"Job {error.job_id} đang chạy hoặc đang dừng. Hãy chờ Stop hoàn tất.",
            ) from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.post("/api/v1/pinterest-jobs", status_code=202)
    async def create_pinterest_job(payload: dict[str, Any]) -> dict[str, Any]:
        try:
            return await asyncio.to_thread(store.create_pinterest_job, payload)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.post("/api/v1/pinterest-assets/{job_id}/{filename}")
    @app.put("/api/v1/pinterest-assets/{job_id}/{filename}")
    async def upload_pinterest_asset(job_id: str, filename: str, request: Request) -> dict[str, Any]:
        if security is not None:
            security.authenticate(request.headers.get("authorization", ""))
            from .agent_assets import save_agent_asset
            try:
                body = await read_request_body_limited(request, maximum_bytes=10 * 1024 * 1024)
            except ResultPayloadTooLarge:
                raise HTTPException(413, detail="ASSET_TOO_LARGE") from None
            await asyncio.to_thread(save_agent_asset, security, request.headers.get("authorization", ""),
                pinterest_job_root, job_id, filename, request.headers.get("x-task-id", ""),
                request.headers.get("x-lease-id", ""), body)
            return {"ok": True, "url": f"/api/pinterest-pod/assets/{job_id}/{filename}"}
        safe_job_id = "".join(character for character in job_id if character.isalnum() or character in ("-", "_"))
        safe_filename = Path(filename).name
        if not safe_job_id or not safe_filename:
            raise HTTPException(status_code=400, detail="Invalid Pinterest asset identifier.")
        try:
            body = await read_request_body_limited(request, maximum_bytes=10 * 1024 * 1024)
        except ResultPayloadTooLarge as error:
            raise HTTPException(status_code=413, detail=str(error)) from error
        job_dir = (pinterest_job_root / safe_job_id).resolve()
        if not job_dir.is_relative_to(pinterest_job_root.resolve()):
            raise HTTPException(status_code=400, detail="Invalid Pinterest job id.")
        job_dir.mkdir(parents=True, exist_ok=True)
        target_path = (job_dir / safe_filename).resolve()
        if target_path.parent != job_dir:
            raise HTTPException(status_code=400, detail="Invalid Pinterest asset filename.")
        temporary_path = target_path.with_suffix(f"{target_path.suffix}.tmp")
        temporary_path.write_bytes(body)
        temporary_path.replace(target_path)
        return {
            "ok": True,
            "url": f"/api/pinterest-pod/assets/{safe_job_id}/{safe_filename}",
        }

    @app.get("/api/v1/crawl-jobs")
    def list_jobs(limit: int = 100) -> list[dict[str, Any]]:
        return [attach_pipeline_health(snapshot, file=os.environ.get("FFP_PIPELINE_HEALTH_FILE")) for snapshot in store.list_jobs(limit)]

    @app.get("/api/v1/crawl-jobs/history")
    def job_history(storeId: str | None = None, offset: int = Query(0, ge=0),
                    limit: int = Query(10, ge=1, le=50)) -> dict[str, Any]:
        return store.job_history(store_id=storeId, offset=offset, limit=limit)

    @app.get("/api/v1/crawl-jobs/monitor")
    def crawl_monitor(storeId: str, platform: str = "amazon", jobId: str | None = None,
                      known: str | None = None) -> dict[str, Any]:
        monitor = store.crawl_monitor(store_id=storeId, platform=platform, job_id=jobId, known_revision=known)
        monitor["jobs"] = [attach_pipeline_health(job, file=os.environ.get("FFP_PIPELINE_HEALTH_FILE")) for job in monitor["jobs"]]
        return monitor

    @app.get("/api/v1/crawl-jobs/{job_id}/inputs")
    def get_job_inputs(job_id: str) -> list[str]:
        inputs = store.job_inputs(job_id)
        if inputs is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        return inputs

    @app.get("/api/v1/crawl-jobs/{job_id}")
    def get_job(job_id: str) -> dict[str, Any]:
        snapshot = store.get_job(job_id)
        if snapshot is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        return attach_pipeline_health(snapshot, file=os.environ.get("FFP_PIPELINE_HEALTH_FILE"))

    @app.get("/api/v1/crawl-jobs/{job_id}/summary")
    def get_job_summary(job_id: str) -> dict[str, Any]:
        summary = store.job_summary(job_id)
        if summary is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        return attach_pipeline_health(summary, file=os.environ.get("FFP_PIPELINE_HEALTH_FILE"))

    @app.get("/api/v1/crawl-jobs/{job_id}/metadata")
    def get_job_metadata(job_id: str) -> dict[str, Any]:
        metadata = store.job_metadata(job_id)
        if metadata is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        return metadata

    @app.get("/api/v1/crawl-jobs/{job_id}/results")
    def get_results(job_id: str) -> dict[str, Any]:
        result = store.job_results(job_id)
        if result is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        return result

    @app.post("/api/v1/crawl-jobs/{job_id}/pause")
    def pause_job(job_id: str) -> dict[str, Any]:
        try:
            snapshot = store.pause_job(job_id)
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        if snapshot is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        return snapshot

    @app.post("/api/v1/crawl-jobs/{job_id}/resume")
    async def resume_job(job_id: str) -> dict[str, Any]:
        try:
            snapshot = await asyncio.to_thread(store.resume_job, job_id)
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        if snapshot is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        if snapshot["executionState"] == "active":
            await manager.broadcast({"type": "work_available"})
        return snapshot

    @app.post("/api/v1/review-jobs", status_code=202)
    def create_review_job(payload: dict[str, Any]) -> dict[str, Any]:
        try:
            return store.create_review_job(payload)
        except ActiveJobExistsError as error:
            raise HTTPException(status_code=409, detail=f"Job {error.job_id} is already active.") from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.get("/api/v1/review-jobs/{job_id}")
    def get_review_job(job_id: str) -> dict[str, Any]:
        review_job = store.review_job(job_id)
        if review_job is None:
            raise HTTPException(status_code=404, detail="Review job was not found.")
        return review_job

    @app.post("/api/v1/review-jobs/{job_id}/samples")
    def save_review_samples(job_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        samples = payload.get("samples")
        if not isinstance(samples, list):
            raise HTTPException(status_code=422, detail="samples must be an array.")
        try:
            saved = store.save_review_samples(job_id, samples)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        if saved is None:
            raise HTTPException(status_code=404, detail="Review job was not found.")
        return saved

    @app.post("/api/v1/review-jobs/{job_id}/export")
    def export_review_job(job_id: str, payload: dict[str, Any]) -> Response:
        review_job = store.review_job(job_id)
        if review_job is None:
            raise HTTPException(status_code=404, detail="Review job was not found.")
        review_data = review_job["reviewData"]
        reviews = list(review_data.get("reviews") or []) + list(review_job["samples"])
        selected_ids = payload.get("reviewIds")
        if isinstance(selected_ids, list):
            ids = {str(value) for value in selected_ids if isinstance(value, str)}
            reviews = [review for review in reviews if str(review.get("reviewId") or "") in ids]
        raw_products = payload.get("products")
        products = []
        if isinstance(raw_products, list):
            for product in raw_products[:100]:
                if not isinstance(product, dict):
                    continue
                product_id = re.sub(r"\D", "", str(product.get("id") or ""))
                if product_id and product_id not in {entry["id"] for entry in products}:
                    products.append({"id": product_id, "handle": str(product.get("handle") or "")[:255]})
        kind = str(payload.get("kind") or "")
        try:
            workbook, row_count = build_review_workbook(
                kind, str(review_job["asin"]), reviews, products,
                source_url=str(review_job["sourceUrl"]),
                extra_picture_urls=payload.get("extraPictureUrls") if isinstance(payload.get("extraPictureUrls"), list) else [],
                randomize_review_count=payload.get("randomizeReviewCount") is True,
                min_reviews_per_product=int(payload.get("minReviewsPerProduct") or 1),
            )
        except (ValueError, TypeError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        if row_count == 0:
            raise HTTPException(status_code=422, detail="No valid review rows were available.")
        buffer = io.BytesIO()
        workbook.save(buffer)
        workbook.close()
        suffix = {"real": "judgeme-import", "ai": "qa-ai-samples", "preview": "qa-review-preview"}[kind]
        return Response(
            content=buffer.getvalue(),
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={"Content-Disposition": f'attachment; filename="{review_job["asin"]}.{suffix}.xlsx"',
                     "X-Review-Row-Count": str(row_count)},
        )

    @app.get("/api/v1/crawl-jobs/{job_id}/products")
    def get_job_products(
        job_id: str, cursor: str | None = None, limit: int = Query(50, ge=1, le=100),
    ) -> dict[str, Any]:
        result = store.job_products(job_id, cursor=cursor, limit=limit)
        if result is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        return result

    @app.get("/api/v1/crawl-jobs/{job_id}/products/{item_id}")
    def get_job_product(job_id: str, item_id: str) -> dict[str, Any]:
        result = store.job_product(job_id, item_id)
        if result is None:
            raise HTTPException(status_code=404, detail="Product was not found in crawl job.")
        return result

    @app.get("/api/v1/crawl-jobs/{job_id}/products/{item_id}/variants")
    def get_job_product_variants(
        job_id: str, item_id: str, cursor: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=100),
    ) -> dict[str, Any]:
        result = store.job_product_variants(job_id, item_id, cursor=cursor, limit=limit)
        if result is None:
            raise HTTPException(status_code=404, detail="Product was not found in crawl job.")
        return result

    @app.get("/api/v1/crawl-jobs/{job_id}/export")
    def export_results(job_id: str) -> JSONResponse:
        result = store.job_results(job_id)
        if result is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        return JSONResponse(result, headers={"Content-Disposition": f'attachment; filename="amazon-crawl-{job_id}.json"'})

    @app.post("/api/v1/crawl-jobs/{job_id}/cancel")
    async def cancel_job(job_id: str, force: bool = False) -> dict[str, Any]:
        connected_client_ids = await manager.connected_client_ids()
        snapshot = await asyncio.to_thread(store.cancel_job, job_id, connected_client_ids, force=force)
        if snapshot is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        cache_generation = await asyncio.to_thread(store.current_cache_generation)
        cancellation = snapshot.get("cancellation") or {}
        debug_event(
            "stop_requested",
            jobId=job_id,
            cancellationId=cancellation.get("id"),
            cacheGeneration=cache_generation,
            connectedClientIds=sorted(connected_client_ids),
            pendingAgentCount=len(cancellation.get("pendingAgents") or []),
            pendingPipelineItemCount=int(cancellation.get("pendingPipelineItems") or 0),
            pendingCleanupCount=len(cancellation.get("pendingCleanupAgents") or []),
        )
        await manager.broadcast({
            "type": "cancel",
            "jobId": job_id,
            "cancellationId": (snapshot.get("cancellation") or {}).get("id"),
            "discard": True,
            "cacheGeneration": cache_generation,
        })
        await asyncio.to_thread(store.purge_stopped_jobs)
        return snapshot

    @app.post("/api/v1/crawl-tasks/{task_id}/cancel")
    async def cancel_task(task_id: str) -> dict[str, Any]:
        connected_client_ids = await manager.connected_client_ids()
        cancellation = await asyncio.to_thread(store.cancel_task, task_id, connected_client_ids)
        if cancellation is None:
            raise HTTPException(status_code=404, detail="Crawl task was not found.")
        if cancellation["status"] == "cancelling" and cancellation.get("clientId"):
            await manager.send_to_client(str(cancellation["clientId"]), {
                "type": "cancel_task",
                "taskId": cancellation["taskId"],
                "leaseId": cancellation["leaseId"],
            })
        return cancellation

    @app.post("/api/v1/crawl-jobs/{job_id}/replace", status_code=202)
    async def replace_job(job_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        source_job = await asyncio.to_thread(store.get_job, job_id)
        if source_job is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        if source_job.get("status") not in {"completed", "partial"}:
            raise HTTPException(status_code=409, detail="Chỉ có thể chạy lại job đã hoàn tất.")
        try:
            enriched_payload = await asyncio.to_thread(prepare_job_settings, payload)
            enriched_payload["replacementOfJobId"] = job_id
            enriched_payload["schedulerPriority"] = 100
            async with cache_maintenance_lock:
                replacement = await asyncio.to_thread(store.create_job, enriched_payload, require_store_vendor=True)
            target_client_id = str((replacement.get("settings") or {}).get("targetClientId") or "").strip()
            if target_client_id:
                await manager.send_to_client(target_client_id, {"type": "work_available"})
            else:
                await manager.broadcast({"type": "work_available"})
        except KeyError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        except ActiveJobExistsError as error:
            raise HTTPException(
                status_code=409,
                detail=f"Job {error.job_id} đang chạy hoặc đang dừng. Hãy chờ Stop hoàn tất.",
            ) from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return {"replacementJob": replacement}

    @app.delete("/api/v1/crawl-jobs/{job_id}")
    async def delete_job(job_id: str) -> Response:
        try:
            if not await asyncio.to_thread(store.assert_job_deletable, job_id):
                raise HTTPException(status_code=404, detail="Crawl job was not found.")
            snapshot = await asyncio.to_thread(store.cancel_job, job_id)
            if snapshot is not None:
                await manager.broadcast({
                    "type": "cancel",
                    "jobId": job_id,
                    "cancellationId": (snapshot.get("cancellation") or {}).get("id"),
                    "discard": True,
                })
            deleted = await asyncio.to_thread(store.delete_job, job_id)
        except ProductPipelineActiveError as error:
            raise HTTPException(
                status_code=409,
                detail="Job còn sản phẩm đang xử lý sau khi bàn giao SEO. Hãy ẩn job thay vì xóa dữ liệu pipeline.",
            ) from error
        if not deleted:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        return Response(status_code=204)

    @app.post("/api/v1/crawl-jobs/{job_id}/archive")
    async def archive_job(job_id: str) -> dict[str, str]:
        try:
            archived = await asyncio.to_thread(store.archive_job, job_id)
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        if not archived:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        return {"status": "archived"}

    @app.post("/api/v1/crawl-jobs/{job_id}/retry-failed")
    async def retry_failed(job_id: str) -> dict[str, Any]:
        raise HTTPException(status_code=410, detail="Bulk retry was replaced by the audited dead-letter queue actions.")

    def require_operator_actor(request: Request) -> str:
        if operator_auth_disabled:
            return "public"
        if operator_credentials is None:
            raise HTTPException(status_code=503, detail="Crawler operator authorization is unavailable.")
        if not operator_credentials.accepts_request(request.headers):
            raise HTTPException(status_code=401, detail="Operator authorization is required.")
        return operator_credentials.username

    install_discovery(app, discovery, manager.send_to_client, require_operator_actor)
    install_seo_cli(app, seo_cli, manager.send_to_client, require_operator_actor)

    def require_dlq_operator(request: Request) -> str:
        return require_operator_actor(request)

    @app.post("/api/v1/crawl-jobs/{job_id}/recover-rug-presets")
    async def recover_rug_presets(job_id: str, request: Request, payload: dict[str, Any]) -> dict[str, int]:
        actor = require_operator_actor(request)
        try:
            return await asyncio.to_thread(
                store.recover_rug_presets, job_id, str(payload.get("storeId") or ""), actor=actor,
                apply=payload.get("apply") is True, parent_asin=str(payload.get("parentAsin") or ""),
                preset=str(payload.get("preset") or ""), sample_id=str(payload.get("sampleId") or ""),
            )
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error

    @app.post("/api/v1/asin-families/recover")
    async def recover_cleared_family(request: Request, payload: dict[str, Any]) -> dict[str, int]:
        actor = require_operator_actor(request)
        try:
            return await asyncio.to_thread(
                store.recover_cleared_family,
                str(payload.get("storeId") or ""),
                str(payload.get("parentAsin") or ""),
                str(payload.get("action") or ""),
                actor=actor,
                reason=str(payload.get("reason") or ""),
                verify_shopify=verify_shopify_family,
                verify_seo_cleared=verify_operator_cleared_seo,
            )
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error

    @app.get("/api/v1/dead-letter")
    async def list_dead_letter_tasks(
        request: Request, job_id: str | None = None, error_code: str | None = None,
        limit: int = 100, offset: int = 0,
    ) -> dict[str, Any]:
        require_dlq_operator(request)
        return await asyncio.to_thread(store.list_dead_letter_tasks,
            job_id=job_id, error_code=error_code, limit=limit, offset=offset)

    @app.get("/api/v1/crawl-tasks/{task_id}/attempts")
    async def list_task_attempts(task_id: str, request: Request) -> list[dict[str, Any]]:
        require_dlq_operator(request)
        attempts = await asyncio.to_thread(store.list_task_attempts, task_id)
        if attempts is None:
            raise HTTPException(status_code=404, detail="Crawl task history was not found.")
        return attempts

    @app.post("/api/v1/dead-letter/actions")
    async def apply_dead_letter_action(request: Request, payload: dict[str, Any]) -> dict[str, Any]:
        actor = require_dlq_operator(request)
        action = str(payload.get("action") or "")
        request_id = str(payload.get("requestId") or "")
        reason = str(payload.get("reason") or "")
        task_ids = payload.get("taskIds")
        task_ids = [str(value) for value in task_ids if isinstance(value, str)] if isinstance(task_ids, list) else None
        expected_count = payload.get("expectedCount")
        if action not in {"requeue", "delete"} or not isinstance(expected_count, int) or isinstance(expected_count, bool):
            raise HTTPException(status_code=422, detail="A supported action and exact expectedCount are required.")
        try:
            if action == "requeue":
                outcome = await asyncio.to_thread(store.requeue_dead_letter_tasks,
                    task_ids, job_id=str(payload["jobId"]) if payload.get("jobId") else None,
                    error_code=str(payload["errorCode"]) if payload.get("errorCode") else None,
                    expected_count=expected_count, request_id=request_id, actor=actor, reason=reason)
            else:
                if not task_ids:
                    raise ValueError("Delete requires an explicit task ID scope.")
                outcome = await asyncio.to_thread(store.delete_dead_letter_tasks,
                    task_ids, expected_count=expected_count, request_id=request_id, actor=actor, reason=reason)
            return outcome
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error

    @app.post("/api/v1/crawl-jobs/{job_id}/retry-failed-syncs")
    def retry_failed_syncs(job_id: str, authOnly: bool = False) -> dict[str, Any]:
        snapshot = store.retry_failed_syncs(job_id, auth_only=authOnly)
        if snapshot is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")
        return snapshot

    async def global_admission_gate_status() -> dict[str, Any]:
        gate = await asyncio.to_thread(store.get_global_admission_gate)
        clients = await asyncio.to_thread(store.list_clients)
        connected = await manager.connected_client_ids()
        confirmations = [
            {
                "agentId": client["id"],
                "displayName": client["displayName"],
                "isConnected": client["id"] in connected,
                "state": client["globalAdmissionGateState"],
                "revision": client["globalAdmissionGateRevision"],
                "status": "confirmed" if (
                    client["globalAdmissionGateRevision"] == gate["revision"]
                    and client["globalAdmissionGateState"] == gate["state"]
                ) else "pending_confirmation",
            }
            for client in clients
        ]
        return {
            **gate,
            "confirmations": confirmations,
            "confirmedAgents": sum(item["status"] == "confirmed" for item in confirmations),
            "pendingAgents": sum(item["status"] != "confirmed" for item in confirmations),
        }

    @app.get("/api/v1/admission-gate")
    async def get_global_admission_gate(request: Request) -> dict[str, Any]:
        require_operator_actor(request)
        try:
            return await global_admission_gate_status()
        except RuntimeError:
            raise HTTPException(status_code=503, detail="Global crawler admission gate is unavailable.") from None

    @app.post("/api/v1/admission-gate")
    async def update_global_admission_gate(
        payload: GlobalAdmissionGateRequest, request: Request,
    ) -> dict[str, Any]:
        actor = require_operator_actor(request)
        try:
            gate = await asyncio.to_thread(store.set_global_admission_gate,
                payload.state,
                request_id=payload.requestId.lower(),
                actor=actor,
                reason=payload.reason,
            )
            await manager.broadcast({
                "type": "global_admission_gate",
                "revision": gate["revision"],
                "state": gate["state"],
            })
            return await global_admission_gate_status()
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        except RuntimeError:
            raise HTTPException(status_code=503, detail="Global crawler admission gate is unavailable.") from None

    @app.get("/api/v1/fleet-circuit-breaker")
    async def get_fleet_circuit_breaker(request: Request) -> dict[str, Any]:
        require_operator_actor(request)
        with store.sessions() as session:
            return fleet_circuit_breaker_snapshot(session)

    @app.post("/api/v1/fleet-circuit-breaker/reset")
    async def reset_fleet_circuit_breaker_route(payload: FleetCircuitBreakerResetRequest, request: Request) -> dict[str, Any]:
        actor = require_operator_actor(request)
        with store.sessions.begin() as session:
            audit = session.get(OperatorAudit, request.state.operator_audit_id)
            if audit is None or audit.actor != actor or audit.outcome != "authorized":
                raise HTTPException(status_code=503, detail="Operator audit record is unavailable.")
            audit.target_id = "fleet"
            audit.reason = f"FLEET_BREAKER_RESET: {payload.reason.strip()}"
            state = reset_fleet_circuit_breaker(session, actor=actor,
                reason=payload.reason.strip())
        return state

    @app.get("/api/v1/clients")
    async def list_clients() -> list[dict[str, Any]]:
        clients = await asyncio.to_thread(store.list_clients)
        connected_ids = await manager.connected_client_ids()
        runtime = await manager.runtime_snapshot()
        return [
            {
                **client,
                "isConnected": client["id"] in connected_ids,
                "latestAgentVersion": cached_release_version(),
                "leasedTasks": client["activeTasks"],
                "activeTasks": runtime.get(client["id"], {}).get("activeTasks", 0),
                "availableSlots": runtime.get(client["id"], {}).get("availableSlots", 0),
                "readyForTasks": bool(runtime.get(client["id"], {}).get("readyForTasks", False)),
                "currentTasks": [
                    {key: value for key, value in task.items() if key != "leaseId"}
                    for task in runtime.get(client["id"], {}).get("currentTasks", [])
                ],
                "capabilities": {
                    **(client.get("capabilities") or {}),
                    **runtime.get(client["id"], {}).get("capabilities", {}),
                },
            }
            for client in clients
        ]

    @app.post("/api/v1/clients/bulk-commands", status_code=202)
    async def submit_bulk_agent_command(payload: BulkAgentCommandRequest, request: Request) -> dict[str, Any]:
        actor = require_operator_actor(request)
        require_agent_command_support(payload.type)
        if payload.allAgents == bool(payload.agentGroup):
            raise HTTPException(status_code=422, detail="Choose exactly one explicit group or allAgents scope.")
        clients = await asyncio.to_thread(store.list_clients)
        if payload.jobId:
            with store.sessions() as session:
                job_client_ids = set(session.scalars(select(CrawlTask.assigned_client_id).where(
                    CrawlTask.job_id == payload.jobId,
                    CrawlTask.assigned_client_id.is_not(None),
                    CrawlTask.status.in_(["leased", "running", "cancelling"]),
                )).all())
            if not job_client_ids:
                raise HTTPException(status_code=404, detail="No active agents are assigned to the selected job.")
        else:
            job_client_ids = None
        crawler_capability = {"amazon": "amazon", "etsy": "etsy", "pinterest": "pinterest"}.get(payload.crawler or "")
        selected = [client for client in clients
            if (payload.allAgents or client.get("agentGroup") == payload.agentGroup)
            and (payload.agentVersion is None or client.get("agentVersion") == payload.agentVersion)
            and (crawler_capability is None or (client.get("capabilities") or {}).get(crawler_capability) is True)
            and (job_client_ids is None or client.get("id") in job_client_ids)]
        if len(selected) > 500:
            raise HTTPException(status_code=413, detail="Bulk command scope exceeds 500 agents; narrow the filters.")
        with store.sessions.begin() as session:
            audit = session.get(OperatorAudit, request.state.operator_audit_id)
            if audit is None or audit.actor != actor or audit.outcome != "authorized":
                raise HTTPException(status_code=503, detail="Operator audit record is unavailable.")
            audit.target_id = payload.agentGroup or "all-agents"
            audit.reason = f"BULK_{payload.type}: {payload.reason.strip()}"
        outcomes = []
        for client in selected:
            client_id = str(client["id"])
            try:
                command = await asyncio.to_thread(command_ledger.submit, client_id,
                    uuid.uuid5(payload.requestId, client_id).hex, payload.type,
                    payload.expiresInSeconds,
                    {"reason": payload.reason.strip(), "scope": "agent", "waitForOutboxAck": True}
                        if payload.type == "DRAIN" else None)
                await dispatch_next_agent_command(client_id)
                outcomes.append({"agentId": client_id, "status": "queued", "commandId": command["commandId"]})
            except Exception:
                outcomes.append({"agentId": client_id, "status": "failed"})
        return {"requested": len(selected), "queued": sum(item["status"] == "queued" for item in outcomes),
                "failed": sum(item["status"] == "failed" for item in outcomes), "agents": outcomes}

    @app.post("/api/v1/clients/{client_id}/commands", status_code=202)
    async def submit_agent_command(client_id: str, payload: AgentCommandRequest) -> dict[str, Any]:
        require_agent_command_support(payload.type)
        command_payload_value: dict[str, Any] | None = None
        if payload.type == "RELOAD_CONFIG":
            try:
                runtime_config = AgentRuntimeConfig.from_payload(payload.config)
            except (TypeError, ValueError) as error:
                raise HTTPException(status_code=422, detail=f"Invalid agent configuration: {error}") from error
            command = await asyncio.to_thread(
                command_ledger.submit_config, client_id, payload.requestId.hex,
                payload.expiresInSeconds, runtime_config,
            )
            await dispatch_next_agent_command(client_id)
            return command
        if payload.type == "DRAIN":
            if not payload.reason or len(payload.reason.strip()) < 10:
                raise HTTPException(status_code=422, detail="Drain command requires an audited reason of at least 10 characters.")
            command_payload_value = {"reason": payload.reason.strip(), "scope": "agent", "waitForOutboxAck": True}
        if payload.type == "RUN_SELF_TEST":
            if not payload.reason or len(payload.reason.strip()) < 10:
                raise HTTPException(status_code=422, detail="Self-test requires an audited reason of at least 10 characters.")
            command_payload_value = {"reason": payload.reason.strip(), "scope": "read-only"}
        if payload.type == "UPDATE_AGENT":
            if not payload.reason or len(payload.reason.strip()) < 10:
                raise HTTPException(status_code=422, detail="Agent update requires an audited reason of at least 10 characters.")
            if not re.fullmatch(r"\d+\.\d+\.\d+", payload.targetVersion or ""):
                raise HTTPException(status_code=422, detail="Agent update requires an explicit stable target version.")
            current_version = command_ledger.current_agent_version(client_id)
            if (current_version is None or not re.fullmatch(r"\d+\.\d+\.\d+", current_version)
                    or tuple(map(int, payload.targetVersion.split("."))) <= tuple(map(int, current_version.split(".")))):
                raise HTTPException(status_code=409, detail="Agent update target must be newer than its reported version.")
            if not command_ledger.update_allowed(client_id):
                raise HTTPException(status_code=409, detail="Agent must be DRAINED with every outbox entry ACKed before update.")
            if not await manager.is_connected(client_id):
                raise HTTPException(status_code=409, detail="Agent must be online to begin its verified update.")
            runtime = await manager.runtime_snapshot()
            if (runtime.get(client_id) or {}).get("executingTaskIds"):
                raise HTTPException(status_code=409, detail="Agent still has active tasks; wait for DRAIN to complete.")
            command_payload_value = {"reason": payload.reason.strip(), "targetVersion": payload.targetVersion,
                "previousVersion": current_version}
        if payload.type == "ROLLBACK_AGENT":
            if not payload.reason or len(payload.reason.strip()) < 10:
                raise HTTPException(status_code=422, detail="Agent rollback requires an audited reason of at least 10 characters.")
            failed_update = command_ledger.rollback_target(client_id)
            if failed_update is None:
                raise HTTPException(status_code=409, detail="Rollback requires a failed update, DRAINED state and all commands acknowledged.")
            if not await manager.is_connected(client_id):
                raise HTTPException(status_code=409, detail="Agent must be online to begin rollback.")
            runtime = await manager.runtime_snapshot()
            if (runtime.get(client_id) or {}).get("executingTaskIds"):
                raise HTTPException(status_code=409, detail="Agent still has active tasks; rollback is refused.")
            failed_payload = failed_update.get("payload") or {}
            command_payload_value = {"reason": payload.reason.strip(),
                "updateCommandId": failed_update.get("commandId"),
                "failedVersion": failed_payload.get("targetVersion"),
                "previousVersion": failed_payload.get("previousVersion")}
        if payload.type in {"PURGE_PENDING_TASKS", "PURGE_ALL_LOCAL_TASKS"}:
            is_purge_all = payload.type == "PURGE_ALL_LOCAL_TASKS"
            if is_purge_all and payload.includeRunning:
                raise HTTPException(status_code=422, detail="Running-task cancellation is not enabled for purge-all.")
            if (is_purge_all and payload.taskIds) or (not is_purge_all and (not payload.taskIds or len(set(payload.taskIds)) != len(payload.taskIds))):
                raise HTTPException(status_code=422, detail="Purge requires a valid, explicit task scope.")
            if is_purge_all and not payload.dryRun and (payload.expectedPendingCount is None or not payload.confirmation):
                raise HTTPException(status_code=422, detail="Purge-all requires a count and explicit confirmation.")
            purge_payload = {
                "taskIds": list(payload.taskIds),
                "scope": "all-local" if is_purge_all else "pending",
                "includeRunning": payload.includeRunning,
                "expectedPendingCount": payload.expectedPendingCount,
                "reason": payload.reason.strip() if payload.reason else "",
            }
            existing = await asyncio.to_thread(command_ledger.request_snapshot, client_id, payload.requestId.hex)
            if existing is not None:
                if is_purge_all:
                    existing_payload = existing.get("payload") or {}
                    if existing_payload.get("reason") != purge_payload["reason"]:
                        raise HTTPException(status_code=409, detail="Request ID was already used for a different purge reason.")
                    purge_payload = existing_payload
                command = await asyncio.to_thread(
                    command_ledger.submit, client_id, payload.requestId.hex,
                    payload.type, payload.expiresInSeconds, purge_payload,
                )
                await dispatch_next_agent_command(client_id)
                return command
            if not command_ledger.purge_allowed(client_id):
                raise HTTPException(status_code=409, detail="Pause the agent and wait for PAUSED acknowledgement before purging pending assignments.")
            runtime = await manager.runtime_snapshot()
            executing_task_ids = set((runtime.get(client_id) or {}).get("executingTaskIds") or [])
            preview = await asyncio.to_thread(
                store.preview_all_local_pending_tasks if is_purge_all else store.preview_pending_tasks,
                client_id, *( (executing_task_ids,) if is_purge_all else (payload.taskIds, executing_task_ids) ),
            )
            if preview.get("overflow"):
                raise HTTPException(status_code=409, detail="Purge-all scope exceeds the 500-task safety limit; use explicit task IDs.")
            if payload.dryRun:
                return JSONResponse(status_code=200, content={"dryRun": True, **preview})
            confirmation = f"{payload.type}:{payload.expectedPendingCount}"
            if (payload.expectedPendingCount != preview["pendingCount"]
                    or (preview["ineligibleCount"] != 0 and not is_purge_all)
                    or payload.confirmation != confirmation
                    or not payload.reason or len(payload.reason.strip()) < 10):
                raise HTTPException(status_code=409, detail={
                    "message": "Purge confirmation does not match the current pending scope.",
                    "scope": "all-local" if is_purge_all else "pending", "beforeCount": preview["pendingCount"],
                    "ineligibleCount": preview["ineligibleCount"],
                })
            if is_purge_all:
                purge_payload["taskIds"] = list(preview["eligibleTaskIds"])
            runtime = await manager.runtime_snapshot()
            executing_task_ids = set((runtime.get(client_id) or {}).get("executingTaskIds") or [])
            fenced = await asyncio.to_thread(store.cancel_pending_tasks, client_id,
                preview["eligibleTaskIds"] if is_purge_all else payload.taskIds, executing_task_ids)
            if fenced is None:
                raise HTTPException(status_code=409, detail="Pending assignments changed during confirmation; run dry-run again.")
            for assignment in fenced:
                if assignment.get("status") == "cancelled":
                    await manager.send_to_client(client_id, {
                        "type": "cancel_task", "taskId": assignment["taskId"],
                        "leaseId": assignment["leaseId"],
                    })
            command_payload_value = purge_payload
        elif payload.type in {"RESTART_WORKERS", "RESTART_AGENT"}:
            if not payload.reason or len(payload.reason.strip()) < 10:
                raise HTTPException(status_code=422, detail="Restart command requires an audited reason of at least 10 characters.")
            if payload.confirmation != f"{payload.type}:{client_id}":
                raise HTTPException(status_code=409, detail="Restart confirmation does not match this agent and command.")
            command_payload_value = {
                "reason": payload.reason.strip(),
                "scope": "worker-processes" if payload.type == "RESTART_WORKERS" else "agent-process",
                "includeRunning": False,
            }
            existing = await asyncio.to_thread(command_ledger.request_snapshot, client_id, payload.requestId.hex)
            if existing is not None:
                if existing.get("type") != payload.type or existing.get("payload") != command_payload_value:
                    raise HTTPException(status_code=409, detail="Request ID was already used for a different restart command.")
                command = await asyncio.to_thread(command_ledger.submit, client_id, payload.requestId.hex,
                    payload.type, payload.expiresInSeconds, command_payload_value)
                await dispatch_next_agent_command(client_id)
                return command
            if not command_ledger.restart_allowed(client_id):
                raise HTTPException(status_code=409, detail="Agent must advertise durable restart support and be PAUSED before restart.")
            if not await manager.is_connected(client_id):
                raise HTTPException(status_code=409, detail="Agent must be online to confirm restart readiness.")
            runtime = await manager.runtime_snapshot()
            if (runtime.get(client_id) or {}).get("executingTaskIds"):
                raise HTTPException(status_code=409, detail="Agent still has running tasks; wait for them to finish before restart.")
        command = await asyncio.to_thread(
            command_ledger.submit, client_id, payload.requestId.hex,
            payload.type, payload.expiresInSeconds, command_payload_value,
        )
        await dispatch_next_agent_command(client_id)
        return command

    @app.get("/api/v1/clients/{client_id}/commands")
    async def list_agent_commands(client_id: str, limit: int = Query(default=50, ge=1, le=200)) -> dict[str, Any]:
        if not operator_boundary_enabled and security is None:
            raise HTTPException(status_code=503, detail="Authenticated agent commands are unavailable.")
        history = await asyncio.to_thread(command_ledger.history, client_id, limit=limit)
        return {"commands": history}

    async def dispatch_next_agent_command(client_id: str, after_sequence: int = 0) -> None:
        if not operator_boundary_enabled and security is None:
            return
        rows = await asyncio.to_thread(command_ledger.commands_after, client_id, after_sequence)
        commands = rows[0]
        # Replay includes terminal rows too: a restarted agent can reconstruct the
        # final desired state and advance its local sequence without receiving leases.
        ordered = []
        for command in commands:
            if command["status"] in {"PENDING", "DELIVERED", "ACKED", "RUNNING"}:
                command = await asyncio.to_thread(command_ledger.mark_delivered, client_id, command["commandId"])
                if command is None:
                    break
            ordered.append(command)
        await manager.send_to_client(client_id, {"type": "command_batch", "commands": ordered,
            "latestCommandSequence": rows[1], "desiredExecutionState": rows[2],
            "appliedExecutionState": rows[3], "serverLastProcessedCommandSequence": rows[4]})

    @app.get("/api/v1/agent-release")
    async def agent_release() -> dict:
        from .release_catalog import load_release_catalog
        try:
            release = await asyncio.to_thread(load_release_catalog)
        except ValueError as error:
            raise HTTPException(status_code=503, detail=str(error)) from None
        return {**release, "serverVersion": AGENT_VERSION, "protocolVersion": PROTOCOL_VERSION}

    @app.delete("/api/v1/clients/cache")
    async def clear_client_caches() -> dict[str, Any]:
        async with cache_maintenance_lock:
            active_job_id = await asyncio.to_thread(store.active_job_id)
            if active_job_id:
                raise HTTPException(status_code=409, detail=f"Job {active_job_id} is active. Stop it before clearing cache.")
            generation = await asyncio.to_thread(store.advance_cache_generation)
            await asyncio.to_thread(store.clear_negative_cache)
            result = await manager.request_client_cache_operation(
                "clear_cache", payload={"cacheGeneration": generation},
            )
            protected_tokens = await asyncio.to_thread(store.review_image_tokens)
            image_cache = await asyncio.to_thread(image_service.clear_cache, protected_tokens)
            result["removedFiles"] += image_cache["removedFiles"]
            result["removedBytes"] += image_cache["removedBytes"]
            result["imageProcessing"] = image_cache
            return result

    @app.delete("/api/v1/clients/cache/products/{asin}")
    async def invalidate_product_cache(
        asin: str, amazon_zip: str = Query("10001", alias="amazonZip"),
    ) -> dict[str, Any]:
        asin = asin.strip().upper()
        if not re.fullmatch(r"[A-Z0-9]{10}", asin) or not re.fullmatch(r"\d{5}(?:-\d{4})?", amazon_zip):
            raise HTTPException(status_code=422, detail="Invalid ASIN or Amazon ZIP.")
        async with cache_maintenance_lock:
            active_job_id = await asyncio.to_thread(store.active_job_id)
            if active_job_id:
                raise HTTPException(status_code=409, detail=f"Job {active_job_id} is active. Stop it before invalidating cache.")
            generation = await asyncio.to_thread(store.invalidate_product_cache, asin, amazon_zip)
            result = await manager.request_client_cache_operation("invalidate_product_cache", payload={
                "asin": asin, "amazonZip": amazon_zip, "generation": generation,
            })
            return {"asin": asin, "amazonZip": amazon_zip, **result}

    @app.delete("/api/v1/clients/temporary-data")
    async def clear_temporary_data() -> dict[str, Any]:
        async with cache_maintenance_lock:
            active_job_id = await asyncio.to_thread(store.active_job_id)
            if active_job_id:
                raise HTTPException(status_code=409, detail=f"Job {active_job_id} is active. Stop it before clearing temporary data.")
            valid_job_ids = await asyncio.to_thread(store.retained_job_ids)
            generation = await asyncio.to_thread(store.advance_temporary_cleanup_generation)
            return await manager.request_client_cache_operation("clear_temporary_data", payload={
                "validJobIds": sorted(valid_job_ids), "generation": generation,
            })

    @app.delete("/api/v1/clients/{client_id}")
    async def forget_client(client_id: str) -> dict[str, bool]:
        if client_id in await manager.connected_client_ids():
            raise HTTPException(status_code=409, detail="Agent is online. Exit or uninstall it before forgetting this machine.")
        outcome = await asyncio.to_thread(store.forget_client, client_id)
        if outcome == "not_found":
            raise HTTPException(status_code=404, detail="Crawler Agent was not found.")
        if outcome == "active_tasks":
            raise HTTPException(status_code=409, detail="Agent still owns active tasks and cannot be forgotten.")
        return {"ok": True}

    @app.get("/api/v1/crawl-jobs/{job_id}/events")
    async def job_events(job_id: str, request: Request, after: int = 0) -> StreamingResponse:
        if await asyncio.to_thread(store.get_job, job_id) is None:
            raise HTTPException(status_code=404, detail="Crawl job was not found.")

        async def stream():
            cursor = max(0, after)
            while not await request.is_disconnected():
                events = await asyncio.to_thread(store.events_after, job_id, cursor)
                if not events:
                    yield ": keep-alive\n\n"
                for event in events:
                    cursor = max(cursor, int(event["id"]))
                    yield f"id: {event['id']}\nevent: {event['type']}\ndata: {json.dumps(event, ensure_ascii=False)}\n\n"
                await asyncio.sleep(1)

        return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})

    @app.put("/api/v1/worker/tasks/{task_id}/result")
    async def upload_result(
        task_id: str,
        request: Request,
        x_client_id: str = Header(alias="X-Client-Id"),
        x_lease_id: str = Header(alias="X-Lease-Id"),
        x_result_checksum: str | None = Header(default=None, alias="X-Result-Checksum"),
    ) -> dict[str, Any]:
        if security is not None:
            principal = security.authenticate(request.headers.get("authorization", ""))
            if principal.agent_id != x_client_id:
                raise HTTPException(status_code=403, detail="AGENT_IDENTITY_MISMATCH")
        try:
            body = await read_request_body_limited(request, maximum_bytes=50 * 1024 * 1024)
        except ResultPayloadTooLarge as error:
            raise HTTPException(status_code=413, detail="Result payload exceeds 50 MB.") from error
        if request.headers.get("content-encoding", "").casefold() == "gzip":
            try:
                body = await asyncio.to_thread(decompress_gzip_limited, body, maximum_bytes=50 * 1024 * 1024)
            except ResultPayloadTooLarge as error:
                raise HTTPException(status_code=413, detail="Decompressed result payload exceeds 50 MB.") from error
            except (OSError, EOFError) as error:
                raise HTTPException(status_code=400, detail="Invalid gzip result payload.") from error
        if len(body) > 50 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="Decompressed result payload exceeds 50 MB.")
        try:
            payload = await asyncio.to_thread(json.loads, body)
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise HTTPException(status_code=400, detail="Result body must be valid JSON.") from error
        if not isinstance(payload, dict):
            raise HTTPException(status_code=400, detail="Result body must be a JSON object.")
        identity = {
            "taskId": task_id,
            "clientId": x_client_id,
            "leaseId": x_lease_id,
        }
        if any(str(payload.get(name) or "") != expected for name, expected in identity.items()):
            raise HTTPException(status_code=400, detail="Result envelope identity does not match route and headers.")
        checksum = await asyncio.to_thread(payload_checksum, payload)
        if x_result_checksum and x_result_checksum != checksum:
            raise HTTPException(status_code=400, detail="Result checksum does not match payload.")
        response = await asyncio.to_thread(store.accept_result, task_id, x_client_id, x_lease_id, checksum, payload)
        status = response["status"]
        if status == "conflict":
            raise HTTPException(status_code=409, detail={"code": "UPLOAD_CHECKSUM_CONFLICT", "reason": response.get("reason")})
        if status == "missing":
            raise HTTPException(status_code=404, detail="Crawler task was not found.")
        if status == "cancelled":
            raise HTTPException(status_code=409, detail="Crawler task was cancelled.")
        if status == "stale":
            raise HTTPException(status_code=409, detail="Crawler task lease is stale or was never issued.")
        if status == "invalid":
            raise HTTPException(status_code=400, detail="Result job identity does not match the leased task.")
        return response

    @app.put("/api/v1/worker/results/batch")
    async def upload_result_batch(
        request: Request,
        x_client_id: str = Header(alias="X-Client-Id"),
    ) -> dict[str, Any]:
        """Accept independently receipted final results; one bad item never rolls back siblings."""
        if security is not None:
            principal = security.authenticate(request.headers.get("authorization", ""))
            if principal.agent_id != x_client_id:
                raise HTTPException(status_code=403, detail="AGENT_IDENTITY_MISMATCH")
        try:
            body = await read_request_body_limited(request, maximum_bytes=50 * 1024 * 1024)
            if request.headers.get("content-encoding", "").casefold() == "gzip":
                body = await asyncio.to_thread(decompress_gzip_limited, body, maximum_bytes=50 * 1024 * 1024)
        except ResultPayloadTooLarge as error:
            raise HTTPException(status_code=413, detail="Decompressed result batch exceeds 50 MB.") from error
        except (OSError, EOFError) as error:
            raise HTTPException(status_code=400, detail="Invalid gzip result batch.") from error
        try:
            envelope = await asyncio.to_thread(json.loads, body)
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise HTTPException(status_code=400, detail="Result batch must be valid JSON.") from error
        items = envelope.get("items") if isinstance(envelope, dict) else None
        if not isinstance(items, list) or not items or len(items) > 25:
            raise HTTPException(status_code=400, detail="Result batch must contain 1 to 25 items.")

        receipts: list[dict[str, Any]] = []
        for item in items:
            if not isinstance(item, dict):
                receipts.append({"status": "invalid", "reason": "item_not_object"})
                continue
            task_id = str(item.get("taskId") or "")
            lease_id = str(item.get("leaseId") or "")
            payload = item.get("payload")
            if not task_id or not lease_id or not isinstance(payload, dict):
                receipts.append({"taskId": task_id, "leaseId": lease_id, "status": "invalid", "reason": "invalid_envelope"})
                continue
            if any(str(payload.get(name) or "") != expected for name, expected in (
                ("taskId", task_id), ("clientId", x_client_id), ("leaseId", lease_id),
            )):
                receipts.append({"taskId": task_id, "leaseId": lease_id, "status": "invalid", "reason": "identity_mismatch"})
                continue
            checksum = await asyncio.to_thread(payload_checksum, payload)
            if item.get("checksum") and item["checksum"] != checksum:
                receipts.append({"taskId": task_id, "leaseId": lease_id, "status": "invalid", "reason": "checksum_mismatch"})
                continue
            accepted = await asyncio.to_thread(store.accept_result, task_id, x_client_id, lease_id, checksum, payload)
            receipts.append({"taskId": task_id, "leaseId": lease_id, **accepted})
        return {"results": receipts}

    # ASGI decodes %2F before routing, including slashes in Amazon design names.
    @app.put("/api/v1/worker/tasks/{task_id}/products/{product_key:path}")
    async def upload_product(
        task_id: str,
        product_key: str,
        request: Request,
        x_client_id: str = Header(alias="X-Client-Id"),
        x_lease_id: str = Header(alias="X-Lease-Id"),
        x_result_checksum: str | None = Header(default=None, alias="X-Result-Checksum"),
    ) -> dict[str, Any]:
        if security is not None:
            principal = security.authenticate(request.headers.get("authorization", ""))
            if principal.agent_id != x_client_id:
                raise HTTPException(status_code=403, detail="AGENT_IDENTITY_MISMATCH")
        if not product_key:
            raise HTTPException(status_code=404, detail="Product key is required.")
        try:
            body = await read_request_body_limited(request, maximum_bytes=50 * 1024 * 1024)
            if request.headers.get("content-encoding", "").casefold() == "gzip":
                body = await asyncio.to_thread(decompress_gzip_limited, body, maximum_bytes=50 * 1024 * 1024)
            payload = await asyncio.to_thread(json.loads, body)
        except ResultPayloadTooLarge as error:
            raise HTTPException(status_code=413, detail="Product payload exceeds 50 MB.") from error
        except (OSError, EOFError, UnicodeDecodeError, json.JSONDecodeError) as error:
            raise HTTPException(status_code=400, detail="Product body must be valid JSON.") from error
        if not isinstance(payload, dict):
            raise HTTPException(status_code=400, detail="Product body must be a JSON object.")
        identity = {"taskId": task_id, "clientId": x_client_id, "leaseId": x_lease_id}
        if any(str(payload.get(name) or "") != expected for name, expected in identity.items()):
            raise HTTPException(status_code=400, detail="Product envelope identity does not match route and headers.")
        checksum = await asyncio.to_thread(payload_checksum, payload)
        if x_result_checksum and x_result_checksum != checksum:
            raise HTTPException(status_code=400, detail="Product checksum does not match payload.")
        response = await asyncio.to_thread(
            store.accept_product,
            task_id,
            x_client_id,
            x_lease_id,
            product_key,
            checksum,
            payload,
        )
        if response["status"] == "missing":
            raise HTTPException(status_code=404, detail="Crawler task was not found.")
        if response["status"] == "conflict":
            raise HTTPException(status_code=409, detail={"code": "UPLOAD_CHECKSUM_CONFLICT", "reason": response.get("reason")})
        if response["status"] in {"cancelled", "stale"}:
            raise HTTPException(status_code=409, detail="Crawler task is cancelled or the lease is stale.")
        if response["status"] == "invalid":
            raise HTTPException(status_code=400, detail="Product envelope is invalid.")
        return response

    @app.post("/api/v1/worker/tasks/{task_id}/etsy-baseline")
    async def fetch_worker_etsy_baseline(
        task_id: str,
        request: Request,
        payload: dict[str, Any] | None = None,
        x_client_id: str | None = Header(default=None, alias="X-Client-Id"),
        x_lease_id: str | None = Header(default=None, alias="X-Lease-Id"),
    ) -> JSONResponse:
        client_id = str(x_client_id or (payload or {}).get("clientId") or "").strip()
        lease_id = str(x_lease_id or (payload or {}).get("leaseId") or "").strip()
        if not client_id or not lease_id:
            raise HTTPException(status_code=400, detail="clientId and leaseId are required.")
        if security is not None:
            principal = security.authenticate(request.headers.get("authorization", ""))
            if principal.agent_id != client_id:
                raise HTTPException(status_code=403, detail="AGENT_IDENTITY_MISMATCH")
        lease_check = await asyncio.to_thread(
            store.verify_worker_task_lease,
            task_id,
            client_id=client_id,
            lease_id=lease_id,
        )
        lease_status = lease_check.get("status")
        if lease_status == "missing":
            raise HTTPException(status_code=404, detail="Crawler task was not found.")
        if lease_status == "cancelled":
            raise HTTPException(status_code=409, detail={"code": "TASK_CANCELLED", "message": "Crawler task was cancelled."})
        if lease_status == "stale":
            raise HTTPException(status_code=409, detail={"code": "LEASE_STALE", "message": "Crawler task lease is stale."})
        listing_id = str(lease_check.get("sourceProductId") or "").strip()
        if str(lease_check.get("sourcePlatform") or "") != "etsy" or not listing_id:
            raise HTTPException(status_code=400, detail="Task is not an Etsy listing crawl task.")
        try:
            baseline = await asyncio.to_thread(
                fetch_etsy_api_baseline,
                listing_id,
                store.etsy_auth,
                profile_catalog=uses_etsy_product_profiles(lease_check.get("settings") or {}),
                log=debug_event,
            )
            return JSONResponse(baseline, headers={"Cache-Control": "no-store"})
        except EtsyRateLimitError as error:
            retry_seconds = max(1, int(round(error.retry_after_seconds)))
            return JSONResponse(
                {
                    "detail": {
                        "code": error.code,
                        "message": str(error),
                        "retryable": True,
                        "retryAfterSeconds": error.retry_after_seconds,
                        "quotaExhausted": error.quota_exhausted,
                    }
                },
                status_code=429,
                headers={"Cache-Control": "no-store", "Retry-After": str(retry_seconds)},
            )
        except EtsyListingNotFoundError as error:
            raise HTTPException(
                status_code=404,
                detail={"code": error.code, "message": str(error), "retryable": False},
            ) from error
        except EtsyExcludedListingError as error:
            raise HTTPException(
                status_code=422,
                detail={"code": error.code, "message": str(error), "retryable": False},
            ) from error
        except EtsyAuthError as error:
            raise HTTPException(
                status_code=error.status_code,
                detail={
                    "code": error.code,
                    "message": str(error),
                    "retryable": error.status_code >= 500,
                },
            ) from error
        except EtsyCrawlError as error:
            raise HTTPException(
                status_code=error.http_status or 502,
                detail={
                    "code": error.code,
                    "message": str(error),
                    "retryable": error.retryable,
                },
            ) from error

    def require_pipeline_key(value: str | None) -> None:
        expected = os.environ.get("SHOPIFY_PIPELINE_TOKEN", "").strip()
        if expected and value != expected:
            raise HTTPException(status_code=401, detail="Invalid pipeline worker key.")

    @app.get("/api/v1/product-reviews")
    def list_product_reviews() -> dict[str, Any]:
        items = store.list_product_reviews()
        return {"items": items, "total": len(items)}

    @app.get("/api/v1/product-reviews/catalog")
    def product_review_catalog(store_id: str = Query(..., alias="storeId", min_length=1, max_length=100),
                               offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=50),
                               search: str = Query("", max_length=200), decision: str | None = None,
                               workspace: str | None = None, stage: str | None = None) -> dict[str, Any]:
        if decision not in {None, "pending", "approved", "rejected", "sync_failed"}:
            raise HTTPException(status_code=422, detail="Invalid review decision filter.")
        if workspace not in {None, "all", "work", "history", "synced"} or stage not in {None, "pending", "ready", "syncing", "failed", "history"}:
            raise HTTPException(status_code=422, detail="Invalid review workspace filter.")
        return store.product_review_catalog(store_id, offset=offset, limit=limit, search=search, decision=decision, workspace=workspace, stage=stage)

    @app.get("/api/v1/product-reviews/catalog/events")
    async def product_review_catalog_events(request: Request, store_id: str = Query(..., alias="storeId", min_length=1, max_length=100)) -> StreamingResponse:
        async def stream():
            previous = None
            while not await request.is_disconnected():
                page = await asyncio.to_thread(store.product_review_catalog, store_id, limit=1)
                revision = (page["total"], [(item["id"], item["updatedAt"]) for item in page["items"]])
                if previous is not None and revision != previous:
                    yield "event: review_list_changed\ndata: {}\n\n"
                else:
                    yield ": keep-alive\n\n"
                previous = revision
                await asyncio.sleep(3)
        return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})

    @app.delete("/api/v1/product-reviews")
    def delete_all_product_reviews() -> dict[str, int]:
        return store.delete_all_product_reviews()

    @app.delete("/api/v1/product-reviews/{item_id}")
    def delete_product_review(item_id: str) -> dict[str, bool]:
        result = store.delete_product_review(item_id)
        if result.get("reason") == "not_found":
            raise HTTPException(status_code=404, detail="Review item was not found.")
        if result.get("reason") == "sync_in_progress":
            raise HTTPException(status_code=409, detail="Review item cannot be deleted while syncing.")
        return {"deleted": True}

    @app.post("/api/v1/product-reviews/{item_id}/archive")
    def archive_product_review(item_id: str, payload: dict[str, Any]) -> dict[str, bool]:
        store_id = str(payload.get("storeId") or "").strip()
        if not store_id:
            raise HTTPException(status_code=422, detail="Archive requires an exact store.")
        result = store.archive_product_review(item_id, store_id)
        if result.get("reason") == "not_found":
            raise HTTPException(status_code=404, detail="Review item was not found in this store.")
        if result.get("reason") == "sync_in_progress":
            raise HTTPException(status_code=409, detail="Đang đồng bộ hoặc cần đối chiếu Shopify; chưa thể lưu trữ.")
        return {"archived": True}

    @app.get("/api/v1/product-reviews/events")
    async def stream_product_reviews(request: Request) -> StreamingResponse:
        async def stream():
            previous = ""
            while not await request.is_disconnected():
                items = await asyncio.to_thread(store.list_product_reviews)
                encoded = json.dumps(items, ensure_ascii=False, sort_keys=True)
                if encoded != previous:
                    previous = encoded
                    yield f"event: review_snapshot\ndata: {encoded}\n\n"
                else:
                    yield ": keep-alive\n\n"
                await asyncio.sleep(1)

        return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})

    @app.get("/api/v1/product-reviews/{item_id}")
    def get_product_review(item_id: str, store_id: str = Query(..., alias="storeId", min_length=1, max_length=100)) -> dict[str, Any]:
        item = store.get_product_review(item_id, store_id)
        if item is None:
            raise HTTPException(status_code=404, detail="Review item was not found in this store.")
        return item

    @app.patch("/api/v1/product-reviews/{item_id}")
    def update_product_review(item_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        patch = payload.get("patch")
        if not isinstance(patch, dict):
            raise HTTPException(status_code=422, detail="patch is required.")
        result = store.update_product_review(
            item_id,
            expected_version=int(payload.get("expectedVersion") or 0),
            patch=patch,
        )
        if result and result.get("invalidClassification"):
            raise HTTPException(status_code=422, detail="Chọn collection và loại sản phẩm hợp lệ.")
        if result is None:
            raise HTTPException(status_code=404, detail="Review item was not found.")
        if result.get("conflict"):
            raise HTTPException(status_code=409, detail="Review item changed; reload before editing.")
        if result.get("deleted"):
            raise HTTPException(status_code=409, detail="Review item was deleted.")
        if result.get("locked"):
            raise HTTPException(status_code=409, detail="Review item cannot be edited while syncing.")
        return result

    @app.post("/api/v1/product-reviews/{item_id}/decision")
    def decide_product_review(item_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        try:
            result = store.decide_product_review(
                item_id,
                expected_version=int(payload.get("expectedVersion") or 0),
                decision=str(payload.get("decision") or ""),
                reason=str(payload.get("reason") or "").strip() or None,
            )
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        if result is None:
            raise HTTPException(status_code=404, detail="Review item was not found.")
        if result.get("conflict"):
            raise HTTPException(status_code=409, detail="Review item changed; reload before deciding.")
        if result.get("syncBlocked"):
            raise HTTPException(status_code=409, detail=result["reason"])
        if result.get("deleted"):
            raise HTTPException(status_code=409, detail="Review item was deleted.")
        if result.get("locked"):
            raise HTTPException(status_code=409, detail="Review item cannot be changed while syncing.")
        return result

    @app.post("/api/v1/product-reviews/{item_id}/sync")
    def queue_product_review_sync(item_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        result = store.queue_product_review_sync(
            item_id,
            reconcile=bool((payload or {}).get("reconcile", False)),
        )
        if result is None:
            raise HTTPException(status_code=404, detail="Review item was not found.")
        if result.get("notApproved"):
            raise HTTPException(status_code=409, detail="Only approved products can be synced.")
        if result.get("syncBlocked"):
            raise HTTPException(status_code=409, detail=result["reason"])
        if result.get("classificationRequired"):
            raise HTTPException(status_code=409, detail="Cần chọn collection và loại sản phẩm tại Review trước khi sync.")
        if result.get("archived"):
            raise HTTPException(status_code=409, detail="Review đã lưu trữ; không thể đồng bộ bản này.")
        if result.get("deleted"):
            raise HTTPException(status_code=409, detail="Review item was deleted.")
        if result.get("reconciliationRequired"):
            raise HTTPException(status_code=409, detail="Shopify write needs reconciliation before retrying.")
        if result.get("alreadySynced"):
            raise HTTPException(status_code=409, detail="Product is already synced; use reconciliation to verify or recreate it.")
        return result

    @app.post("/api/v1/product-reviews/sync-approved")
    def queue_all_approved_reviews() -> dict[str, Any]:
        item_ids = store.queue_all_approved_reviews()
        return {"queued": len(item_ids), "itemIds": item_ids}

    @app.post("/api/v1/product-reviews/{item_id}/synced")
    def mark_product_review_synced(item_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        result = store.mark_product_review_synced(
            item_id,
            product_id=str(payload.get("productId") or "").strip() or None,
            product_handle=str(payload.get("productHandle") or "").strip() or None,
            admin_url=str(payload.get("adminUrl") or "").strip() or None,
        )
        if result is None:
            raise HTTPException(status_code=404, detail="Review item was not found.")
        if result.get("deleted"):
            raise HTTPException(status_code=409, detail="Review item was deleted.")
        return result

    @app.post("/api/v1/product-reviews/{item_id}/failed")
    def mark_product_review_failed(item_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        result = store.mark_product_review_sync_failed(
            item_id,
            error=str(payload.get("error") or "").strip() or None,
        )
        if result is None:
            raise HTTPException(status_code=404, detail="Review item was not found.")
        if result.get("deleted"):
            raise HTTPException(status_code=409, detail="Review item was deleted.")
        return result

    @app.get("/api/v1/image-profiles")
    def list_image_profiles() -> dict[str, Any]:
        return {"profiles": image_service.profiles.list()}

    @app.get("/api/v1/image-profiles/{profile_slug}")
    def get_image_profile(profile_slug: str) -> dict[str, Any]:
        try:
            return image_service.profiles.load(profile_slug)
        except KeyError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error

    @app.put("/api/v1/image-profiles/{profile_slug}")
    def save_image_profile(profile_slug: str, payload: dict[str, Any]) -> dict[str, Any]:
        return image_service.profiles.save(payload, profile_slug)

    @app.get("/api/v1/image-profiles/{profile_slug}/logo")
    def get_image_profile_logo(profile_slug: str) -> FileResponse:
        try:
            profile = image_service.profiles.load(profile_slug)
            logo_path = image_service.profiles.logo_path(profile_slug, profile["revision"])
        except KeyError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        if logo_path is None:
            raise HTTPException(status_code=404, detail="Image profile does not have a logo.")
        return FileResponse(logo_path)

    @app.post("/api/v1/image-profiles/{profile_slug}/logo")
    def save_image_profile_logo(profile_slug: str, payload: dict[str, Any]) -> dict[str, Any]:
        try:
            return image_service.profiles.save_logo(profile_slug, str(payload.get("dataUrl") or ""))
        except KeyError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.post("/api/v1/image-profiles/{profile_slug}/preview")
    async def preview_image_profile(profile_slug: str, payload: dict[str, Any]) -> dict[str, str]:
        data_url = str(payload.get("dataUrl") or "")
        if not data_url.startswith("data:image/") or ";base64," not in data_url:
            raise HTTPException(status_code=422, detail="Preview image must be an image data URL.")
        try:
            source = base64.b64decode(data_url.split(",", 1)[1], validate=True)
            if len(source) > 20 * 1024 * 1024:
                raise ValueError("Preview image exceeds 20 MB.")
            draft = payload.get("profile") if isinstance(payload.get("profile"), dict) else None
            try:
                saved = image_service.profiles.load(profile_slug)
                logo_path = image_service.profiles.logo_path(profile_slug, saved["revision"])
            except KeyError:
                if draft is None:
                    raise
                saved = normalize_profile(draft, profile_slug)
                logo_path = None
            profile = normalize_profile({**saved, **(draft or {})}, profile_slug)
            preview = await asyncio.to_thread(
                process_image_bytes,
                source,
                profile,
                logo_content=logo_path.read_bytes() if logo_path else None,
                seed="profile-preview",
            )
        except Exception as error:
            raise HTTPException(status_code=422, detail=f"Unable to render preview: {error}") from error
        return {"dataUrl": "data:image/jpeg;base64," + base64.b64encode(preview).decode("ascii")}

    @app.delete("/api/v1/image-profiles/{profile_slug}")
    def delete_image_profile(profile_slug: str) -> dict[str, str]:
        try:
            image_service.profiles.delete(profile_slug)
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        return {"status": "deleted"}

    @app.post("/api/v1/internal/image-processing/process")
    async def process_product_images(
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        product = payload.get("product")
        if not isinstance(product, dict):
            raise HTTPException(status_code=422, detail="product is required.")
        profile_slug = str(payload.get("profileSlug") or "default")
        profile_revision = str(payload.get("profileRevision") or "").strip() or None
        try:
            return await asyncio.to_thread(
                image_service.process_product,
                product,
                profile_slug,
                profile_revision,
                overlays=payload.get("overlays"),
            )
        except KeyError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except Exception as error:
            raise HTTPException(status_code=422, detail=f"Image processing failed: {error}") from error

    @app.get("/api/v1/internal/image-processing/files/{file_token}")
    def get_processed_image(
        file_token: str,
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> FileResponse:
        require_pipeline_key(x_pipeline_key)
        try:
            path = image_service.file_path(file_token)
        except KeyError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        return FileResponse(path, media_type="image/jpeg", filename=f"{file_token}.jpg")

    @app.get("/api/v1/product-reviews/images/{file_token}")
    def get_review_image(file_token: str) -> FileResponse:
        try:
            path = image_service.file_path(file_token)
        except KeyError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        return FileResponse(path, media_type="image/jpeg", filename=f"{file_token}.jpg")

    @app.post("/api/v1/internal/product-pipeline/{item_id}/image-processing")
    def mark_product_image_processing(
        item_id: str,
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        normalized = payload.get("normalizedProduct")
        summary = payload.get("imageProcessing")
        if not isinstance(normalized, dict) or not isinstance(summary, dict):
            raise HTTPException(status_code=422, detail="normalizedProduct and imageProcessing are required.")
        if not store.mark_product_image_processing(
            item_id,
            worker_id=str(payload.get("workerId") or ""),
            normalized_payload=normalized,
            image_summary=summary,
        ):
            raise HTTPException(status_code=409, detail="Pipeline item claim is stale.")
        return {"status": "image_processing"}

    @app.post("/api/v1/internal/product-pipeline/{item_id}/review-ready")
    def mark_product_review_ready(
        item_id: str,
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        normalized = payload.get("normalizedProduct")
        seo_summary = payload.get("seo")
        image_summary = payload.get("imageProcessing")
        review_summary = payload.get("review")
        if not all(isinstance(value, dict) for value in (normalized, seo_summary, image_summary, review_summary)):
            raise HTTPException(status_code=422, detail="normalizedProduct, seo, imageProcessing and review are required.")
        if not store.mark_product_review_ready(
            item_id,
            worker_id=str(payload.get("workerId") or ""),
            normalized_payload=normalized,
            seo_summary=seo_summary,
            image_summary=image_summary,
            review_summary=review_summary,
        ):
            raise HTTPException(status_code=409, detail="Pipeline item claim is stale.")
        return {"status": "waiting_review"}

    @app.post("/api/v1/internal/product-pipeline/{item_id}/attention-review")
    def park_product_attention_review(
        item_id: str,
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        raw_blockers = payload.get("blockers")
        blockers = [str(item).strip() for item in raw_blockers if str(item).strip()] if isinstance(raw_blockers, list) else []
        if not blockers:
            raise HTTPException(status_code=422, detail="At least one actionable blocker message is required.")
        normalized = payload.get("normalizedProduct") if isinstance(payload.get("normalizedProduct"), dict) else None
        seo_summary = payload.get("seo") if isinstance(payload.get("seo"), dict) else None
        image_summary = payload.get("imageProcessing") if isinstance(payload.get("imageProcessing"), dict) else None
        if not store.park_product_attention_review(
            item_id,
            worker_id=str(payload.get("workerId") or ""),
            blockers=blockers,
            normalized_payload=normalized,
            seo_summary=seo_summary,
            image_summary=image_summary,
        ):
            raise HTTPException(status_code=409, detail="Pipeline item claim is stale.")
        return {"status": "waiting_review"}

    @app.post("/api/v1/internal/product-pipeline/claim")
    def claim_product_pipeline(
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        worker_id = str(payload.get("workerId") or "").strip()
        store_id = str(payload.get("storeId") or "").strip()
        if not worker_id or not store_id:
            raise HTTPException(status_code=422, detail="workerId and storeId are required.")
        return {
            "items": store.claim_product_items(
                worker_id=worker_id,
                store_id=store_id,
                limit=int(payload.get("limit") or 1),
            )
        }

    @app.post("/api/v1/internal/product-pipeline/{item_id}/syncing")
    def mark_product_syncing(
        item_id: str,
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        normalized = payload.get("normalizedProduct")
        if not isinstance(normalized, dict):
            raise HTTPException(status_code=422, detail="normalizedProduct is required.")
        updated = store.mark_product_syncing(
            item_id,
            worker_id=str(payload.get("workerId") or ""),
            normalized_payload=normalized,
            proxy_profile=str(payload.get("proxyProfile") or ""),
            seo_summary=payload.get("seo") if isinstance(payload.get("seo"), dict) else None,
        )
        if not updated:
            raise HTTPException(status_code=409, detail="Pipeline item claim is stale.")
        return {"status": "syncing"}

    @app.post("/api/v1/internal/product-pipeline/{item_id}/skip-existing-shopify")
    def skip_existing_shopify_product(
        item_id: str, payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        matches = payload.get("matches")
        if not isinstance(matches, list) or not matches or len(matches) > 200 or any(
            not isinstance(match, dict) for match in matches
        ):
            raise HTTPException(status_code=422, detail="Exact Shopify ASIN matches are required.")
        if not store.skip_existing_shopify_product(item_id, worker_id=str(payload.get("workerId") or ""), matches=matches):
            raise HTTPException(status_code=409, detail="Pipeline claim is stale or ASIN matches are invalid.")
        return {"status": "skipped", "reason": "existing_shopify_product"}

    @app.post("/api/v1/internal/product-pipeline/{item_id}/skip-existing-seo")
    def skip_existing_seo_product(
        item_id: str, payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        skipped = store.skip_existing_seo_product(item_id, worker_id=str(payload.get("workerId") or ""))
        return {"status": "skipped" if skipped else "not_skipped"}

    @app.post("/api/v1/internal/product-pipeline/{item_id}/recover-external-seo")
    def recover_external_seo(
        item_id: str, payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        recovered = store.recover_external_seo(item_id, worker_id=str(payload.get("workerId") or ""))
        return {"status": "recovered" if recovered else "not_found"}

    @app.post("/api/v1/internal/product-pipeline/{item_id}/external-seo")
    def defer_external_seo(
        item_id: str,
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        external_job_id = str(payload.get("externalJobId") or "")
        if not external_job_id or len(external_job_id) > 100:
            raise HTTPException(status_code=422, detail="externalJobId is required.")
        provider = str(payload.get("provider") or "custom_gpt")
        if provider not in {"custom_gpt", "codex_mcp"}:
            raise HTTPException(status_code=422, detail="provider must be custom_gpt or codex_mcp.")
        if not store.defer_external_seo(
            item_id,
            worker_id=str(payload.get("workerId") or ""),
            external_job_id=external_job_id,
            provider=provider,
        ):
            raise HTTPException(status_code=409, detail="Pipeline item claim is stale.")
        return {"status": "pending", "engine": provider}

    @app.post("/api/v1/internal/product-pipeline/{item_id}/seo")
    def mark_product_seo(
        item_id: str,
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        normalized = payload.get("normalizedProduct")
        seo_summary = payload.get("seo")
        if not isinstance(normalized, dict) or not isinstance(seo_summary, dict):
            raise HTTPException(status_code=422, detail="normalizedProduct and seo are required.")
        updated = store.mark_product_seo(
            item_id,
            worker_id=str(payload.get("workerId") or ""),
            normalized_payload=normalized,
            seo_summary=seo_summary,
        )
        if not updated:
            raise HTTPException(status_code=409, detail="Pipeline item claim is stale.")
        return {"status": "seo"}

    @app.post("/api/v1/internal/product-pipeline/{item_id}/shopify-checkpoint")
    def checkpoint_shopify_product(
        item_id: str,
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        shopify_result = payload.get("shopify")
        store_id = str(payload.get("storeId") or "").strip()
        normalized_checksum = str(payload.get("normalizedChecksum") or "").strip()
        if not isinstance(shopify_result, dict) or not store_id or not normalized_checksum:
            raise HTTPException(
                status_code=422,
                detail="storeId, normalizedChecksum and shopify are required.",
            )
        stop_requested = store.checkpoint_shopify_product(
            item_id,
            worker_id=str(payload.get("workerId") or ""),
            store_id=store_id,
            normalized_checksum=normalized_checksum,
            shopify_result=shopify_result,
        )
        if stop_requested is None:
            raise HTTPException(status_code=409, detail="Pipeline item claim is stale.")
        return {"status": "checkpointed", "stopRequested": stop_requested}

    @app.post("/api/v1/internal/product-pipeline/{item_id}/shopify-write-started")
    def mark_shopify_write_started(
        item_id: str,
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, str]:
        require_pipeline_key(x_pipeline_key)
        if not store.mark_shopify_write_started(
            item_id,
            worker_id=str(payload.get("workerId") or ""),
        ):
            raise HTTPException(status_code=409, detail="Pipeline item was stopped before Shopify write.")
        return {"status": "shopify_writing"}

    @app.post("/api/v1/internal/product-pipeline/{item_id}/heartbeat")
    def heartbeat_product_pipeline(
        item_id: str,
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        state = store.product_cancellation_state(item_id, worker_id=str(payload.get("workerId") or ""))
        if state is None:
            raise HTTPException(status_code=409, detail="Pipeline item claim is stale.")
        return {"status": state}

    @app.post("/api/v1/internal/product-pipeline/{item_id}/cancelled")
    def acknowledge_product_pipeline_cancel(
        item_id: str,
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, str]:
        require_pipeline_key(x_pipeline_key)
        if not store.acknowledge_product_cancel(item_id, worker_id=str(payload.get("workerId") or "")):
            raise HTTPException(status_code=409, detail="Pipeline cancellation acknowledgement is stale.")
        store.purge_stopped_jobs()
        return {"status": "cancelled"}

    @app.post("/api/v1/internal/product-pipeline/{item_id}/complete")
    def complete_product_pipeline(
        item_id: str,
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        normalized = payload.get("normalizedProduct")
        shopify_result = payload.get("shopify")
        store_id = str(payload.get("storeId") or "").strip()
        if not isinstance(normalized, dict) or not isinstance(shopify_result, dict) or not store_id:
            raise HTTPException(status_code=422, detail="storeId, normalizedProduct and shopify are required.")
        updated = store.complete_product_item(
            item_id,
            worker_id=str(payload.get("workerId") or ""),
            store_id=store_id,
            normalized_checksum=str(payload.get("normalizedChecksum") or ""),
            normalized_payload=normalized,
            shopify_result=shopify_result,
        )
        if not updated:
            raise HTTPException(status_code=409, detail="Pipeline item claim is stale.")
        return {"status": "completed"}

    @app.post("/api/v1/internal/product-pipeline/{item_id}/fail")
    def fail_product_pipeline(
        item_id: str,
        payload: dict[str, Any],
        x_pipeline_key: str | None = Header(default=None, alias="X-Pipeline-Key"),
    ) -> dict[str, Any]:
        require_pipeline_key(x_pipeline_key)
        error = payload.get("error") if isinstance(payload.get("error"), dict) else {"message": "Pipeline failed."}
        store_id = str(payload.get("storeId") or "").strip()
        if not store_id:
            raise HTTPException(status_code=422, detail="storeId is required.")
        status = store.fail_product_item(
            item_id,
            worker_id=str(payload.get("workerId") or ""),
            store_id=store_id,
            error=error,
            retryable=bool(payload.get("retryable", False)),
            reconciliation_required=bool(payload.get("reconciliationRequired", False)),
            retry_after_seconds=int(payload["retryAfterSeconds"]) if payload.get("retryAfterSeconds") else None,
        )
        if status is None:
            raise HTTPException(status_code=409, detail="Pipeline item claim is stale.")
        return {"status": status}

    @app.websocket("/api/v1/worker/connect")
    async def worker_socket(websocket: WebSocket) -> None:
        await websocket.accept()
        client_id = ""
        try:
            principal = security.authenticate(websocket.headers.get("authorization", "")) if security else None
            hello = require_message(await asyncio.wait_for(websocket.receive_json(), timeout=15), "hello")
            def restrict_agent_message(message):
                if principal is None:
                    return
                capabilities = dict(message.get("capabilities") or {})
                for capability, crawler in (("amazon", "amazon"), ("amazonReviews", "amazon"), ("pinterest", "pinterest")):
                    capabilities[capability] = bool(capabilities.get(capability, False)) and crawler in principal.crawlers
                capabilities["etsy"] = bool(capabilities.get("etsy", False)) and (
                    "etsy" in principal.crawlers or "amazon" in principal.crawlers
                )
                message["capabilities"] = capabilities
                message["maxConcurrentInputs"] = min(16, principal.max_workers, max(1, int(message.get("maxConcurrentInputs") or 1)))
                message["availableSlots"] = min(16, principal.max_workers, max(0, int(message.get("availableSlots") or 0)))

            if principal is not None:
                if hello.get("authProtocol") != 1 or hello.get("clientId") != principal.agent_id:
                    raise HTTPException(403, detail="AGENT_IDENTITY_MISMATCH")
                restrict_agent_message(hello)
            if str(hello.get("protocolVersion")) not in SUPPORTED_PROTOCOL_VERSIONS:
                await websocket.close(code=4002, reason="Unsupported protocol version.")
                return
            capabilities = hello.get("capabilities") if isinstance(hello.get("capabilities"), dict) else {}
            if capabilities.get("mediaGalleryV2") is not True:
                await websocket.close(code=4003, reason="Agent must support complete Amazon media galleries.")
                return
            client_id = str(hello.get("clientId") or "").strip()
            if not client_id:
                await websocket.close(code=4000, reason="clientId is required.")
                return
            if not await manager.add(client_id, websocket):
                client_id = ""
                await websocket.close(code=4001, reason="This agent is already connected.")
                return
            client = await asyncio.to_thread(store.register_client, hello)
            cancel_intents = [] if security else [str(value) for value in list(hello.get("cancelIntents") or []) if str(value)]
            acknowledged_intents: list[str] = []
            stop_clients = await manager.connected_client_ids()
            stop_clients.add(client_id)
            for job_id in cancel_intents:
                cancelled = await asyncio.to_thread(store.cancel_job, job_id, stop_clients)
                if cancelled is not None:
                    acknowledged_intents.append(job_id)
            local_tasks = [value for value in list(hello.get("localTasks") or []) if isinstance(value, dict)]
            reconciliation = await asyncio.to_thread(store.reconcile_tasks, client_id, local_tasks)
            admission_gate = await asyncio.to_thread(store.get_global_admission_gate)
            maximum_slots = int(client.get("maxConcurrentInputs") or 0)
            required_cache_generation = await asyncio.to_thread(store.current_cache_generation)
            client_cache_generation = max(0, int(hello.get("cacheGeneration") or 0))
            client_product_invalidation_generation = max(0, int(hello.get("productInvalidationGeneration") or 0))
            product_invalidations = await asyncio.to_thread(
                store.product_invalidations_since, client_product_invalidation_generation,
            )
            required_temporary_cleanup_generation = await asyncio.to_thread(store.temporary_cleanup_generation)
            valid_job_ids = await asyncio.to_thread(store.retained_job_ids) if (
                max(0, int(hello.get("temporaryCleanupGeneration") or 0)) < required_temporary_cleanup_generation
            ) else set()
            is_cache_ready = client_cache_generation >= required_cache_generation
            reported_command_sequence = max(0, int(hello.get("lastProcessedCommandSequence") or 0))
            reported_available_slots = max(0, int(hello.get("availableSlots") or 0))
            reported_applied_state = str(hello.get("appliedExecutionState") or "RUNNING")
            command_state = await asyncio.to_thread(command_ledger.commands_after, client_id, reported_command_sequence)
            replay_commands = []
            for command in command_state[0]:
                if command["status"] in {"PENDING", "DELIVERED", "ACKED", "RUNNING"}:
                    command = await asyncio.to_thread(command_ledger.mark_delivered, client_id, command["commandId"])
                    if command is None:
                        continue
                replay_commands.append(command)
            applied_agent_config = await asyncio.to_thread(store.applied_agent_runtime_config, client_id)
            client_config_state = await asyncio.to_thread(store.agent_runtime_config_versions, client_id)
            available_slots = max(0, int(hello.get("availableSlots") or 0)) if is_cache_ready else 0
            await manager.update_runtime(
                client_id,
                active_tasks=max(0, maximum_slots - available_slots),
                available_slots=available_slots,
                executing_task_ids=hello.get("executingTaskIds"),
                capabilities=hello.get("capabilities"),
            )
            seo_challenge = str(uuid.uuid4())
            await websocket.send_json({
                "type": "hello_ack", "protocolVersion": PROTOCOL_VERSION, "seoChallenge": seo_challenge,
                "heartbeatIntervalSeconds": applied_agent_config["heartbeatIntervalSeconds"],
                "clientOfflineAfterSeconds": applied_agent_config["clientOfflineAfterSeconds"],
                "leaseSeconds": applied_agent_config["leaseSeconds"],
                "desiredConfigVersion": client_config_state.get("desiredConfigVersion", 0),
                "appliedConfigVersion": client_config_state.get("appliedConfigVersion", 0),
                **reconciliation,
                "acknowledgedCancelIntents": acknowledged_intents,
                "requiredCacheGeneration": required_cache_generation,
                "productInvalidations": product_invalidations,
                "requiredTemporaryCleanupGeneration": required_temporary_cleanup_generation,
                "validJobIds": sorted(valid_job_ids),
                "commands": replay_commands, "latestCommandSequence": command_state[1],
                "desiredExecutionState": command_state[2], "appliedExecutionState": command_state[3],
                "serverLastProcessedCommandSequence": command_state[4],
                "globalAdmissionGate": {
                    "revision": admission_gate["revision"],
                    "state": admission_gate["state"],
                },
            })
            for cancelled_job_id in acknowledged_intents:
                await manager.broadcast({
                    "type": "cancel",
                    "jobId": cancelled_job_id,
                    "discard": True,
                    "cacheGeneration": required_cache_generation,
                })

            etsy_expansion = None
            discovery_lease = None
            discovery_runner = None
            seo_assignments = {}

            async def assign(slots: int) -> None:
                nonlocal discovery_lease, discovery_runner, etsy_expansion
                if not is_cache_ready:
                    return
                if security:
                    security.authenticate(websocket.headers.get("authorization", ""))
                    if not await asyncio.to_thread(command_ledger.admission_open, client_id,
                            reported_command_sequence, reported_applied_state):
                        return
                can_discover = client_id in discovery.agents or client_id in discovery.fleet.machines
                machine_info = discovery.fleet.machines.get(client_id, {})
                dual = bool(machine_info.get("dual")) and maximum_slots >= 2
                parallel_discovery = bool(machine_info.get("parallelDiscovery")) and maximum_slots >= 2
                allow_multi_cli = dual or parallel_discovery
                seo_occupied = {entry["runner"] for entry in seo_assignments.values()}
                occupied_count = len(seo_assignments) + (1 if discovery_lease else 0)
                if occupied_count and not allow_multi_cli:
                    return
                slots = min(slots, maximum_slots - occupied_count)
                if slots > 0 and (client_id in seo_cli.online or can_discover):
                    gate = await asyncio.to_thread(store.get_global_admission_gate)
                    while slots > 0 and gate['state'] == 'OPEN':
                        if client_id in seo_cli.online and (dual or not seo_assignments):
                            seo_blocked = set(seo_occupied)
                            if discovery_lease and not parallel_discovery:
                                seo_blocked.add(discovery_runner)
                            seo_work, changed_batch = await asyncio.to_thread(seo_cli.claim_and_report, client_id, seo_blocked)
                            if seo_work:
                                seo_assignments[seo_work["id"]] = {"runner": seo_work["runner"], "ticket": seo_work["ticket"]}
                                seo_occupied.add(seo_work["runner"])
                                await websocket.send_json(seo_work)
                                if not allow_multi_cli:
                                    return
                                slots -= 1
                                continue
                            if changed_batch:
                                await notify_cli_activity(client_id, seo_cli.activity, changed_batch)
                                await manager.send_to_client(client_id, {"type": "work_available"})
                                return
                        discovery_blocked = set() if parallel_discovery else set(seo_occupied)
                        work, changed_run = (await asyncio.to_thread(discovery.claim_and_report, client_id, discovery_blocked)
                                             if can_discover and not discovery_lease else (None, None))
                        if work:
                            if work.get("sourcePlatform") == "etsy" and not work["products"]:
                                if work.get("expandAsin"):
                                    try:
                                        seeds = await asyncio.to_thread(listing_rows, store.etsy_auth, [work["expandAsin"]])
                                    except (RuntimeError, ValueError, KeyError, TypeError, OSError):
                                        await asyncio.to_thread(discovery.receive, client_id, {
                                            "id": work["id"], "lease": work["lease"], "error": "Chưa đọc được listing mẫu Etsy."})
                                        await notify_cli_activity(client_id, discovery.activity, work["id"])
                                        return
                                    if not seeds:
                                        lease = await asyncio.to_thread(discovery.receive, client_id, {
                                            **work, "expandedAsin": work["expandAsin"], "rows": []})
                                        if lease:
                                            await check_discovery(work["id"], client_id, lease)
                                        return
                                    work.update(etsySeed=seeds[0], seedTitle=seeds[0]["title"])
                                    etsy_expansion = work
                                elif work["keyword"]:
                                    await notify_cli_activity(client_id, discovery.activity, work["id"])
                                    schedule_etsy_search(client_id, work)
                                    return
                            discovery_lease, discovery_runner = work['lease'], work["runner"]
                            await websocket.send_json(work)
                            if not allow_multi_cli:
                                return
                            slots -= 1
                            continue
                        if changed_run:
                            await notify_cli_activity(client_id, discovery.activity, changed_run)
                            await manager.send_to_client(client_id, {"type": "work_available"})
                            return
                        break
                if slots <= 0:
                    return
                leases = await asyncio.to_thread(store.lease_tasks, client_id, slots, client_id in discovery.fleet.machines)
                await manager.reserve_tasks(client_id, len(leases))
                for lease in leases:
                    await websocket.send_json(lease)

            if is_cache_ready:
                await assign(int(hello.get("availableSlots") or 0))
            while True:
                if security:
                    security.authenticate(websocket.headers.get("authorization", ""))
                    try:
                        message = require_message(await asyncio.wait_for(websocket.receive_json(), timeout=2))
                    except asyncio.TimeoutError:
                        continue
                    security.authenticate(websocket.headers.get("authorization", ""))
                    restrict_agent_message(message)
                else:
                    message = require_message(await websocket.receive_json())
                message_type = message["type"]
                if message_type in ("sales_result", "sales_captcha"):
                    accepted = await asyncio.to_thread(sales_collection.receive_results, seo_cli, client_id, message)
                    if message_type == "sales_captcha":
                        continue
                    await websocket.send_json({"type": "sales_ack", "id": message.get("id"),
                        "ticket": message.get("ticket"), "index": message.get("index"), "accepted": accepted})
                    continue
                if message_type == "seo_cli_retry":
                    batch_id = message.get("id")
                    tracked = seo_assignments.get(batch_id) if isinstance(batch_id, str) else None
                    if tracked and tracked["ticket"] == message.get("ticket"):
                        await asyncio.to_thread(seo_cli.record_progress_retry, batch_id, tracked["ticket"], message.get("attempt"))
                    continue
                if message_type == "seo_cli_result":
                    batch_id = message.get("id")
                    tracked = seo_assignments.get(batch_id)
                    if tracked and tracked["ticket"] == message.get("ticket"):
                        await asyncio.to_thread(seo_cli.receive, client_id, message)
                        await notify_cli_activity(client_id, seo_cli.activity, batch_id)
                        del seo_assignments[batch_id]
                        await manager.send_to_client(client_id, {"type": "work_available"})
                    continue
                if message_type == "discovery_captcha":
                    if discovery_lease and message.get("lease") == discovery_lease:
                        await asyncio.to_thread(
                            discovery.set_captcha_waiting,
                            client_id,
                            str(message.get("id", "")),
                            message.get("lease"),
                            bool(message.get("waiting")),
                        )
                    continue
                if message_type == "discovery_result":
                    if discovery_lease and message.get("lease") == discovery_lease:
                        discovery_lease = discovery_runner = None
                        if etsy_expansion and not message.get("error"):
                            schedule_etsy_search(client_id, {**etsy_expansion, "etsyKeyword": message.get("etsyKeyword")})
                            etsy_expansion = None
                            continue
                        etsy_expansion = None
                        lease = await asyncio.to_thread(discovery.receive, client_id, message)
                        await notify_cli_activity(client_id, discovery.activity, message["id"])
                        if lease:
                            check = asyncio.create_task(check_discovery(message["id"], client_id, lease))
                            discovery_checks.add(check)
                            check.add_done_callback(discovery_checks.discard)
                        else:
                            await manager.send_to_client(client_id, {"type": "work_available"})
                    continue
                if message_type == "heartbeat":
                    available = max(0, int(message.get("availableSlots") or 0))
                    report = message.get("machineCli")
                    hb_status = str(message.get("status") or "")
                    obs = message.get("observability")
                    if not isinstance(obs, dict):
                        obs = (message.get("capabilities") or {}).get("observability")
                    worker_health = obs.get("workerHealth") if isinstance(obs, dict) and isinstance(obs.get("workerHealth"), dict) else {}
                    resource_pressure = worker_health.get("resourcePressure") is True
                    try:
                        failures_in_window = int(worker_health.get("failuresInWindow") or 0)
                        failure_limit = max(1, int(worker_health.get("failureLimit") or 5))
                    except (TypeError, ValueError):
                        failures_in_window, failure_limit = 0, 5
                    failures_exceeded = failures_in_window >= failure_limit
                    status_accepting = (
                        hb_status in ("busy", "online")
                        or (hb_status == "degraded" and available > 0 and not failures_exceeded)
                    )
                    accepting = (is_cache_ready and status_accepting and
                                 message.get("appliedExecutionState") == "RUNNING" and
                                 (not message.get("cliOccupied") or isinstance(report, dict) and report.get("maxSeoRunners") == 2))
                    if isinstance(report, dict) and not (message.get("capabilities") or {}).get("amazon"):
                        runners = report.get("runners")
                        if isinstance(runners, dict):
                            report = {**report, "runners": {k: {**v, "discovery": "CLI_DISCOVERY_DISABLED"}
                                for k, v in runners.items() if isinstance(v, dict)}}
                    discovery.fleet.report(client_id, str(hello.get("displayName") or client_id)[:200],
                        report, available, accepting,
                        health_state=hb_status, resource_pressure=resource_pressure, failures_exceeded=failures_exceeded)
                    if (message.get("capabilities") or {}).get("amazon") and message.get("discoveryModels") and message.get("discoveryRelevance") is True:
                        discovery.register_models(client_id, message["discoveryModels"], message.get("discoveryEfforts"))
                        discovery.agent_names[client_id] = str(hello.get("displayName") or client_id)[:200]
                    else:
                        discovery.agents.pop(client_id, None)
                        discovery.efforts.pop(client_id, None)
                    signing_key = verified_key(seo_challenge, message.get("seoCliProof"))
                    if message.get("seoCliVersion") == 1 and signing_key:
                        models, efforts = model_catalog(message.get("discoveryModels"), message.get("discoveryEfforts"))
                        seo_cli.online[client_id] = {"key": signing_key, "audit": message.get("draftAuditVersion") == 1, "name": str(hello.get("displayName") or client_id)[:200],
                                                     "chrome": sales_collection.profiles(message.get("xrayProfiles")) if (message.get("capabilities") or {}).get("amazon") else [],
                                                     "chromeReady": message.get("xrayReady") is True,
                                                     "etsyChrome": sales_collection.profiles(message.get("heyEtsyProfiles")),
                                                     "etsyReady": message.get("heyEtsyReady") is True,
                                                     "models": models, "efforts": efforts}
                    else:
                        seo_cli.online.pop(client_id, None)
                    reported_command_sequence = max(reported_command_sequence,
                        max(0, int(message.get("lastProcessedCommandSequence") or 0)))
                    reported_available_slots = max(0, int(message.get("availableSlots") or 0))
                    reported_applied_state = str(message.get("appliedExecutionState") or reported_applied_state)
                    running = list(message.get("running") or [])
                    raw_executing_task_ids = message.get("executingTaskIds")
                    executing_task_ids = ({str(task_id) for task_id in raw_executing_task_ids[:32]
                        if isinstance(task_id, str) and task_id}
                        if isinstance(raw_executing_task_ids, list) else set())
                    await manager.update_runtime(
                        client_id,
                        active_tasks=len(running),
                        available_slots=int(message.get("availableSlots") or 0),
                        current_tasks=running,
                        executing_task_ids=message.get("executingTaskIds"),
                        capabilities=message.get("capabilities"),
                    )
                    stop_commands = await asyncio.to_thread(
                        store.heartbeat,
                        client_id,
                        running,
                        str(message.get("status") or "online"),
                        message.get("observability"),
                        message.get("capabilities"),
                        executing_task_ids=executing_task_ids,
                    )
                    for command in stop_commands:
                        if command["type"] == "cancel":
                            command = {**command, "discard": True,
                                       "cacheGeneration": await asyncio.to_thread(store.current_cache_generation)}
                        await websocket.send_json(command)
                    if is_cache_ready:
                        await assign(int(message.get("availableSlots") or 0))
                elif message_type == "ready":
                    reported_command_sequence = max(reported_command_sequence,
                        max(0, int(message.get("lastProcessedCommandSequence") or 0)))
                    reported_available_slots = max(0, int(message.get("availableSlots") or 0))
                    reported_applied_state = str(message.get("appliedExecutionState") or reported_applied_state)
                    await manager.update_available_slots(client_id, reported_available_slots)
                    if is_cache_ready:
                        await assign(reported_available_slots)
                elif message_type == "global_gate_ack":
                    try:
                        acknowledged_revision = max(0, int(message.get("revision") or 0))
                    except (TypeError, ValueError):
                        continue
                    acknowledged_state = str(message.get("state") or "")
                    acknowledged = await asyncio.to_thread(
                        store.acknowledge_global_admission_gate,
                        client_id, acknowledged_revision, acknowledged_state,
                    )
                    await websocket.send_json({
                        "type": "global_gate_ack_received",
                        "revision": acknowledged_revision,
                        "accepted": acknowledged,
                    })
                    if acknowledged:
                        reported_available_slots = max(0, int(message.get("availableSlots") or 0))
                        await manager.update_available_slots(client_id, reported_available_slots)
                        if is_cache_ready:
                            await assign(reported_available_slots)
                elif message_type == "command_sync":
                    after_sequence = max(0, int(message.get("afterSequence") or 0))
                    await dispatch_next_agent_command(client_id, after_sequence)
                elif message_type == "command_update":
                    update = await asyncio.to_thread(command_ledger.update, client_id, message)
                    if update["status"] == "SUCCESS" and isinstance(message.get("runningTaskIds"), list):
                        await manager.update_running_task_ids(client_id, [
                            str(task_id) for task_id in message["runningTaskIds"]
                            if isinstance(task_id, str) and task_id
                        ])
                    if update["status"] in {"SUCCESS", "FAILED", "EXPIRED"}:
                        reported_command_sequence = max(reported_command_sequence,
                            max(0, int(message.get("sequence") or 0)))
                        if update["status"] == "SUCCESS":
                            reported_applied_state = str(message.get("appliedExecutionState") or reported_applied_state)
                        await dispatch_next_agent_command(client_id, reported_command_sequence)
                        if is_cache_ready:
                            await assign(reported_available_slots)
                elif message_type == "progress":
                    await asyncio.to_thread(store.update_progress, client_id, message)
                elif message_type == "telemetry":
                    event_ids = await asyncio.to_thread(store.accept_telemetry, client_id, message.get("events"))
                    await websocket.send_json({"type": "telemetry_ack", "eventIds": event_ids})
                elif message_type == "task_failed":
                    response = await asyncio.to_thread(store.fail_task, client_id, message)
                    await websocket.send_json({"type": "task_failed_ack", "taskId": message.get("taskId"), **response})
                    await assign(1)
                elif message_type == "release_task":
                    response = await asyncio.to_thread(store.release_task, client_id, message)
                    await websocket.send_json({
                        "type": "release_task_ack",
                        "taskId": message.get("taskId"),
                        "leaseId": message.get("leaseId"),
                        **response,
                    })
                    if response.get("status") == "released":
                        await manager.broadcast({"type": "work_available"})
                elif message_type == "cancel_ack":
                    response = await asyncio.to_thread(store.acknowledge_task_cancel, client_id, message)
                    await websocket.send_json({"type": "cancel_ack_received", "taskId": message.get("taskId"), **response})
                    await assign(1)
                elif message_type == "cancel_received":
                    response = await asyncio.to_thread(store.acknowledge_task_cancel_received, client_id, message)
                    await websocket.send_json({"type": "cancel_received_ack", "taskId": message.get("taskId"), **response})
                elif message_type in {"cache_cleared", "product_cache_invalidated", "temporary_data_cleared"}:
                    await manager.record_cache_response(client_id, message)
                elif message_type == "cache_generation_ack":
                    acknowledged_generation = max(0, int(message.get("cacheGeneration") or 0))
                    if acknowledged_generation >= required_cache_generation:
                        is_cache_ready = True
                        acknowledged_slots = max(0, int(message.get("availableSlots") or 0))
                        await manager.update_available_slots(client_id, acknowledged_slots)
                        await assign(acknowledged_slots)
                elif message_type == "stop_cleanup_ack":
                    debug_event(
                        "stop_cleanup_ack_received",
                        clientId=client_id,
                        jobId=str(message.get("jobId") or ""),
                        cacheGeneration=max(0, int(message.get("cacheGeneration") or 0)),
                        removedFiles=int(message.get("removedFiles") or 0),
                        removedBytes=int(message.get("removedBytes") or 0),
                        error=str(message.get("error") or "") or None,
                    )
                    acknowledged = await asyncio.to_thread(
                        store.acknowledge_stop_cleanup,
                        client_id,
                        job_id=str(message.get("jobId") or ""),
                        cache_generation=max(0, int(message.get("cacheGeneration") or 0)),
                        error=str(message.get("error") or "") or None,
                    )
                    if acknowledged:
                        purged = await asyncio.to_thread(store.purge_stopped_jobs)
                        debug_event(
                            "stop_completed",
                            clientId=client_id,
                            jobId=str(message.get("jobId") or ""),
                            purgedJobs=purged,
                        )
        except HTTPException:
            await websocket.close(code=4004, reason="AGENT_NEED_REAUTH")
        except (WebSocketDisconnect, asyncio.TimeoutError):
            pass
        except ValueError as error:
            await websocket.close(code=4000, reason=str(error)[:120])
        finally:
            if client_id:
                if await manager.remove(client_id, websocket):
                    discovery.fleet.machines.pop(client_id, None)
                    discovery.agents.pop(client_id, None)
                    discovery.agent_names.pop(client_id, None)
                    discovery.efforts.pop(client_id, None)
                    seo_cli.online.pop(client_id, None)
                    await asyncio.to_thread(seo_cli.disconnected, client_id)
                    await asyncio.to_thread(sales_collection.disconnect, seo_cli, client_id)
                    await asyncio.to_thread(discovery.disconnected, client_id)
                    await asyncio.to_thread(store.mark_client_disconnected, client_id)
                    await asyncio.to_thread(store.purge_stopped_jobs)

    return app


app = create_coordinator_app()

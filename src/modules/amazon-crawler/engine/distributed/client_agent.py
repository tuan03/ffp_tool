"""Long-running distributed crawler agent with offline result spooling."""

from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import gzip
import json
import os
import random
import re
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections import deque
from pathlib import Path
from typing import Any, Callable

import websockets

from ..crawler_core import AmazonCrawler, CrawlSettings
from ..etsy_crawler import build_ffp_etsy_crawled_product, merge_etsy_browser_verification
from ..etsy_presets import (
    CATALOG_PROFILES, can_use_etsy_listing_evidence, needs_listing_personalization, uses_etsy_product_profiles,
)
from ..playwright_pool import CaptchaTimeout, PlaywrightPool
from .machine_cli import RUNNERS, CliError, REASONS, inspect_cli, load_preferences, resolve_binary, preferences_path
from .discovery_worker import perform as perform_discovery
from .seo_cli_runner import perform as perform_seo_cli
from .seo_cli_identity import prove as prove_seo_identity
from .xray_agent import XrayWorker, etsy_profile, selected_profile
from ..proxy_profiles import resolve_proxy_assignments
from ..cache import RawFamilyCache
from ..process_crawler import ProcessCrawler
from ..review_engine import crawl_reviews_with_agent
from ..observability import redact, safe_fields, write_log
from ..runtime_resources import sample_resources
from . import AGENT_VERSION
from .client_tls import agent_tls_context, open_agent_url
from .client_config import AgentConfig
from .agent_runtime_config import AgentRuntimeConfig
from .client_dashboard_state import DashboardState
from .client_store import ClientStore
from .client_storage_pressure import storage_pressure
from .client_self_test import build_self_test_report
from .worker_health import WorkerHealth
from .client_restart import launch_replacement_agent
from .client_update import (discard_agent_update_backup, launch_agent_rollback,
                            launch_agent_update, prepare_agent_update_backup)
from .protocol import hello_message, payload_checksum, product_source_key, settings_fingerprint, utc_iso


StatusCallback = Callable[[dict[str, Any]], None]


def progress_targets(assignments: list[dict[str, Any]], progress_payload: dict[str, Any]) -> list[dict[str, Any]]:
    source = str(progress_payload.get("source") or "").strip()
    if not source:
        return assignments
    matched = [
        assignment
        for assignment in assignments
        if source in {
            str(assignment.get("source") or ""),
            str(assignment.get("asin") or ""),
            str(assignment.get("url") or ""),
        }
    ]
    return matched or assignments


def progress_for_assignment(progress_payload: dict[str, Any], assignment: dict[str, Any]) -> dict[str, Any]:
    task_progress = dict(progress_payload)
    items = progress_payload.get("items")
    if not isinstance(items, list):
        return task_progress
    identities = {
        str(assignment.get("source") or ""),
        str(assignment.get("asin") or ""),
        str(assignment.get("sourceProductId") or ""),
        str(assignment.get("listingId") or ""),
        str(assignment.get("url") or ""),
    }
    matched_items = [
        dict(item) for item in items
        if isinstance(item, dict) and (
            str(item.get("source") or "") in identities
            or str(item.get("asin") or "") in identities
        )
    ]
    task_progress["items"] = matched_items
    return task_progress


def refresh_requested_family_caches(
    cache: RawFamilyCache,
    assignments: list[dict[str, Any]],
    settings: dict[str, Any],
) -> dict[str, int]:
    raw_asins = settings.get("refreshFamilyAsins") or []
    if not isinstance(raw_asins, list):
        raise ValueError("refreshFamilyAsins must be an array.")
    refresh_asins = {str(asin).strip().upper() for asin in raw_asins}
    if any(re.fullmatch(r"[A-Z0-9]{10}", asin) is None for asin in refresh_asins):
        raise ValueError("refreshFamilyAsins contains an invalid ASIN.")
    amazon_zip = str(settings.get("amazonZip") or "90001").strip()
    removed_files = 0
    removed_bytes = 0
    refreshed: set[str] = set()
    for assignment in assignments:
        asin = str(assignment.get("asin") or "").strip().upper()
        if asin not in refresh_asins or asin in refreshed:
            continue
        refreshed.add(asin)
        result = cache.invalidate(f"{asin}:{amazon_zip}:us-v1")
        # Explicit operator rechecks must also refresh unavailable children,
        # while keeping cached successful siblings intact.
        children = assignment.get("refreshUnavailableAsins") or []
        if isinstance(children, list):
            for child in children:
                if isinstance(child, str) and re.fullmatch(r"[A-Z0-9]{10}", child):
                    child_key = f"{child}:{amazon_zip}:us-v1"
                    failure = cache.load_failure(child_key)
                    if failure and failure.get("reason") in {"product_unavailable", "not_found", "captcha_skipped"}:
                        cache.clear_failure(child_key)
        removed_files += int(result.get("removedFiles") or 0)
        removed_bytes += int(result.get("removedBytes") or 0)
    return {"removedFiles": removed_files, "removedBytes": removed_bytes}


class DistributedCrawlerAgent:
    def __init__(
        self,
        *,
        project_root: Path,
        config: AgentConfig,
        on_status: StatusCallback | None = None,
        crawler_factory: Callable[..., Any] = AmazonCrawler,
        etsy_browser_extractor: Callable[[str, CrawlSettings, threading.Event], dict[str, Any]] | None = None,
        restart_command_id: str | None = None,
        restart_launcher: Callable[[str, Path], bool] = launch_replacement_agent,
        update_launcher: Callable[[str, str, Path, Path | None, int, str, str, str], bool] = launch_agent_update,
        rollback_launcher: Callable[[str, Path, Path | None, str, str, int], bool] = launch_agent_rollback,
        on_restart_requested: Callable[[], None] | None = None,
    ) -> None:
        self.project_root = project_root
        self.cache = RawFamilyCache(project_root / ".runtime" / "cache")
        self.config = config
        self.on_status = on_status or (lambda _status: None)
        self.crawler_factory = crawler_factory
        self.etsy_browser_extractor = etsy_browser_extractor
        self.restart_command_id = restart_command_id
        self.restart_launcher = restart_launcher
        self.update_launcher = update_launcher
        self.rollback_launcher = rollback_launcher
        self.on_restart_requested = on_restart_requested or (lambda: None)
        self._restart_attempted: set[str] = set()
        self._boot_id = uuid.uuid4().hex
        self.store = ClientStore(config.data_directory / "agent.sqlite3")
        self._agent_config_version, stored_agent_config = self.store.agent_runtime_config()
        self._agent_runtime_config = AgentRuntimeConfig.from_payload(stored_agent_config or {
            "maxConcurrentInputs": config.max_concurrent_inputs,
            "limits": config.limits.apply({}),
        })
        if self._agent_config_version == 0:
            configured = self._agent_runtime_config.to_payload()
            configured.update(maxConcurrentInputs=config.max_concurrent_inputs, limits=config.limits.apply({}))
            self._agent_runtime_config = AgentRuntimeConfig.from_payload(configured)
        self.client_id = self.store.client_id()
        self._agent_key: str | None = None
        self._is_connected = False
        self._recovery_complete = False
        self._uploads_checked = asyncio.Event()
        self._approved_attempts: set[tuple[str, str]] = set()
        self._started_at = utc_iso()
        self._dashboard_unavailable = False
        try:
            self.dashboard: DashboardState | None = DashboardState(self.store)
        except (OSError, sqlite3.Error):
            self.dashboard = None
            self._dashboard_unavailable = True
        self.assignment_queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.outbound_queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.completion_queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.active: dict[str, dict[str, Any]] = {}
        self._discovery_task = None
        self._discovery_runner = None
        self._seo_tasks: dict[str, asyncio.Task] = {}
        self._xray = XrayWorker(config.server_url, self.outbound_queue,
            lambda: self._paused or not self._is_connected or not self._recovery_complete or self._zip_update_draining,
            on_status=self._publish_status)
        self._discovery_lease = None
        self._seo_cli_proof = {}
        self._cli_settings = {}
        self._cli_revision = None
        self._cli_report = {"version": 1, "runners": {}}
        self._discovery_models = {}
        self._discovery_efforts = {}
        self.cancel_events: dict[str, set[threading.Event]] = {}
        self.task_cancel_events: dict[str, threading.Event] = {}
        self._cancel_events_lock = threading.Lock()
        self._pause_release_lock = threading.Lock()
        self._pause_releases: dict[tuple[str, str], dict[str, Any]] = {}
        self.executing_task_ids: set[str] = set()
        self.stop_event = asyncio.Event()
        self._zip_update_draining = False
        self._update_exit_requested = False
        self.connection_status = "offline"
        self._locally_paused = self.store.is_paused()
        self._remote_execution_state = self.store.remote_execution_state()
        self._drain_command = self.store.drain_command()
        self._global_admission_gate = self.store.global_admission_gate()
        self._global_admission_stopped = self._global_admission_gate["state"] == "STOPPED"
        self._paused = self._locally_paused or self._remote_execution_state in {"PAUSED", "DRAINED"} or self._global_admission_stopped
        self._command_recovery_complete = False
        self._command_recovery_event = asyncio.Event()
        self._captcha_waiting = False
        self._pending_stop_cleanups: dict[str, int] = {}
        self._cache_cleanup_lock = asyncio.Lock()
        self._running_crawlers: dict[str, Any] = {}
        self._running_crawlers_lock = threading.Lock()
        self._debug_log_lock = threading.Lock()
        self._debug_log_path = config.data_directory / "agent-debug.jsonl"
        self._resources: dict[str, Any] = {}
        self.worker_health = WorkerHealth()
        self._telemetry_losses = 0
        self._task_activity: dict[str, dict[str, Any]] = {}
        self._task_activity_lock = threading.Lock()

    def _debug_event(self, event: str, **details: Any) -> None:
        payload = {"timestamp": utc_iso(), "event": event, "clientId": self.client_id, **details}
        write_log(self._debug_log_path, payload)

    def _record_telemetry(self, event: dict[str, Any]) -> None:
        try:
            self.store.spool_telemetry(event)
        except (OSError, sqlite3.Error):
            self._telemetry_losses += 1

    def _telemetry_snapshot(self) -> dict[str, Any]:
        try:
            status = self.store.telemetry_status()
        except (OSError, sqlite3.Error):
            status = {"backlog": 0, "dropped": 0}
        return {"cache": self.cache.metrics_snapshot(), "resources": self._resources,
                "workerHealth": self._worker_health_snapshot(),
                **status, "dropped": status["dropped"] + self._telemetry_losses}

    def _worker_health_snapshot(self) -> dict[str, Any]:
        return self.worker_health.snapshot(self._agent_runtime_config.maxConcurrentInputs)

    def _agent_limits(self):
        values = self._agent_runtime_config.limits
        return type(self.config.limits)(
            product_threads=values.productThreads,
            variant_threads=values.variantThreads,
            urllib_threads=values.urllibThreads,
            browser_profiles=values.browserProfiles,
            browser_tabs=values.browserTabs,
            # Browser visibility belongs to this Windows installation, not a server config revision.
            headless=self.config.limits.headless,
        )

    def _record_worker_failure(self, event: dict[str, Any]) -> None:
        reason = str(event.get("reason") or "worker_failure")
        self.worker_health.record_failure(reason)
        self._debug_event("crawler_worker_failure", reason=reason,
                          workerHealth=self._worker_health_snapshot())

    def _sample_resources(self) -> dict[str, Any]:
        resources = sample_resources()
        with self._running_crawlers_lock:
            pools = [dict(getattr(crawler, "browser_pool_state", getattr(crawler, "_browser_pool_state", {}))) for crawler in self._running_crawlers.values()]
        resources.update({key: sum(int(pool.get(key, 0)) for pool in pools) for key in ("browserContexts", "browserPages")})
        return resources

    def status_snapshot(self) -> dict[str, Any]:
        try:
            uploads = self.store.dashboard_upload_counts()
            pending_cancellations = len(self.store.cancel_intents())
        except (OSError, sqlite3.Error):
            uploads = {"results": 0, "products": 0, "quarantined": 0}
            pending_cancellations = 0
        try:
            dashboard = self.dashboard.snapshot() if self.dashboard is not None else {"tasks": [], "history": [], "events": []}
        except (OSError, sqlite3.Error):
            dashboard = {"tasks": [], "history": [], "events": []}
            self._dashboard_unavailable = True
        try:
            last_processed_command_sequence = self.store.last_processed_command_sequence()
        except (OSError, sqlite3.Error):
            last_processed_command_sequence = 0
        try:
            current_tasks = self._current_tasks_snapshot()
        except (OSError, sqlite3.Error):
            # The storage-pressure snapshot below fails closed; the dashboard
            # must remain readable even when the durable spool is unavailable.
            current_tasks = []
        return {
            "clientId": self.client_id,
            "displayName": self.config.display_name,
            "connection": self.connection_status,
            "activeTasks": len(self.active) + self._cli_task_count(),
            "availableSlots": self._available_slots(),
            "workerHealth": self._worker_health_snapshot(),
            "waitingCaptcha": self._captcha_waiting or self._xray.waiting_captcha,
            "xrayDownloadIssue": self._xray.download_issue,
            "pendingUploads": uploads["results"] + uploads["products"],
            "pendingProducts": uploads["products"],
            "pendingResults": uploads["results"],
            "quarantinedUploads": uploads["quarantined"],
            "storage": self._storage_pressure(),
            "isConnected": self._is_connected,
            "agentVersion": AGENT_VERSION,
            "serverUrl": redact(self.config.server_url),
            "startedAt": self._started_at,
            "maxConcurrentInputs": self._agent_runtime_config.maxConcurrentInputs,
            "configuredMaxConcurrentInputs": self.config.max_concurrent_inputs,
            "runningTasks": len(self.executing_task_ids & self.active.keys()) + self._cli_task_count(),
            "queuedTasks": len(self.active.keys() - self.executing_task_ids),
            "releasingTasks": self._pause_release_count(),
            "pendingCancellations": pending_cancellations,
            "drainState": self._drain_command["state"] if self._drain_command else None,
            "limits": self._agent_limits().apply({}),
            "agentConfigVersion": self._agent_config_version,
            "dashboard": dashboard,
            "captchaDetected": bool(dashboard.get("hasUnattributedCaptcha")),
            "dashboardUnavailable": self._dashboard_unavailable,
            "isPaused": self._paused,
            "desiredExecutionState": self._remote_execution_state,
            "appliedExecutionState": self._remote_execution_state,
            "lastProcessedCommandSequence": last_processed_command_sequence,
            "globalAdmissionGate": dict(self._global_admission_gate),
            "capabilities": self._agent_capabilities(),
            "currentTasks": current_tasks,
            "cache": self.cache.metrics_snapshot(),
            "observability": self._telemetry_snapshot(),
        }

    def _publish_status(self) -> None:
        self.on_status(self.status_snapshot())

    def _dashboard_update(self, method: str, *arguments: object) -> None:
        # History failures must not turn a successful crawl into a failed task.
        try:
            if self.dashboard is None:
                return
            getattr(self.dashboard, method)(*arguments)
        except (OSError, sqlite3.Error):
            self._dashboard_unavailable = True
        finally:
            if self.dashboard is not None:
                self._captcha_waiting = self.dashboard.waiting_captcha

    def _dashboard_progress(self, assignments: list[dict[str, Any]], progress: dict[str, Any]) -> None:
        if self.dashboard is None:
            self._captcha_waiting = progress.get("phase") == "captcha"
        self._dashboard_update("progress", assignments, progress)
        self._publish_status()

    async def run(self) -> None:
        if self.config.auth_mode == "key":
            from .client_credentials import enroll_agent, load_credential
            self.client_id = await asyncio.to_thread(enroll_agent, self.store, self.config.server_url, self.config.display_name)
            self._agent_key, _request_id = load_credential(self.store, self.config.server_url)
        for assignment in self.store.recover_assignments():
            task_id = str(assignment["taskId"])
            self.active[task_id] = assignment
            self._dashboard_update("receive", assignment)
        if self._locally_paused or self._remote_execution_state == "PAUSED":
            self._queue_pause_releases()
        executor = asyncio.create_task(self._execution_loop())
        completions = asyncio.create_task(self._completion_loop())
        try:
            await self._connection_supervisor()
        finally:
            self.stop_event.set()
            executor.cancel()
            completions.cancel()
            await asyncio.gather(executor, completions, return_exceptions=True)

    def stop(self) -> None:
        self.stop_event.set()
        with self._cancel_events_lock:
            events = [event for job_events in self.cancel_events.values() for event in job_events]
        for event in events:
            event.set()

    def _register_cancel_event(self, job_id: str, event: threading.Event, task_id: str | None = None) -> None:
        with self._cancel_events_lock:
            self.cancel_events.setdefault(job_id, set()).add(event)
        if task_id is not None and self.store.is_task_cancelled(task_id):
            event.set()

    def _unregister_cancel_event(self, job_id: str, event: threading.Event) -> None:
        with self._cancel_events_lock:
            events = self.cancel_events.get(job_id)
            if events is None:
                return
            events.discard(event)
            if not events:
                self.cancel_events.pop(job_id, None)

    def _cancel_job(self, job_id: str) -> None:
        if not job_id:
            return
        self.store.cancel_job(job_id)
        with self._cancel_events_lock:
            events = list(self.cancel_events.get(job_id, set()))
        for event in events:
            event.set()
        with self._running_crawlers_lock:
            crawlers = [
                self._running_crawlers.get(task_id)
                for task_id, assignment in self.active.items()
                if str(assignment.get("jobId") or "") == job_id
            ]
            if not crawlers and self._running_crawlers.get(job_id) is not None:
                crawlers.append(self._running_crawlers[job_id])
        self._debug_event(
            "stop_signal_applied",
            jobId=job_id,
            cancelEventCount=len(events),
            hasRunningCrawler=any(crawler is not None for crawler in crawlers),
        )
        for crawler in crawlers:
            if crawler is not None:
                threading.Thread(target=crawler.browser_pool.close, name=f"stop-task-{job_id[:8]}", daemon=True).start()

    def _cancel_task(self, task_id: str, lease_id: str) -> bool:
        assignment = self.active.get(task_id)
        if assignment is None or str(assignment.get("leaseId") or "") != lease_id:
            return False
        with self._cancel_events_lock:
            event = self.task_cancel_events.get(task_id)
            if event is not None:
                event.set()
        self.store.cancel_task(task_id)
        with self._running_crawlers_lock:
            crawler = self._running_crawlers.get(task_id)
        if crawler is not None and not isinstance(crawler, ProcessCrawler):
            threading.Thread(target=crawler.browser_pool.close, name=f"cancel-task-{task_id[:8]}", daemon=True).start()
        return True

    async def _handle_task_stop(self, task_id: str, lease_id: str) -> None:
        assignment = self.active.get(task_id) or self.store.assignment(task_id)
        if not assignment or assignment.get("leaseId") != lease_id:
            return
        self._cancel_task(task_id, lease_id)
        await self.outbound_queue.put({"type": "cancel_received", "taskId": task_id, "leaseId": lease_id})
        if task_id in self.executing_task_ids:
            # The worker sends the final acknowledgement after its browser exits.
            return
        self._approved_attempts.discard((task_id, lease_id))
        self.store.discard_task(task_id)
        self.active.pop(task_id, None)
        self._dashboard_update("finish", assignment, "cancelled")
        self._dashboard_update("delivery", task_id, lease_id, "cancelled")
        await self.outbound_queue.put({"type": "cancel_ack", "taskId": task_id, "leaseId": lease_id})
        self._publish_status()

    def set_paused(self, is_paused: bool) -> None:
        self._locally_paused = is_paused
        self.store.set_paused(is_paused)
        self._refresh_pause_state()
        if is_paused:
            self._queue_pause_releases()

    async def install_zip_release(self, envelope: dict, archive: Path, notify, *, on_stage=lambda stage: None) -> None:
        """Drain admission without interrupting active tasks; persist pause before exiting."""
        from .zip_updater import prepare_update, launch_prepared_update
        if self._zip_update_draining:
            raise ValueError("An Agent update is already in progress.")
        if self.config.config_file_path is None:
            raise ValueError("Persistent Agent configuration is required.")
        self._zip_update_draining = True
        try:
            on_stage('drain')
            await self.outbound_queue.put({"type": "ready", "availableSlots": 0})
            notify("Đang chờ task hoàn tất và toàn bộ kết quả được server ACK.")
            while (self._cli_task_count() or self.active or self.executing_task_ids or not self.assignment_queue.empty()
                   or self._pause_release_count() or self.store.zip_update_pending_count() or not self._is_connected):
                if self.stop_event.is_set():
                    raise ValueError("Agent stopped before update drain completed.")
                await asyncio.sleep(1)
            on_stage('prepare')
            notify("Đang chuẩn bị bản cập nhật và bản phục hồi.")
            work = await asyncio.to_thread(prepare_update, self.project_root,
                self.config.config_file_path, self.config.data_directory, envelope, archive)
            # Recheck after disk preparation; admission stayed closed throughout.
            if (self._cli_task_count() or self.active or self.executing_task_ids or not self.assignment_queue.empty()
                    or self._pause_release_count() or self.store.zip_update_pending_count() or not self._is_connected):
                raise ValueError("Agent is no longer drained; update cancelled.")
            self.set_paused(True)
            on_stage('launch')
            await asyncio.to_thread(launch_prepared_update, work)
            notify(f"Đang cài và khởi động lại. Nhật ký: {work}")
            self._update_exit_requested = True
            self.stop_event.set()
        finally:
            self._zip_update_draining = False

    def _pause_release_count(self) -> int:
        with self._pause_release_lock:
            return len(self._pause_releases)

    def _queue_pause_releases(self) -> None:
        assignments = {
            (str(assignment.get("taskId") or ""), str(assignment.get("leaseId") or "")): assignment
            for assignment in [*self.store.recover_assignments(), *list(self.active.values())]
            if str(assignment.get("taskId") or "") and str(assignment.get("leaseId") or "")
        }
        if not assignments:
            return
        with self._pause_release_lock:
            for attempt, assignment in assignments.items():
                self._pause_releases.setdefault(attempt, {
                    "assignment": dict(assignment),
                    "lastSentAt": 0.0,
                    "acknowledged": False,
                })
        for task_id, _lease_id in assignments:
            with self._cancel_events_lock:
                event = self.task_cancel_events.get(task_id)
                if event is not None:
                    event.set()
            with self._running_crawlers_lock:
                crawler = self._running_crawlers.get(task_id)
            if crawler is not None and not isinstance(crawler, ProcessCrawler):
                threading.Thread(
                    target=crawler.browser_pool.close,
                    name=f"pause-task-{task_id[:8]}",
                    daemon=True,
                ).start()
        self._publish_status()

    async def _pause_release_loop(self) -> None:
        while True:
            now = time.monotonic()
            with self._pause_release_lock:
                completed = [
                    attempt for attempt, release in self._pause_releases.items()
                    if release["acknowledged"] and attempt[0] not in self.executing_task_ids
                ]
                for attempt in completed:
                    self._pause_releases.pop(attempt, None)
                pending = [
                    (attempt, dict(release["assignment"]))
                    for attempt, release in self._pause_releases.items()
                    if not release["acknowledged"] and now - float(release["lastSentAt"]) >= 1.0
                ]
                for attempt, _assignment in pending:
                    release = self._pause_releases.get(attempt)
                    if release is not None:
                        release["lastSentAt"] = now
            if self._is_connected:
                for (task_id, lease_id), _assignment in pending:
                    await self.outbound_queue.put({
                        "type": "release_task",
                        "taskId": task_id,
                        "leaseId": lease_id,
                        "reason": "AGENT_PAUSED",
                    })
            await asyncio.sleep(0.25)

    async def _acknowledge_pause_release(self, payload: dict[str, Any]) -> None:
        task_id = str(payload.get("taskId") or "")
        lease_id = str(payload.get("leaseId") or "")
        status = str(payload.get("status") or "")
        if status not in {"released", "duplicate", "stale", "completed", "cancelled", "missing"}:
            return
        attempt = (task_id, lease_id)
        with self._pause_release_lock:
            release = self._pause_releases.get(attempt)
            if release is None:
                return
            release["acknowledged"] = True
            assignment = dict(release["assignment"])
        self._approved_attempts.discard(attempt)
        self.store.quarantine_attempt(task_id, lease_id, "agent_paused_release")
        self.store.discard_task(task_id)
        self.active.pop(task_id, None)
        self._dashboard_update("finish", assignment, "interrupted")
        self._dashboard_update("delivery", task_id, lease_id, "cancelled")
        if task_id not in self.executing_task_ids:
            with self._pause_release_lock:
                self._pause_releases.pop(attempt, None)
        await self.outbound_queue.put({"type": "ready", "availableSlots": self._available_slots()})
        self._publish_status()

    def _refresh_pause_state(self) -> None:
        was_paused = self._paused
        self._paused = (self._locally_paused or self._remote_execution_state in {"PAUSED", "DRAINED"}
                        or self._global_admission_stopped)
        if self._paused:
            self.connection_status = "paused"
        elif self.connection_status == "paused":
            self.connection_status = "online"
        if was_paused != self._paused:
            self._dashboard_update("activity", "paused" if self._paused else "resumed")
            self._publish_status()

    async def _apply_global_admission_gate(self, revision: int, state: str) -> None:
        self._global_admission_gate = await asyncio.to_thread(
            self.store.apply_global_admission_gate, revision, state,
        )
        self._global_admission_stopped = self._global_admission_gate["state"] == "STOPPED"
        self._refresh_pause_state()
        await self.outbound_queue.put({
            "type": "global_gate_ack",
            **self._global_admission_gate,
            "availableSlots": self._available_slots(),
        })

    def stop_and_discard_local_work(self) -> int:
        if self.config.auth_mode == "key":
            # Local stop cannot request job-wide cancellation or discard durable uploads.
            self.set_paused(True)
            with self._cancel_events_lock:
                for events in self.cancel_events.values():
                    for event in events:
                        event.set()
            return len(self.active)
        assignments = {str(entry["assignment"]["taskId"]): entry["assignment"]
                       for entry in self.store.dashboard_local_tasks()}
        assignments.update(self.active)
        assignments = list(assignments.values())
        job_ids = {
            str(assignment.get("jobId") or "")
            for assignment in assignments
            if str(assignment.get("jobId") or "")
        }
        for job_id in job_ids:
            self.store.add_cancel_intent(job_id)
            self._cancel_job(job_id)
            self.store.discard_job(job_id)
        for assignment in assignments:
            self._dashboard_update("finish", assignment, "cancelled")
            self._dashboard_update("delivery", str(assignment["taskId"]), str(assignment["leaseId"]), "cancelled")
        for task_id in list(self.active):
            if task_id not in self.executing_task_ids:
                self.active.pop(task_id, None)
        self._publish_status()
        return len(assignments)

    async def _apply_reconciliation(self, acknowledgement: dict[str, Any]) -> None:
        self._recovery_complete = False
        self._command_recovery_complete = False
        self._command_recovery_event.clear()
        gate = acknowledgement.get("globalAdmissionGate")
        if isinstance(gate, dict):
            try:
                revision = max(0, int(gate.get("revision") or 0))
            except (TypeError, ValueError):
                revision = -1
            state = str(gate.get("state") or "")
            if revision >= 0 and state in {"OPEN", "STOPPED"}:
                await self._apply_global_admission_gate(revision, state)
        command_batch = acknowledgement.get("commands")
        if isinstance(command_batch, list):
            await self._process_command_batch({
                "commands": command_batch,
                "latestCommandSequence": acknowledgement.get("latestCommandSequence", 0),
                "desiredExecutionState": acknowledgement.get("desiredExecutionState", "RUNNING"),
            })
        else:
            # A legacy Coordinator has no command contract; retain its existing
            # recovery behavior without pretending a new command was acknowledged.
            self._command_recovery_complete = True
            self._command_recovery_event.set()
        self._approved_attempts.clear()
        while not self.assignment_queue.empty():
            self.assignment_queue.get_nowait()
        resume_ids = {str(value) for value in acknowledgement.get("resumeTaskIds") or []}
        executable_ids = {
            str(assignment.get("taskId") or "")
            for assignment in self.store.recover_assignments()
        }
        discard_ids = {str(value) for value in acknowledgement.get("discardTaskIds") or []}
        cancel_task_ids = {str(value) for value in acknowledgement.get("cancelTaskIds") or []}
        cancelled_job_ids = {str(value) for value in acknowledgement.get("cancelledJobIds") or []}
        for job_id in cancelled_job_ids:
            self._cancel_job(job_id)
            cleanup_generation = max(0, int(acknowledgement.get("requiredCacheGeneration") or 0))
            current_generation = self._pending_stop_cleanups.get(job_id, -1)
            if cleanup_generation > current_generation:
                self._pending_stop_cleanups[job_id] = cleanup_generation
                asyncio.create_task(self._complete_stop_cleanup(job_id, cleanup_generation))
        for task_id in cancel_task_ids:
            assignment = self.active.get(task_id) or self.store.assignment(task_id)
            if assignment:
                await self._handle_task_stop(task_id, str(assignment["leaseId"]))
        for task_id in discard_ids:
            assignment = self.active.get(task_id) or self.store.assignment(task_id)
            if assignment is not None:
                self.store.quarantine_attempt(task_id, str(assignment["leaseId"]), "reconcile_discarded")
                self._dashboard_update("finish", assignment, "cancelled")
                self._dashboard_update("delivery", task_id, str(assignment["leaseId"]), "cancelled")
                if task_id in self.executing_task_ids:
                    self._cancel_task(task_id, str(assignment["leaseId"]))
            if task_id not in self.executing_task_ids:
                self.active.pop(task_id, None)
                self.store.discard_task(task_id)
        for task_id in {str(value) for value in acknowledgement.get("uploadTaskIds") or []} - discard_ids:
            assignment = self.active.get(task_id) or self.store.assignment(task_id)
            if assignment is not None and str(assignment.get("jobId")) not in cancelled_job_ids and task_id not in self.executing_task_ids:
                # Replay the receipt without starting another crawl.
                self.store.complete_lease(task_id)
                self.active.pop(task_id, None)
        acknowledged = [str(value) for value in acknowledgement.get("acknowledgedCancelIntents") or []]
        self.store.acknowledge_cancel_intents(acknowledged)
        required_generation = max(0, int(acknowledgement.get("requiredCacheGeneration") or 0))
        if required_generation > self.store.cache_generation():
            await self._ensure_cache_generation(required_generation)
            await self.outbound_queue.put({
                "type": "cache_generation_ack",
                "cacheGeneration": required_generation,
                "availableSlots": self._available_slots(),
            })
        for invalidation in acknowledgement.get("productInvalidations") or []:
            await self._invalidate_product_cache(
                str(invalidation["asin"]), str(invalidation["amazonZip"]),
                int(invalidation["generation"]),
            )
        temporary_generation = max(0, int(acknowledgement.get("requiredTemporaryCleanupGeneration") or 0))
        if temporary_generation > self.store.temporary_cleanup_generation():
            cleanup = await self.clear_temporary_data(
                "reconnect", {str(value) for value in acknowledgement.get("validJobIds") or []},
                generation=temporary_generation,
            )
            if cleanup.get("error"):
                raise RuntimeError(f"Could not clear temporary crawler data: {cleanup['error']}")
        await self.outbound_queue.put({"type": "ready", "availableSlots": self._available_slots()})
        self._publish_status()

        for task_id in resume_ids - discard_ids:
            assignment = self.active.get(task_id) or self.store.assignment(task_id)
            if assignment is not None and str(assignment.get("jobId")) not in cancelled_job_ids and task_id in executable_ids and task_id not in self.executing_task_ids:
                self.active[task_id] = assignment
                self._approved_attempts.add((task_id, str(assignment["leaseId"])))
                await self.assignment_queue.put(assignment)

    async def _process_command_batch(self, message: dict[str, Any]) -> None:
        commands = message.get("commands")
        if not isinstance(commands, list):
            raise ValueError("Coordinator command batch is malformed.")
        for command in commands:
            if not isinstance(command, dict):
                raise ValueError("Coordinator command is malformed.")
            receipt = await asyncio.to_thread(self.store.begin_server_command, command)
            command_id = str(command.get("commandId") or "")
            sequence = int(command.get("sequence") or 0)
            if receipt["decision"] == "gap":
                await self.outbound_queue.put({"type": "command_sync", "afterSequence": int(receipt["expectedSequence"]) - 1})
                return
            status = str(receipt.get("status") or "ACKED")
            if receipt["decision"] == "duplicate":
                update = {"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": status}
                if status == "SUCCESS":
                    update["appliedExecutionState"] = self._remote_execution_state
                    if str(command.get("type") or "") == "RELOAD_CONFIG":
                        update["result"] = {"appliedConfigVersion": self._agent_config_version}
                    elif str(command.get("type") or "") == "DRAIN":
                        update["result"] = {"drained": True, "activeTaskCount": 0, "pendingOutboxCount": 0}
                    elif str(command.get("type") or "") == "RUN_SELF_TEST":
                        update["result"] = await asyncio.to_thread(self._run_self_test)
                    elif str(command.get("type") or "") == "UPDATE_AGENT":
                        journal = self.store.agent_update_journal() or {}
                        update["result"] = {"previousVersion": journal.get("previousVersion", ""),
                            "version": journal.get("targetVersion", ""),
                            "identityRetained": journal.get("clientId") == self.store.client_id(),
                            "pendingOutboxCount": self.store.drain_outbox_count(),
                            "selfTest": {"status": journal.get("selfTestStatus", "FAIL"), "checks": {}}}
                await self.outbound_queue.put(update)
                continue
            if receipt["decision"] == "expired":
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "EXPIRED"})
                continue
            if receipt["decision"] == "process":
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "ACKED"})
            payload = command.get("payload")
            command_type = str(command.get("type") or "")
            desired_state = "PAUSED" if command_type == "PAUSE" else "RUNNING"
            if command_type == "DRAIN":
                await asyncio.to_thread(self.store.set_server_command_running, command_id)
                await asyncio.to_thread(self.store.set_drain_command, command_id, sequence, "DRAINING")
                self._drain_command = {"commandId": command_id, "sequence": sequence, "state": "DRAINING"}
                self._remote_execution_state = "DRAINING"
                self._refresh_pause_state()
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "RUNNING"})
                self._publish_status()
                continue
            if command_type == "RUN_SELF_TEST":
                await asyncio.to_thread(self.store.set_server_command_running, command_id)
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "RUNNING"})
                report = await asyncio.to_thread(self._run_self_test)
                await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "SUCCESS", None)
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "SUCCESS", "result": report})
                continue
            if command_type == "UPDATE_AGENT":
                await asyncio.to_thread(self.store.set_server_command_running, command_id)
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "RUNNING"})
                journal = self.store.agent_update_journal()
                target_version = str(payload.get("targetVersion") or "") if isinstance(payload, dict) else ""
                expected_previous_version = str(payload.get("previousVersion") or "") if isinstance(payload, dict) else ""
                if receipt["decision"] == "resume" and journal and journal.get("commandId") == command_id:
                    if journal.get("targetVersion") != AGENT_VERSION:
                        error = "Verified Agent version did not boot; update remains DRAINED for operator recovery."
                    elif self.store.client_id() != journal.get("clientId") or self.store.drain_outbox_count() != 0:
                        error = "Post-update identity or acknowledged-outbox invariant failed."
                    else:
                        report = await asyncio.to_thread(self._run_self_test)
                        error = "Post-update self-test did not PASS." if report.get("status") != "PASS" else ""
                        if not error:
                            await asyncio.to_thread(self.store.save_agent_update_journal,
                                {**journal, "stage": "ACKED", "selfTestStatus": "PASS"})
                            await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "SUCCESS", None)
                            await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                                "sequence": sequence, "status": "SUCCESS", "result": {
                                    "previousVersion": journal.get("previousVersion"), "version": AGENT_VERSION,
                                    "identityRetained": True, "pendingOutboxCount": 0, "selfTest": report,
                                }})
                            continue
                    if error:
                        await asyncio.to_thread(self.store.save_agent_update_journal,
                            {**journal, "stage": "FAILED", "selfTestStatus": "FAIL"})
                else:
                    error = ""
                    drain = self.store.drain_command()
                    if (self._remote_execution_state != "DRAINED" or drain is None or drain.get("state") != "DRAINED"
                            or self.executing_task_ids or self.active
                            or not self.assignment_queue.empty() or self.store.drain_outbox_count() != 0
                            or not self._has_update_trust()):
                        error = "UPDATE_AGENT requires DRAINED, no active work, zero unacknowledged outbox, and a local signer pin."
                    elif (expected_previous_version != AGENT_VERSION
                          or not re.fullmatch(r"\d+\.\d+\.\d+", target_version)
                          or tuple(map(int, target_version.split("."))) <= tuple(map(int, AGENT_VERSION.split(".")))):
                        error = "UPDATE_AGENT target version is invalid or already installed."
                    else:
                        backup: dict[str, str] | None = None
                        journal: dict[str, str] | None = None
                        try:
                            backup = prepare_agent_update_backup(command_id, self.project_root, self.config.data_directory)
                            database_backup = self.store.backup_agent_database(command_id, Path(backup["backupDirectory"]))
                            journal = {"commandId": command_id, "targetVersion": target_version,
                                "previousVersion": AGENT_VERSION, "stage": "INSTALLING", "clientId": self.client_id,
                                "selfTestStatus": "PENDING", **backup, **database_backup}
                            await asyncio.to_thread(self.store.save_agent_update_journal, journal)
                        except (OSError, sqlite3.Error, ValueError) as failure:
                            if backup is not None:
                                try:
                                    discard_agent_update_backup(command_id, self.config.data_directory)
                                except OSError:
                                    pass
                            error = f"Could not prepare a verified Agent rollback snapshot: {redact(failure)}"
                        if not error and journal is not None and not await asyncio.to_thread(self.update_launcher, command_id, target_version, self.project_root,
                                                    self.config.config_file_path, os.getpid(),
                                                    journal["backupDirectory"], journal["installManifestSha256"],
                                                    journal["databaseBackupSha256"]):
                            error = "The verified Agent updater could not be launched."
                            await asyncio.to_thread(self.store.save_agent_update_journal,
                                {**journal, "stage": "FAILED", "selfTestStatus": "PENDING"})
                        elif not error:
                            self._update_exit_requested = True
                            self.stop_event.set()
                            return
                await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "FAILED", None, error)
                failure_result = ({"rollbackAvailable": True,
                    "previousVersion": journal.get("previousVersion"), "version": journal.get("targetVersion"),
                    "identityRetained": True, "pendingOutboxCount": 0,
                    "selfTest": {"status": journal.get("selfTestStatus", "PENDING")}}
                    if journal and journal.get("stage") == "FAILED" and journal.get("databaseBackupPath")
                    and journal.get("installManifestSha256") else None)
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "FAILED", "error": error,
                    **({"result": failure_result} if failure_result else {})})
                continue
            if command_type == "ROLLBACK_AGENT":
                await asyncio.to_thread(self.store.set_server_command_running, command_id)
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "RUNNING"})
                journal = self.store.agent_update_journal()
                rollback_payload_matches = (isinstance(payload, dict) and journal is not None
                    and payload.get("updateCommandId") == journal.get("commandId")
                    and payload.get("failedVersion") == journal.get("targetVersion")
                    and payload.get("previousVersion") == journal.get("previousVersion"))
                if (receipt["decision"] == "resume" and journal
                        and journal.get("stage") == "ROLLBACK_INSTALLING" and rollback_payload_matches):
                    if AGENT_VERSION != journal.get("previousVersion"):
                        error = "The previous verified Agent version did not boot; Agent remains DRAINED."
                    elif self.store.client_id() != journal.get("clientId") or self.store.drain_outbox_count() != 0:
                        error = "Rollback identity or acknowledged-outbox invariant failed."
                    else:
                        report = await asyncio.to_thread(self._run_self_test)
                        error = "Post-rollback self-test did not PASS." if report.get("status") != "PASS" else ""
                        if not error:
                            await asyncio.to_thread(self.store.save_agent_update_journal,
                                {**journal, "stage": "ROLLED_BACK", "selfTestStatus": "PASS"})
                            await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "SUCCESS", None)
                            await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                                "sequence": sequence, "status": "SUCCESS", "result": {
                                    "previousVersion": journal.get("targetVersion"), "version": AGENT_VERSION,
                                    "identityRetained": True, "pendingOutboxCount": 0, "selfTest": report,
                                }})
                            continue
                else:
                    error = ""
                    if (rollback_payload_matches and journal is not None and journal.get("stage") == "FAILED"
                            and AGENT_VERSION == journal.get("previousVersion")
                            and self._remote_execution_state == "DRAINED" and not self.executing_task_ids
                            and not self.active and self.assignment_queue.empty()
                            and self.store.drain_outbox_count() == 0
                            and self.store.client_id() == journal.get("clientId")):
                        report = await asyncio.to_thread(self._run_self_test)
                        if report.get("status") == "PASS":
                            await asyncio.to_thread(self.store.save_agent_update_journal,
                                {**journal, "stage": "ROLLED_BACK", "selfTestStatus": "PASS"})
                            await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "SUCCESS", None)
                            await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                                "sequence": sequence, "status": "SUCCESS", "result": {
                                    "previousVersion": journal.get("targetVersion"), "version": AGENT_VERSION,
                                    "identityRetained": True, "pendingOutboxCount": 0, "selfTest": report,
                                }})
                            continue
                        error = "The last-known-good Agent is already installed, but its self-test did not PASS."
                    elif (not rollback_payload_matches or journal is None or journal.get("stage") != "FAILED"
                            or self._remote_execution_state != "DRAINED" or self.executing_task_ids or self.active
                            or not self.assignment_queue.empty() or self.store.drain_outbox_count() != 0):
                        error = "ROLLBACK_AGENT requires a failed update, DRAINED state and zero unacknowledged outbox."
                    else:
                        try:
                            await asyncio.to_thread(self.store.save_agent_update_journal,
                                {**journal, "stage": "ROLLBACK_INSTALLING", "selfTestStatus": "PENDING"})
                            await asyncio.to_thread(self.store.restore_agent_update_database, journal["commandId"],
                                Path(journal["databaseBackupPath"]), journal["databaseBackupSha256"])
                            if not self.rollback_launcher(command_id, self.project_root, self.config.config_file_path,
                                    journal["backupDirectory"], journal["installManifestSha256"], os.getpid()):
                                error = "Verified previous Agent files could not be launched for rollback."
                        except (OSError, sqlite3.Error, ValueError, KeyError) as failure:
                            error = redact(failure)
                        if not error:
                            self.stop_event.set()
                            return
                if error and journal and journal.get("stage") == "ROLLBACK_INSTALLING":
                    await asyncio.to_thread(self.store.save_agent_update_journal,
                        {**journal, "stage": "FAILED", "selfTestStatus": "FAIL"})
                await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "FAILED", None, error)
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "FAILED", "error": error})
                continue
            if command_type == "RELOAD_CONFIG":
                await asyncio.to_thread(self.store.set_server_command_running, command_id)
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "RUNNING"})
                try:
                    config_version = int(payload.get("configVersion")) if isinstance(payload, dict) else 0
                    runtime_config = AgentRuntimeConfig.from_payload(payload.get("config") if isinstance(payload, dict) else None)
                    if config_version < 1 or config_version < self._agent_config_version:
                        raise ValueError("Configuration version is invalid or older than the applied version.")
                    if config_version == self._agent_config_version and runtime_config != self._agent_runtime_config:
                        raise ValueError("Configuration version was reused with different values.")
                    if config_version > self._agent_config_version:
                        await asyncio.to_thread(self.store.save_agent_runtime_config, config_version, runtime_config.to_payload())
                        self._agent_runtime_config = runtime_config
                        self._agent_config_version = config_version
                    await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "SUCCESS", None)
                    await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                        "sequence": sequence, "status": "SUCCESS",
                        "result": {"appliedConfigVersion": self._agent_config_version}})
                    self._publish_status()
                except (TypeError, ValueError, OSError, sqlite3.Error) as error:
                    safe_error = redact(error)
                    await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "FAILED", None, safe_error)
                    await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                        "sequence": sequence, "status": "FAILED", "error": safe_error})
                continue
            if command_type == "RESTART_AGENT":
                if receipt["decision"] == "resume" and self.restart_command_id == command_id:
                    await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "SUCCESS", None)
                    pending_uploads = self.store.upload_counts()
                    await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                        "sequence": sequence, "status": "SUCCESS", "result": {
                            "bootId": self._boot_id, "identityRetained": self.store.client_id() == self.client_id,
                            "pendingOutboxCount": pending_uploads["results"] + pending_uploads["products"],
                        }})
                    self.restart_command_id = None
                    continue
                if receipt["decision"] != "process":
                    continue
                await asyncio.to_thread(self.store.set_server_command_running, command_id)
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "RUNNING"})
                if self._remote_execution_state != "PAUSED" or self.executing_task_ids:
                    await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "FAILED", None,
                        "Agent must be paused with no running tasks before restart.")
                    await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                        "sequence": sequence, "status": "FAILED",
                        "error": "Agent must be paused with no running tasks before restart."})
                    continue
                if command_id in self._restart_attempted or not self.restart_launcher(command_id, Path.cwd()):
                    error = "Replacement agent process could not be started."
                    await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "FAILED", None, error)
                    await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                        "sequence": sequence, "status": "FAILED", "error": error})
                    continue
                self._restart_attempted.add(command_id)
                self.on_restart_requested()
                self.stop_event.set()
                return
            if command_type == "RESTART_WORKERS":
                await asyncio.to_thread(self.store.set_server_command_running, command_id)
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "RUNNING"})
                with self._running_crawlers_lock:
                    active_worker_count = len(self._running_crawlers)
                if self._remote_execution_state != "PAUSED" or self.executing_task_ids or active_worker_count:
                    error = "Worker restart requires a paused agent with no running tasks or worker processes."
                    await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "FAILED", None, error)
                    await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                        "sequence": sequence, "status": "FAILED", "error": error})
                    continue
                cleared_failures = await asyncio.to_thread(self.worker_health.reset)
                await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "SUCCESS", None)
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "SUCCESS", "result": {
                        "restartedWorkers": 0, "clearedWorkerFailures": cleared_failures,
                    }})
                continue
            if command_type in {"PURGE_PENDING_TASKS", "PURGE_ALL_LOCAL_TASKS"}:
                await asyncio.to_thread(self.store.set_server_command_running, command_id)
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "RUNNING"})
                result, error = await self._purge_pending_assignments(command.get("payload"),
                    scope="all-local" if command_type == "PURGE_ALL_LOCAL_TASKS" else "pending")
                if error:
                    await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "FAILED", None, error)
                    await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                        "sequence": sequence, "status": "FAILED", "error": error})
                else:
                    await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "SUCCESS", None)
                    update = {"type": "command_update", "commandId": command_id,
                        "sequence": sequence, "status": "SUCCESS", "result": result}
                    if self._remote_execution_state == "PAUSED":
                        update["runningTaskIds"] = sorted(self.executing_task_ids)
                    await self.outbound_queue.put(update)
                continue
            if not isinstance(payload, dict) or payload.get("desiredExecutionState") != desired_state:
                error = "Command payload does not match its type."
                await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "FAILED", None, error)
                await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                    "sequence": sequence, "status": "FAILED", "error": error})
                continue
            await asyncio.to_thread(self.store.set_server_command_running, command_id)
            await self.outbound_queue.put({"type": "command_update", "commandId": command_id,
                "sequence": sequence, "status": "RUNNING"})
            await asyncio.to_thread(self.store.complete_server_command, command_id, sequence, "SUCCESS", desired_state)
            self._remote_execution_state = desired_state
            if command_type == "RESUME":
                await asyncio.to_thread(self.store.clear_drain_command)
                self._drain_command = None
            self._refresh_pause_state()
            if command_type == "PAUSE":
                self._queue_pause_releases()
            update = {"type": "command_update", "commandId": command_id,
                "sequence": sequence, "status": "SUCCESS", "appliedExecutionState": desired_state}
            if command_type == "PAUSE":
                update["runningTaskIds"] = sorted(self.executing_task_ids)
            await self.outbound_queue.put(update)
        last_sequence = self.store.last_processed_command_sequence()
        latest_sequence = int(message.get("latestCommandSequence") or last_sequence)
        desired_state = str(message.get("desiredExecutionState") or self._remote_execution_state)
        applied_state = str(message.get("appliedExecutionState") or self._remote_execution_state)
        server_sequence = int(message.get("serverLastProcessedCommandSequence") or 0)
        if last_sequence < latest_sequence:
            if any(command.get("command_type") == "DRAIN" and command.get("status") == "RUNNING"
                   for command in self.store.server_command_history(limit=200)):
                self._command_recovery_complete = True
                self._command_recovery_event.set()
                return
            await self.outbound_queue.put({"type": "command_sync", "afterSequence": last_sequence})
            return
        if desired_state in {"RUNNING", "PAUSED", "DRAINING", "DRAINED"} and self._remote_execution_state != desired_state:
            await self.outbound_queue.put({"type": "command_sync", "afterSequence": max(0, last_sequence - 1)})
            return
        if (applied_state in {"RUNNING", "PAUSED", "DRAINING", "DRAINED"} and desired_state == applied_state
                and server_sequence >= latest_sequence and self._remote_execution_state != applied_state):
            await asyncio.to_thread(self.store.reconcile_remote_execution_state, applied_state)
            self._remote_execution_state = applied_state
            self._refresh_pause_state()
        self._command_recovery_complete = True
        self._command_recovery_event.set()

    async def _purge_pending_assignments(self, payload: Any, *, scope: str = "pending") -> tuple[dict[str, Any] | None, str | None]:
        if not isinstance(payload, dict) or not isinstance(payload.get("taskIds"), list):
            return None, "Purge command scope is malformed."
        task_ids = [str(value) for value in payload["taskIds"]]
        if not task_ids or len(task_ids) != len(set(task_ids)):
            return None, "Purge command task scope is invalid."
        if self._remote_execution_state != "PAUSED":
            return None, "Agent must be paused before pending assignments can be purged."
        if set(task_ids) & self.executing_task_ids:
            return None, "Purge scope contains a running task; no assignments were removed."
        local_tasks = {task["taskId"]: task for task in self.store.local_tasks()}
        scoped = {task_id: local_tasks[task_id] for task_id in task_ids if task_id in local_tasks}
        if any(task["status"] not in {"leased", "cancelled"} for task in scoped.values()):
            return None, "Purge scope contains a task that is not pending; no assignments were removed."
        before_count = len(scoped)
        queued_assignments: list[dict[str, Any]] = []
        while not self.assignment_queue.empty():
            queued = self.assignment_queue.get_nowait()
            if str(queued.get("taskId") or "") not in scoped:
                queued_assignments.append(queued)
        for queued in queued_assignments:
            await self.assignment_queue.put(queued)
        purged_count = 0
        for task_id, local_task in scoped.items():
            assignment = self.active.pop(task_id, None)
            self.store.discard_task(task_id)
            await self.outbound_queue.put({"type": "cancel_ack", "taskId": task_id,
                "leaseId": str((assignment or local_task).get("leaseId") or "")})
            purged_count += 1
        return {"scope": scope, "beforeCount": before_count, "purgedCount": purged_count,
                "afterCount": before_count - purged_count}, None

    async def _recovery_gate_loop(self) -> None:
        # One bounded upload pass, not an unbounded drain of the entire spool.
        await self._uploads_checked.wait()
        await self._command_recovery_event.wait()
        self._recovery_complete = True
        await self.outbound_queue.put({"type": "ready", "availableSlots": self._available_slots(),
            "lastProcessedCommandSequence": self.store.last_processed_command_sequence(),
            "appliedExecutionState": self._remote_execution_state})
        self._publish_status()
        await self.stop_event.wait()

    async def _connection_supervisor(self) -> None:
        delay = 1.0
        while not self.stop_event.is_set():
            self._is_connected = False
            self._recovery_complete = False
            self._command_recovery_complete = False
            self._command_recovery_event.clear()
            self._uploads_checked.clear()
            try:
                async with websockets.connect(
                    self.config.websocket_url,
                    ssl=agent_tls_context() if self.config.websocket_url.startswith("wss://") else None,
                    **({"additional_headers": {"Authorization": "Bearer " + self._agent_key}} if self._agent_key else {}),
                    open_timeout=15,
                    ping_interval=20,
                    ping_timeout=20,
                    max_size=4 * 1024 * 1024,
                ) as websocket:
                    self.connection_status = "paused" if self._paused else "online"
                    self._publish_status()
                    await websocket.send(json.dumps({**hello_message(
                        client_id=self.client_id,
                        display_name=self.config.display_name,
                        available_slots=self._available_slots(),
                        max_concurrent_inputs=self._agent_runtime_config.maxConcurrentInputs,
                        limits=self._agent_limits(),
                        agent_config_version=self._agent_config_version,
                        local_tasks=self.store.local_tasks(),
                        cancel_intents=[] if self._agent_key else self.store.cancel_intents(),
                        cache_generation=self.store.cache_generation(),
                        product_invalidation_generation=self.store.product_invalidation_generation(),
                        temporary_cleanup_generation=self.store.temporary_cleanup_generation(),
                        pinterest_browser_logged_in=self.pinterest_browser_logged_in(),
                        etsy_enabled=True,
                        last_processed_command_sequence=self.store.last_processed_command_sequence(),
                        desired_execution_state=self.store.remote_execution_state(),
                        applied_execution_state=self._remote_execution_state,
                        executing_task_ids=sorted(self.executing_task_ids),
                    ), **({"authProtocol": 1} if self._agent_key else {})}))
                    acknowledgement = json.loads(await asyncio.wait_for(websocket.recv(), timeout=15))
                    if acknowledgement.get("type") != "hello_ack":
                        raise RuntimeError("Coordinator did not acknowledge the worker protocol.")
                    self._seo_cli_proof = await asyncio.to_thread(prove_seo_identity, self.config.data_directory, acknowledgement.get("seoChallenge"))
                    await self._apply_reconciliation(acknowledgement)
                    self._is_connected = True
                    self._dashboard_update("activity", "connected")
                    self._publish_status()
                    delay = 1.0
                    connection_tasks = [
                        asyncio.create_task(self._sender(websocket)),
                        asyncio.create_task(self._receiver(websocket)),
                        asyncio.create_task(self._heartbeat_loop()),
                        asyncio.create_task(self._refresh_discovery_models()),
                        asyncio.create_task(self._upload_loop()),
                        asyncio.create_task(self._telemetry_loop()),
                        asyncio.create_task(self._drain_monitor_loop()),
                        asyncio.create_task(self._pause_release_loop()),
                    ]
                    connection_tasks.append(asyncio.create_task(self._recovery_gate_loop()))
                    stop_waiter = asyncio.create_task(self.stop_event.wait())
                    tasks = [*connection_tasks, stop_waiter]
                    done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                    self._recovery_complete = False
                    self._is_connected = False
                    self._dashboard_update("interrupt_cli_tasks")
                    await self._xray.shutdown()
                    cli_tasks = [*self._seo_tasks.values(), *([self._discovery_task] if self._discovery_task else [])]
                    for task in cli_tasks:
                        task.cancel()
                    await asyncio.gather(*cli_tasks, return_exceptions=True)
                    self._seo_tasks.clear()
                    self._discovery_task = self._discovery_runner = self._discovery_lease = None
                    for task in pending:
                        task.cancel()
                    await asyncio.gather(*pending, return_exceptions=True)
                    if stop_waiter in done:
                        return
                    for task in done:
                        if task.cancelled():
                            continue
                        error = task.exception()
                        if error:
                            raise error
                    raise ConnectionError("Coordinator connection ended; reconciliation required.")
            except asyncio.CancelledError:
                raise
            except Exception as error:
                self._is_connected = False
                self._recovery_complete = False
                close_frame = getattr(error, "rcvd", None)
                if self._agent_key and getattr(close_frame, "code", None) == 4004:
                    self.connection_status = "NEED_REAUTH"
                    self._publish_status()
                    # Keep leases/outbox intact; require operator action before reconnect.
                    return
                self.connection_status = "offline"
                self._dashboard_update("activity", "offline")
                self._publish_status()
                self.on_status({**self.status_snapshot(), "lastError": redact(error)})
                try:
                    await asyncio.wait_for(self.stop_event.wait(), timeout=delay + random.random())
                except (TimeoutError, asyncio.TimeoutError):
                    pass
                delay = min(30.0, delay * 2)

    async def _sender(self, websocket) -> None:
        while True:
            payload = await self.outbound_queue.get()
            if "availableSlots" in payload:
                payload = {**payload, "availableSlots": self._available_slots()}
            await websocket.send(json.dumps(payload, ensure_ascii=False))

    async def _receiver(self, websocket) -> None:
        async for raw in websocket:
            payload = json.loads(raw)
            message_type = payload.get("type")
            if message_type == "work_available":
                if (self._is_connected and self._recovery_complete and self._command_recovery_complete
                        and not self._paused and not self._storage_pressure()["blocked"]):
                    await self.outbound_queue.put({"type": "ready", "availableSlots": self._available_slots(),
                        "lastProcessedCommandSequence": self.store.last_processed_command_sequence(),
                        "appliedExecutionState": self._remote_execution_state})
            elif message_type == "sales_assignment":
                await self._xray.start(payload)
            elif message_type == "sales_ack":
                self._xray.ack(payload)
            elif message_type == "sales_stop":
                await self._xray.stop(payload)
            elif message_type == "seo_cli_assignment":
                runner = payload.get("runner")
                if self._can_run_cli(runner, kind="seo") and (self._agent_runtime_config.maxConcurrentInputs >= 2
                        or runner == self._cli_report.get("seoDefault")):
                    self._seo_tasks[runner] = asyncio.create_task(self._run_seo_cli(payload))
                else:
                    await self.outbound_queue.put({"type": "seo_cli_result", "id": payload["id"],
                                                   "ticket": payload["ticket"], "reason": "AGENT_BUSY"})
            elif message_type == "discovery_assignment":
                if self._can_run_cli(payload.get("runner"), kind="discovery") and not self._discovery_task:
                    self._discovery_lease = payload["lease"]
                    self._discovery_runner = payload["runner"]
                    self._discovery_task = asyncio.create_task(self._discover(payload))
                else:
                    await self.outbound_queue.put({"type": "discovery_result", "id": payload["id"],
                        "lease": payload["lease"], "error": "Agent hiện chưa sẵn sàng. Có thể tiếp tục sau."})
            elif message_type == "cli_activity":
                self._dashboard_update("cli_activity", payload)
                self._publish_status()
            elif message_type == "discovery_cancel":
                if self._discovery_task and self._discovery_lease == payload.get("lease"):
                    self._discovery_task.cancel()
            elif message_type == "assignment":
                if (not self._is_connected or not self._recovery_complete or not self._command_recovery_complete
                        or self._zip_update_draining or self._paused or self._storage_pressure()["blocked"]):
                    # A lease sent before the last capacity update is not
                    # accepted locally. The coordinator can expire/reassign it.
                    await self.outbound_queue.put({"type": "ready", "availableSlots": 0})
                    self._publish_status()
                    continue
                task_id = str(payload["taskId"])
                if task_id not in self.active:
                    self.store.save_assignment(payload)
                    self.active[task_id] = payload
                    self._approved_attempts.add((task_id, str(payload["leaseId"])))
                    self._dashboard_update("receive", payload)
                    await self.assignment_queue.put(payload)
                    self._publish_status()
            elif message_type == "telemetry_ack":
                event_ids = payload.get("eventIds")
                if isinstance(event_ids, list):
                    await asyncio.to_thread(self.store.acknowledge_telemetry, [event_id for event_id in event_ids[:64] if isinstance(event_id, str)])
            elif message_type == "command_batch":
                await self._process_command_batch(payload)
            elif message_type == "release_task_ack":
                await self._acknowledge_pause_release(payload)
            elif message_type == "command_sync":
                await self.outbound_queue.put({
                    "type": "command_sync",
                    "afterSequence": self.store.last_processed_command_sequence(),
                })
            elif message_type == "global_admission_gate":
                try:
                    revision = max(0, int(payload.get("revision") or 0))
                except (TypeError, ValueError):
                    continue
                state = str(payload.get("state") or "")
                if state not in {"OPEN", "STOPPED"}:
                    continue
                await self._apply_global_admission_gate(revision, state)
            elif message_type == "cancel":
                job_id = str(payload.get("jobId") or "")
                generation = max(0, int(payload.get("cacheGeneration") or 0))
                self._debug_event(
                    "stop_received",
                    jobId=job_id,
                    cacheGeneration=generation,
                    activeTaskIds=sorted(
                        task_id
                        for task_id, assignment in self.active.items()
                        if str(assignment.get("jobId") or "") == job_id
                    ),
                    executingTaskIds=sorted(self.executing_task_ids),
                )
                self._cancel_job(job_id)
                for assignment in list(self.active.values()):
                    if str(assignment.get("jobId") or "") != job_id:
                        continue
                    await self.outbound_queue.put({
                        "type": "cancel_received",
                        "taskId": assignment["taskId"],
                        "leaseId": assignment["leaseId"],
                    })
                current_generation = self._pending_stop_cleanups.get(job_id, 0)
                if job_id and (job_id not in self._pending_stop_cleanups or generation > current_generation):
                    self._pending_stop_cleanups[job_id] = generation
                    asyncio.create_task(self._complete_stop_cleanup(job_id, generation))
            elif message_type == "cancel_task":
                await self._handle_task_stop(str(payload.get("taskId") or ""), str(payload.get("leaseId") or ""))
            elif message_type == "pause":
                self.set_paused(bool(payload.get("paused", True)))
            elif message_type == "clear_cache":
                response = await self.clear_local_cache(
                    str(payload.get("requestId") or ""),
                    generation=max(0, int(payload.get("cacheGeneration") or 0)),
                )
                await self.outbound_queue.put(response)
                if response.get("error"):
                    raise OSError(str(response["error"]))
            elif message_type == "invalidate_product_cache":
                response = await self.invalidate_product_cache(
                    str(payload.get("requestId") or ""),
                    str(payload.get("asin") or ""),
                    str(payload.get("amazonZip") or ""),
                    max(0, int(payload.get("generation") or 0)),
                )
                await self.outbound_queue.put(response)
                if response.get("error"):
                    raise OSError(str(response["error"]))
            elif message_type == "clear_temporary_data":
                response = await self.clear_temporary_data(
                    str(payload.get("requestId") or ""),
                    {str(value) for value in payload.get("validJobIds") or []},
                    generation=max(0, int(payload.get("generation") or 0)),
                )
                await self.outbound_queue.put(response)
                if response.get("error"):
                    raise OSError(str(response["error"]))

    async def clear_local_cache(self, request_id: str, *, generation: int = 0) -> dict[str, Any]:
        try:
            if generation:
                async with self._cache_cleanup_lock:
                    result = await asyncio.to_thread(self.cache.clear)
                    self.store.set_cache_generation(max(self.store.cache_generation(), generation))
            else:
                result = await asyncio.to_thread(self.cache.clear)
            return {"type": "cache_cleared", "requestId": request_id, **result, "error": None}
        except OSError as error:
            return {
                "type": "cache_cleared", "requestId": request_id,
                "removedFiles": 0, "removedBytes": 0, "error": redact(error),
            }

    async def _invalidate_product_cache(self, asin: str, amazon_zip: str, generation: int) -> dict[str, int]:
        cache_key = f"{asin}:{amazon_zip}:us-v1"
        result = await asyncio.to_thread(
            self.cache.invalidate, cache_key,
        )
        self.store.set_product_invalidation_generation(generation)
        return result

    async def invalidate_product_cache(
        self, request_id: str, asin: str, amazon_zip: str, generation: int,
    ) -> dict[str, Any]:
        try:
            result = await self._invalidate_product_cache(asin, amazon_zip, generation)
            return {"type": "product_cache_invalidated", "requestId": request_id, **result, "error": None}
        except OSError as error:
            return {"type": "product_cache_invalidated", "requestId": request_id,
                    "removedFiles": 0, "removedBytes": 0, "error": redact(error)}

    async def clear_temporary_data(
        self, request_id: str, valid_job_ids: set[str], *, generation: int = 0,
    ) -> dict[str, Any]:
        try:
            discarded_jobs = await asyncio.to_thread(self.store.clear_orphaned_jobs, valid_job_ids)
            result = await asyncio.to_thread(
                self.cache.clear_temporary_files,
            )
            if generation:
                self.store.set_temporary_cleanup_generation(generation)
            return {"type": "temporary_data_cleared", "requestId": request_id,
                    "discardedJobs": discarded_jobs, **result, "error": None}
        except OSError as error:
            return {"type": "temporary_data_cleared", "requestId": request_id,
                    "discardedJobs": 0, "removedFiles": 0, "removedBytes": 0, "error": redact(error)}

    async def _ensure_cache_generation(self, generation: int) -> dict[str, Any]:
        async with self._cache_cleanup_lock:
            if self.store.cache_generation() >= generation:
                return {"removedFiles": 0, "removedBytes": 0}
            result = await asyncio.to_thread(self.cache.clear)
            self.store.set_cache_generation(generation)
            return result

    async def _complete_stop_cleanup(self, job_id: str, generation: int) -> None:
        started_at = time.monotonic()
        local_tasks = {
            str(task.get("taskId") or ""): task
            for task in self.store.local_tasks()
            if str(task.get("jobId") or "") == job_id
        }
        job_task_ids = {
            task_id
            for task_id, assignment in self.active.items()
            if str(assignment.get("jobId") or "") == job_id
        } | set(local_tasks)
        acknowledged_task_ids: set[str] = set()
        for task_id, assignment in list(self.active.items()):
            if str(assignment.get("jobId") or "") != job_id or task_id in self.executing_task_ids:
                continue
            self.active.pop(task_id, None)
            self._dashboard_update("finish", assignment, "cancelled")
            self._dashboard_update("delivery", task_id, str(assignment["leaseId"]), "cancelled")
            self.store.discard_task(task_id)
            await self.outbound_queue.put({
                "type": "cancel_ack",
                "taskId": task_id,
                "leaseId": assignment["leaseId"],
            })
            acknowledged_task_ids.add(task_id)
        for task_id, local_task in local_tasks.items():
            if task_id in acknowledged_task_ids or task_id in self.active or task_id in self.executing_task_ids:
                continue
            await self.outbound_queue.put({
                "type": "cancel_ack",
                "taskId": task_id,
                "leaseId": local_task["leaseId"],
            })
        while (
            any(
                str(assignment.get("jobId") or "") == job_id
                for assignment in self.active.values()
            )
            or bool(job_task_ids & self.executing_task_ids)
        ):
            await asyncio.sleep(0.1)
        self._debug_event(
            "stop_execution_drained",
            jobId=job_id,
            cacheGeneration=generation,
            durationMs=round((time.monotonic() - started_at) * 1000),
        )
        self.store.discard_job(job_id)
        while self._pending_stop_cleanups.get(job_id) == generation:
            try:
                cache_result = {"removedFiles": 0, "removedBytes": 0}
                self._debug_event(
                    "stop_cleanup_completed",
                    jobId=job_id,
                    cacheGeneration=generation,
                    durationMs=round((time.monotonic() - started_at) * 1000),
                    **cache_result,
                )
                await self.outbound_queue.put({
                    "type": "stop_cleanup_ack",
                    "jobId": job_id,
                    "cacheGeneration": generation,
                    **cache_result,
                    "error": None,
                })
                self._pending_stop_cleanups.pop(job_id, None)
                await self.outbound_queue.put({"type": "ready", "availableSlots": self._available_slots()})
                self._publish_status()
                return
            except Exception as error:
                self._debug_event(
                    "stop_cleanup_failed",
                    jobId=job_id,
                    cacheGeneration=generation,
                    error=redact(error),
                )
                await self.outbound_queue.put({
                    "type": "stop_cleanup_ack",
                    "jobId": job_id,
                    "cacheGeneration": generation,
                    "error": redact(error),
                })
                await asyncio.sleep(1)

    async def _run_seo_cli(self, work):
        diagnostics = {}
        token_usage = {}
        async def report_retry(attempt):
            if work.get("supportsProgressRetry"):
                await self.outbound_queue.put({"type": "seo_cli_retry", "id": work["id"],
                                               "ticket": work["ticket"], "attempt": attempt})

        try:
            self._dashboard_update("cli_activity", {**work, "kind": "seo", "status": "running"})
            reason = await perform_seo_cli(
                {**self._local_cli_work(work, "seo"), "_diagnostics": diagnostics, "_tokenUsage": token_usage,
                 "_progressRetry": report_retry},
                self.config,
            )
        except CliError as error:
            reason = str(error)
            if error.details.get("diagnostic"):
                diagnostics["detail"] = str(error.details["diagnostic"])[:300]
            if error.details:
                self._debug_event("seo_cli_mcp_startup_failed", batchId=work["id"], runner=work["runner"],
                                  reason=reason, mcp=error.details)
        except Exception:
            reason = "CLI_UNAVAILABLE"
        finally:
            self._seo_tasks.pop(work["runner"], None)
        payload = {"type": "seo_cli_result", "id": work["id"], "ticket": work["ticket"], "reason": reason}
        if diagnostics.get("detail"):
            payload["diagnostic"] = diagnostics["detail"]
        if token_usage:
            payload["tokenUsage"] = token_usage
        await self.outbound_queue.put(payload)

    def _local_cli_work(self, work, kind):
        runner = work["runner"]
        try:
            selection = load_preferences().get(runner) or {}
        except (OSError, ValueError):
            raise CliError("CLI_CONFIG_CHANGED") from None
        checked = self._cli_report["runners"].get(runner, {})
        if self._cli_settings.get(runner) != selection or not checked:
            raise CliError("CLI_CONFIG_CHANGED")
        if checked.get(kind):
            raise CliError(checked[kind])
        if (selection["model"], selection["effort"] or None) != (work["model"], work.get("effort")):
            raise CliError("CLI_CONFIG_CHANGED")
        binary = resolve_binary(runner, selection["path"])
        if not binary:
            raise CliError("CLI_PATH_INVALID")
        return {**work, "_binary": binary}

    async def _refresh_discovery_models(self):
        elapsed = 90
        while True:
            try:
                path = preferences_path()
                revision = path.stat().st_mtime_ns if path.exists() else 0
                if revision != self._cli_revision or elapsed >= 90:
                    prefs = await asyncio.to_thread(load_preferences, path)
                    if prefs != self._cli_settings:
                        self._cli_report = {"version": 1, "seoDefault": prefs["seoDefault"], "runners": {}}
                        self._discovery_models, self._discovery_efforts = {}, {}
                    checks = await asyncio.gather(*(asyncio.to_thread(inspect_cli, r, prefs[r], self.config.server_url) for r in RUNNERS))
                    self._cli_settings, self._cli_revision = prefs, revision
                    self._cli_report = {"version": 1, "seoDefault": prefs["seoDefault"],
                                        "runners": {r: check[0] for r, check in zip(RUNNERS, checks)}}
                    self._discovery_models = {r: [check[0]["model"]] for r, check in zip(RUNNERS, checks) if not check[0]["discovery"]}
                    self._discovery_efforts = {r: check[2] for r, check in zip(RUNNERS, checks) if r in self._discovery_models}
                    elapsed = 0
            except (OSError, ValueError):
                self._cli_settings, self._discovery_models, self._discovery_efforts = {}, {}, {}
                self._cli_report = {"version": 1, "runners": {}}
            await asyncio.sleep(2)
            elapsed += 2

    async def _discover(self, work):
        discovery_captcha_active = False

        def handle_discovery_captcha(_url: str) -> None:
            nonlocal discovery_captcha_active
            discovery_captcha_active = True
            self._captcha_waiting = True
            self._publish_status()
            self.outbound_queue.put_nowait({
                "type": "discovery_captcha",
                "id": work["id"],
                "lease": work["lease"],
                "waiting": True,
            })

        def handle_discovery_verified(_url: str) -> None:
            nonlocal discovery_captcha_active
            discovery_captcha_active = False
            self._captcha_waiting = False
            self._publish_status()
            self.outbound_queue.put_nowait({
                "type": "discovery_captcha",
                "id": work["id"],
                "lease": work["lease"],
                "waiting": False,
            })

        try:
            self._dashboard_update("cli_activity", {**work, "kind": "discovery", "status": "running"})
            reply = await perform_discovery(
                self._local_cli_work(work, "discovery"),
                self.config,
                on_captcha=handle_discovery_captcha,
                on_verified=handle_discovery_verified,
            )
        except CliError as error:
            reply = {"error": REASONS.get(str(error), "CLI chưa hoàn tất phân tích.")}
        except asyncio.CancelledError:
            reply = {"error": "Đã dừng tìm ASIN."}
            self._dashboard_update("cli_activity", {**work, "kind": "discovery", "status": "stopped", "reason": "Bạn đã dừng lượt tìm."})
            self._publish_status()
        except ValueError as error:
            reply = {"error": str(error)[:300]}
        except Exception:
            reply = {"error": "Agent chưa hoàn thành bước tìm. Kiểm tra CLI, trình duyệt và kết nối rồi tiếp tục."}
        finally:
            if discovery_captcha_active:
                self._captcha_waiting = False
                self._publish_status()
            self._discovery_lease = None
            self._discovery_runner = None
            self._discovery_task = None
        await self.outbound_queue.put({"type": "discovery_result", "id": work["id"], "lease": work["lease"], **reply})

    async def _heartbeat_loop(self) -> None:
        while True:
            await asyncio.to_thread(self.cache.maintain)
            self._resources = await asyncio.to_thread(self._sample_resources)
            try:
                memory_budget_mb = max(128, min(1_048_576, int(os.environ.get("FFP_AGENT_MEMORY_BUDGET_MB", "4096"))))
            except ValueError:
                memory_budget_mb = 4096
            self.worker_health.record_resource_sample(
                cpu_percent=self._resources.get("cpuPercent"),
                rss_bytes=self._resources.get("rssBytes"),
                memory_budget_bytes=memory_budget_mb * 1024 * 1024,
            )
            self._publish_status()
            executing_task_ids = set(self.executing_task_ids)
            running = self._current_tasks_snapshot()
            chrome = await asyncio.to_thread(selected_profile, self.config.server_url)
            etsy = await asyncio.to_thread(etsy_profile, self.config.server_url)
            await self.outbound_queue.put({
                "type": "heartbeat",
                "heyEtsyProfiles": [etsy] if etsy else [],
                "heyEtsyReady": bool(etsy and not self._paused and not self._xray.busy and self._recovery_complete),
                "xrayProfiles": [chrome] if chrome else [],
                "xrayReady": bool(chrome and not self._paused and not self._xray.busy and self._recovery_complete),
                "discoveryRelevance": True,
                "seoCliVersion": 1, "draftAuditVersion": 1,
                "machineCli": {**self._cli_report, "maxSeoRunners": 2, "parallelDiscovery": True, "similarDiscovery": True, "etsyDiscovery": True},
                "cliOccupied": bool(self._cli_task_count()),
                "seoCliProof": self._seo_cli_proof,
                "discoveryModels": self._discovery_models,
                "discoveryEfforts": self._discovery_efforts,
                "status": "paused" if self._paused else (
                    "waiting_captcha" if self._captcha_waiting or self._xray.waiting_captcha else (
                        "degraded" if self._worker_health_snapshot()["state"] == "degraded"
                        else ("busy" if running or self._cli_task_count() else "online")
                    )
                ),
                "availableSlots": self._available_slots(),
                "lastProcessedCommandSequence": self.store.last_processed_command_sequence(),
                "appliedExecutionState": self._remote_execution_state,
                "running": running,
                "executingTaskIds": sorted(executing_task_ids),
                "capabilities": self._agent_capabilities(),
                "observability": self._telemetry_snapshot(),
            })
            await asyncio.sleep(self._agent_runtime_config.heartbeatIntervalSeconds)

    async def _telemetry_loop(self) -> None:
        while True:
            events = await asyncio.to_thread(self.store.pending_telemetry)
            if events:
                await self.outbound_queue.put({"type": "telemetry", "events": events})
            await asyncio.sleep(1)

    async def _drain_monitor_loop(self) -> None:
        while True:
            drain = self.store.drain_command()
            if drain is not None and drain["state"] == "DRAINING" and self._is_connected:
                try:
                    pending_outbox = await asyncio.to_thread(self.store.drain_outbox_count)
                    if (pending_outbox == 0 and not self._cli_task_count() and not self.active and not self.executing_task_ids
                            and self.assignment_queue.empty()):
                        await asyncio.to_thread(
                            self.store.complete_drain_command, str(drain["commandId"]), int(drain["sequence"]),
                        )
                        self._remote_execution_state = "DRAINED"
                        self._drain_command = {**drain, "state": "DRAINED"}
                        self._refresh_pause_state()
                        await self.outbound_queue.put({"type": "command_update",
                            "commandId": drain["commandId"], "sequence": drain["sequence"],
                            "status": "SUCCESS", "appliedExecutionState": "DRAINED",
                            "result": {"drained": True, "activeTaskCount": 0, "pendingOutboxCount": 0}})
                        self._publish_status()
                except (OSError, sqlite3.Error, ValueError):
                    # Keep the agent draining with every local record intact.
                    pass
            await asyncio.sleep(0.5)

    def _storage_pressure(self) -> dict[str, Any]:
        return storage_pressure(self.store, self.config.outbox, self.project_root)

    def _has_update_trust(self) -> bool:
        from .release_trust import TRUSTED_RELEASE_KEYS
        return bool(TRUSTED_RELEASE_KEYS or self.config.trusted_signer_thumbprints)

    def _run_self_test(self) -> dict[str, Any]:
        try:
            database_integrity = self.store.self_test_database_integrity()
        except (OSError, sqlite3.Error):
            database_integrity = False
        try:
            storage = self._storage_pressure()
        except (OSError, sqlite3.Error, ValueError):
            storage = {"blocked": True, "freeBytes": None,
                       "reasons": ["STORAGE_PROBE_FAILED"], "warnings": []}
        try:
            worker_health = self._worker_health_snapshot()
        except Exception:
            worker_health = {"state": "degraded", "failuresInWindow": 0, "effectiveConcurrency": 0}
        return build_self_test_report(
            session_authenticated=self._is_connected and self.connection_status != "NEED_REAUTH",
            storage=storage, database_integrity=database_integrity, worker_health=worker_health,
        )

    def _available_slots(self) -> int:
        if (not self._is_connected or not self._recovery_complete or not self._command_recovery_complete
                or self._zip_update_draining
                or self._remote_execution_state in {"DRAINING", "DRAINED"}
                or self._paused or self._pending_stop_cleanups or self._storage_pressure()["blocked"]):
            return 0
        effective_concurrency = int(self._worker_health_snapshot()["effectiveConcurrency"])
        return max(0, effective_concurrency - len(self.active) - self._cli_task_count())

    def _cli_task_count(self):
        return len(self._seo_tasks) + int(self._discovery_task is not None) + int(self._xray.busy)

    def _can_run_cli(self, runner, kind="seo"):
        if runner not in RUNNERS or self._available_slots() <= 0 or self._global_admission_stopped:
            return False
        if kind == "discovery":
            return self._discovery_task is None
        return runner not in self._seo_tasks

    async def _execution_loop(self) -> None:
        backlog: deque[dict[str, Any]] = deque()
        loop = asyncio.get_running_loop()
        while not self.stop_event.is_set():
            if not self._is_connected or not self._recovery_complete or self._paused or self._storage_pressure()["blocked"]:
                await asyncio.sleep(1)
                continue
            try:
                first = backlog.popleft() if backlog else await self.assignment_queue.get()
            except asyncio.CancelledError:
                break
            except Exception:
                await asyncio.sleep(0.1)
                continue

            batch = [first]
            batch_key = (first["jobId"], first["settingsFingerprint"])
            deadline = loop.time() + 0.4
            effective_concurrency = int(self._worker_health_snapshot()["effectiveConcurrency"])
            while len(batch) < effective_concurrency:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    break
                try:
                    candidate = await asyncio.wait_for(self.assignment_queue.get(), timeout=remaining)
                except (TimeoutError, asyncio.TimeoutError):
                    break
                candidate_key = (candidate["jobId"], candidate["settingsFingerprint"])
                if candidate_key == batch_key:
                    batch.append(candidate)
                else:
                    backlog.append(candidate)
            if not self._is_connected or not self._recovery_complete or self._paused or self._storage_pressure()["blocked"]:
                backlog.extendleft(reversed(batch))
                await asyncio.sleep(1)
                continue
            runnable: list[dict[str, Any]] = []
            executable_attempts = {
                (str(local["taskId"]), str(local["leaseId"]))
                for local in self.store.recover_assignments()
            }
            for assignment in batch:
                task_id = str(assignment["taskId"])
                attempt = (task_id, str(assignment["leaseId"]))
                if attempt not in self._approved_attempts or task_id in self.executing_task_ids:
                    continue
                self._approved_attempts.discard(attempt)
                if self.store.is_task_cancelled(task_id):
                    self._dashboard_update("finish", assignment, "cancelled")
                    self.active.pop(task_id, None)
                    self.store.discard_task(task_id)
                    await self.outbound_queue.put({
                        "type": "cancel_ack",
                        "taskId": task_id,
                        "leaseId": assignment["leaseId"],
                    })
                elif attempt in executable_attempts:
                    runnable.append(assignment)
            batch = runnable
            if not batch:
                await self.outbound_queue.put({"type": "ready", "availableSlots": self._available_slots()})
                self._publish_status()
                continue
            task_ids = [str(assignment["taskId"]) for assignment in batch]
            self.executing_task_ids.update(task_ids)
            self.store.mark_running(task_ids)
            for assignment in batch:
                self._dashboard_update("start", assignment)
            self._publish_status()
            job_id = str(first["jobId"])
            task_events = {task_id: threading.Event() for task_id in task_ids}
            with self._cancel_events_lock:
                self.task_cancel_events.update(task_events)
            for task_id, task_event in task_events.items():
                self._register_cancel_event(job_id, task_event, task_id)
            cancel_event = threading.Event()
            channel = str(first.get("channel", "amazon")).lower()
            try:
                if channel == "pinterest":
                    await asyncio.to_thread(self._run_pinterest_batch, batch, cancel_event, loop)
                elif channel == "amazon_reviews":
                    await asyncio.to_thread(self._run_review_batch, batch, cancel_event, loop)
                elif channel == "etsy":
                    await asyncio.to_thread(self._run_etsy_batch, batch, cancel_event, loop)
                else:
                    await asyncio.to_thread(self._run_batch, batch, cancel_event, loop)
            except Exception as error:
                for assignment in batch:
                    await self.completion_queue.put({
                        "type": "failed",
                        "taskId": assignment["taskId"],
                        "leaseId": assignment["leaseId"],
                        "error": {
                            "message": f"Crawler batch could not start or complete: {redact(error)}",
                            "retryable": True,
                        },
                    })
            finally:
                for task_event in task_events.values():
                    self._unregister_cancel_event(job_id, task_event)
                with self._cancel_events_lock:
                    for task_id in task_ids:
                        self.task_cancel_events.pop(task_id, None)
                self.executing_task_ids.difference_update(task_ids)

    def _run_review_batch(self, batch: list[dict[str, Any]], cancel_event: threading.Event, loop: asyncio.AbstractEventLoop) -> None:
        for assignment in batch:
            task_id = str(assignment["taskId"])
            task_cancel_event = self.task_cancel_events.get(task_id, cancel_event)
            if task_cancel_event.is_set():
                asyncio.run_coroutine_threadsafe(self.completion_queue.put({
                    "type": "cancelled", "taskId": assignment["taskId"], "leaseId": assignment["leaseId"],
                }), loop)
                continue

            def progress(update: dict[str, Any]) -> None:
                if task_cancel_event.is_set():
                    return
                self._captcha_waiting = update.get("phase") == "captcha"
                asyncio.run_coroutine_threadsafe(self.outbound_queue.put({
                    "type": "progress", "taskId": assignment["taskId"],
                    "leaseId": assignment["leaseId"], "progress": update,
                }), loop)
                loop.call_soon_threadsafe(self._publish_status)

            try:
                review_data = crawl_reviews_with_agent(
                    str(assignment["source"]), root=self.project_root,
                    settings=self._agent_limits().apply(dict(assignment.get("settings") or {})),
                    proxy_config_path=self.config.proxy_config_path,
                    progress=progress, cancel_event=task_cancel_event,
                )
                if task_cancel_event.is_set():
                    asyncio.run_coroutine_threadsafe(self.completion_queue.put({
                        "type": "cancelled", "taskId": assignment["taskId"], "leaseId": assignment["leaseId"],
                    }), loop)
                    continue
                core_result = {"status": "completed", "products": [], "errors": [], "warnings": review_data["warnings"],
                               "durationMs": 0, "reviewData": review_data}
                envelope = {
                    "version": "distributed-reviews-1", "agentVersion": AGENT_VERSION,
                    "taskId": assignment["taskId"], "jobId": assignment["jobId"],
                    "leaseId": assignment["leaseId"], "clientId": self.client_id,
                    "source": assignment["source"], "asin": assignment["asin"],
                    "completedAt": utc_iso(), "resultChecksum": payload_checksum(core_result), **core_result,
                }
                self.store.spool_result(task_id=str(assignment["taskId"]), lease_id=str(assignment["leaseId"]),
                                        checksum=payload_checksum(envelope), payload=envelope)
                asyncio.run_coroutine_threadsafe(self.completion_queue.put({
                    "type": "completed", "taskId": assignment["taskId"],
                }), loop)
            finally:
                self._captcha_waiting = False

    def _run_batch(self, batch: list[dict[str, Any]], cancel_event: threading.Event, loop: asyncio.AbstractEventLoop) -> None:
        if self.crawler_factory is not AmazonCrawler or len(batch) == 1:
            assignment = batch[0]
            task_event = self.task_cancel_events.get(str(assignment["taskId"]), cancel_event)
            self._run_batch_group(batch, task_event, loop)
            return

        # A disposable process must own one task only; otherwise terminating one
        # hung task would also terminate its siblings in the same process tree.
        with ThreadPoolExecutor(max_workers=len(batch), thread_name_prefix="crawler-task") as executor:
            futures = {
                executor.submit(
                    self._run_batch_group,
                    [assignment],
                    self.task_cancel_events.get(str(assignment["taskId"]), cancel_event),
                    loop,
                ): assignment
                for assignment in batch
            }
            for future, assignment in futures.items():
                try:
                    future.result()
                except Exception as error:
                    asyncio.run_coroutine_threadsafe(self.completion_queue.put({
                        "type": "failed",
                        "taskId": assignment["taskId"],
                        "leaseId": assignment["leaseId"],
                        "error": {"message": f"Crawler task could not start or complete: {redact(error)}", "retryable": True},
                    }), loop)

    def _run_batch_group(self, batch: list[dict[str, Any]], cancel_event: threading.Event, loop: asyncio.AbstractEventLoop) -> None:
        first = batch[0]
        effective_settings = self._agent_limits().apply(dict(first.get("settings") or {}))
        refresh_requested_family_caches(self.cache, batch, effective_settings)
        settings = CrawlSettings.from_api(effective_settings)
        actual_settings = settings.api_dict()
        assignments_by_source = {str(assignment["url"]): assignment for assignment in batch}
        completed_task_ids: set[str] = set()
        completion_lock = threading.Lock()

        def enqueue_completion(completion: dict[str, Any]) -> None:
            task_id = str(completion["taskId"])
            with completion_lock:
                if task_id in completed_task_ids:
                    return
                completed_task_ids.add(task_id)
            asyncio.run_coroutine_threadsafe(self.completion_queue.put(completion), loop)

        def enqueue_cancelled(assignment: dict[str, Any]) -> None:
            enqueue_completion({
                "type": "cancelled",
                "taskId": assignment["taskId"],
                "leaseId": assignment["leaseId"],
            })

        def progress(progress_payload: dict[str, Any]) -> None:
            if cancel_event.is_set():
                return
            for assignment in progress_targets(batch, progress_payload):
                asyncio.run_coroutine_threadsafe(self.outbound_queue.put({
                    "type": "progress", "taskId": assignment["taskId"], "leaseId": assignment["leaseId"],
                    "progress": progress_for_assignment(progress_payload, assignment),
                }), loop)
            loop.call_soon_threadsafe(self._dashboard_progress, batch, progress_payload)

        def completed(input_result: dict[str, Any]) -> None:
            assignment = assignments_by_source.get(str(input_result.get("source") or ""))
            if assignment is None:
                assignment = next((item for item in batch if item.get("asin") == input_result.get("asin")), None)
            if assignment is None:
                return
            if cancel_event.is_set():
                enqueue_cancelled(assignment)
                return
            core_result = {
                "status": input_result["status"], "products": input_result["products"],
                "errors": input_result["errors"], "warnings": input_result["warnings"],
                "durationMs": input_result["durationMs"],
                **{key: input_result.get(key, []) for key in (
                    "completedAsins", "failedAsins", "retryableAsins", "nonRetryableAsins",
                )},
            }
            envelope = {
                "version": "distributed-1", "agentVersion": AGENT_VERSION,
                "taskId": assignment["taskId"], "jobId": assignment["jobId"],
                "requestId": assignment.get("requestId", assignment["taskId"]),
                "leaseId": assignment["leaseId"], "clientId": self.client_id,
                "source": assignment["source"], "asin": assignment["asin"],
                "requestedSettingsFingerprint": assignment["settingsFingerprint"],
                "settingsFingerprint": settings_fingerprint(actual_settings),
                "settings": actual_settings,
                "completedAt": input_result["completedAt"], "resultChecksum": payload_checksum(core_result),
                **core_result,
            }
            if input_result["status"] == "completed":
                checksum = payload_checksum(envelope)
                self.store.spool_result(
                    task_id=assignment["taskId"], lease_id=assignment["leaseId"],
                    checksum=checksum, payload=envelope,
                )
                enqueue_completion({
                    "type": "completed", "taskId": assignment["taskId"],
                })
            elif input_result["status"] == "failed":
                error = input_result["errors"][0] if input_result["errors"] else {"message": "Crawler failed.", "retryable": True}
                enqueue_completion({
                    "type": "failed", "taskId": assignment["taskId"], "leaseId": assignment["leaseId"], "error": error,
                })
            elif input_result["status"] == "cancelled":
                enqueue_cancelled(assignment)

        def product_completed(product_result: dict[str, Any]) -> None:
            assignment = assignments_by_source.get(str(product_result.get("source") or ""))
            if assignment is None:
                assignment = next(
                    (item for item in batch if item.get("asin") == product_result.get("asin")),
                    None,
                )
            product = product_result.get("product")
            if assignment is None or not isinstance(product, dict):
                return
            if cancel_event.is_set():
                return
            product_key = str(product.get("sourceKey") or product.get("id") or "").strip()
            if not product_key:
                return
            core_payload = {
                "sourceKey": product_key,
                "productId": str(product.get("id") or product_key),
                "product": product,
            }
            envelope = {
                "version": "distributed-2",
                "agentVersion": AGENT_VERSION,
                "taskId": assignment["taskId"],
                "jobId": assignment["jobId"],
                "leaseId": assignment["leaseId"],
                "clientId": self.client_id,
                "source": assignment["source"],
                "asin": assignment["asin"],
                "completedAt": product_result.get("completedAt") or utc_iso(),
                "productChecksum": payload_checksum(product),
                **core_payload,
            }
            self.store.spool_product(
                task_id=str(assignment["taskId"]),
                product_key=product_key,
                lease_id=str(assignment["leaseId"]),
                checksum=payload_checksum(envelope),
                payload=envelope,
            )
            loop.call_soon_threadsafe(self._publish_status)

        factory = ProcessCrawler if self.crawler_factory is AmazonCrawler else self.crawler_factory
        deadline_arguments = {
            "job_deadline_at": min((str(assignment["jobDeadlineAt"]) for assignment in batch if assignment.get("jobDeadlineAt")), default=None),
            "asin_deadline_at": min((str(assignment["asinDeadlineAt"]) for assignment in batch if assignment.get("asinDeadlineAt")), default=None),
        } if factory is ProcessCrawler else {}
        worker_health_arguments = {"on_worker_failure": self._record_worker_failure} if factory is ProcessCrawler else {}
        crawler = factory(
            root=self.project_root,
            settings=settings,
            progress=progress,
            cancel_event=cancel_event,
            proxy_config_path=self.config.proxy_config_path,
            **deadline_arguments,
            **worker_health_arguments,
        )
        with self._running_crawlers_lock:
            self._running_crawlers[str(first["taskId"])] = crawler
        try:
            trace_arguments = {
                "trace_contexts": {str(assignment["asin"]): {
                    "taskId": assignment["taskId"], "leaseId": assignment["leaseId"], "agentId": self.client_id,
                    "requestId": assignment.get("requestId", assignment["taskId"]), "taskAttempt": assignment.get("taskAttempt", 1),
                    "unverifiedOfferAsins": assignment.get("unverifiedOfferAsins", []),
                    "deferredAccessAsins": assignment.get("deferredAccessAsins", []),
                    "unresolvedAccessAsins": assignment.get("unresolvedAccessAsins", []),
                } for assignment in batch},
                "on_telemetry": self._record_telemetry,
            } if isinstance(crawler, (AmazonCrawler, ProcessCrawler)) else {}
            crawler.run(
                job_id=str(first["jobId"]),
                sources=[str(assignment["url"]) for assignment in batch],
                on_input_complete=completed,
                on_product_complete=product_completed,
                write_export=False,
                **trace_arguments,
            )
        finally:
            if cancel_event.is_set():
                for assignment in batch:
                    enqueue_cancelled(assignment)
            crawler.browser_pool.close()
            with self._running_crawlers_lock:
                if self._running_crawlers.get(str(first["taskId"])) is crawler:
                    self._running_crawlers.pop(str(first["taskId"]), None)
            if self.dashboard is None:
                self._captcha_waiting = False
            loop.call_soon_threadsafe(self._publish_status)

    def _open_agent_request(self, request):
        # Cloudflare Browser Integrity rejects Python's default urllib signature
        # with error 1010. Use an explicit product identity for every Agent HTTP
        # request while keeping authentication independent from the user agent.
        request.add_header("User-Agent", f"FFP-Amazon-Crawler-Agent/{AGENT_VERSION}")
        if self.config.auth_mode == "key":
            from .client_credentials import credential_request
            if self._agent_key is None:
                raise ValueError("AGENT_NEED_REAUTH")
            if not request.full_url.startswith(self.config.server_url.rstrip("/") + "/"):
                raise ValueError("AGENT_ORIGIN_MISMATCH")
            request.add_header("Authorization", "Bearer " + self._agent_key)
            return credential_request(request)
        return open_agent_url(request, timeout=60)

    def _upload_asset(self, job_id: str, filename: str, data: bytes, assignment=None) -> None:
        safe_job_id = "".join(c for c in job_id if c.isalnum() or c in ("-", "_"))
        safe_filename = Path(filename).name
        request = urllib.request.Request(
            f"{self.config.server_url}/api/v1/pinterest-assets/{safe_job_id}/{safe_filename}",
            data=data,
            method="POST",
            headers={"Content-Type": "application/octet-stream"},
        )
        if self._agent_key and assignment:
            request.add_header("X-Task-Id", str(assignment["taskId"]))
            request.add_header("X-Lease-Id", str(assignment["leaseId"]))
        try:
            with self._open_agent_request(request):
                pass
        except Exception:
            if self.config.auth_mode == "key":
                raise
            pass

    def pinterest_browser_logged_in(self) -> bool:
        pod_server_dir = self.project_root / "src" / "modules" / "pinterest-pod" / "server"
        if pod_server_dir.is_dir() and str(pod_server_dir) not in sys.path:
            sys.path.insert(0, str(pod_server_dir))
        try:
            import pinterest_pod_bridge as pod_bridge

            profile_dir = pod_server_dir / "pinterest" / ".pinterest_browser_profile"
            return bool(pod_bridge.check_browser_profile_logged_in(profile_dir))
        except Exception:
            return False

    def _agent_capabilities(self) -> dict[str, Any]:
        return {
            "amazon": True,
            "etsy": True,
            "pinterest": True,
            "pinterestBrowserLoggedIn": self.pinterest_browser_logged_in(),
            "durablePendingPurgeV1": True,
            "preaureumProfilesV1": True,
            "durableRestartV1": True,
            "pauseReleaseV1": True,
        }

    def _fetch_etsy_baseline(self, assignment: dict[str, Any]) -> dict[str, Any]:
        task_id = urllib.parse.quote(str(assignment["taskId"]), safe="")
        lease_id = str(assignment["leaseId"])
        body_bytes = json.dumps(
            {"clientId": self.client_id, "leaseId": lease_id},
            ensure_ascii=False,
        ).encode("utf-8")
        request = urllib.request.Request(
            f"{self.config.server_url.rstrip('/')}/api/v1/worker/tasks/{task_id}/etsy-baseline",
            data=body_bytes,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "X-Client-Id": self.client_id,
                "X-Lease-Id": lease_id,
            },
        )
        try:
            with self._open_agent_request(request) as response:
                raw = response.read().decode("utf-8", errors="replace")
                parsed = json.loads(raw) if raw else {}
                if not isinstance(parsed, dict) or not isinstance(parsed.get("apiProduct"), dict):
                    raise RuntimeError("Server trả về dữ liệu Etsy baseline không hợp lệ.")
                return parsed
        except urllib.error.HTTPError as exc:
            raw_err = ""
            try:
                raw_err = exc.read().decode("utf-8", errors="replace")
            except Exception:
                raw_err = ""
            detail: Any = None
            try:
                parsed_err = json.loads(raw_err) if raw_err else {}
                if isinstance(parsed_err, dict):
                    detail = parsed_err.get("detail", parsed_err)
            except Exception:
                detail = raw_err[:500]
            retry_after_header = exc.headers.get("Retry-After") if exc.headers else None
            error_code = "ETSY_BASELINE_FAILED"
            message = f"Không đọc được Etsy API từ Server (HTTP {exc.code})."
            retryable = exc.code in {429, 500, 502, 503, 504}
            retry_after_seconds: float | None = None
            if isinstance(detail, dict):
                error_code = str(detail.get("code") or error_code)
                message = str(detail.get("message") or detail.get("detail") or message)
                if "retryable" in detail:
                    retryable = bool(detail.get("retryable"))
                if detail.get("retryAfterSeconds") is not None:
                    try:
                        retry_after_seconds = max(1.0, float(detail["retryAfterSeconds"]))
                    except (TypeError, ValueError):
                        retry_after_seconds = None
            elif isinstance(detail, str) and detail.strip():
                message = detail.strip()
            if retry_after_seconds is None and retry_after_header:
                try:
                    retry_after_seconds = max(1.0, float(retry_after_header))
                except (TypeError, ValueError):
                    retry_after_seconds = None
            error_obj = RuntimeError(message)
            setattr(
                error_obj,
                "task_error",
                {
                    "errorCode": error_code,
                    "status": "http_429" if exc.code == 429 else f"http_{exc.code}",
                    "reason": error_code.lower(),
                    "message": message,
                    "retryable": retryable,
                    **({"retryAfter": retry_after_seconds} if retry_after_seconds is not None else {}),
                },
            )
            raise error_obj from exc

    def _extract_etsy_with_browser(
        self,
        canonical_url: str,
        settings: CrawlSettings,
        cancel_event: threading.Event,
        on_captcha: Callable[[str], None] | None = None,
        *,
        fixed_catalog: bool = False,
        personalization_only: bool = False,
        expect_variants: bool = False,
    ) -> dict[str, Any]:
        if self.etsy_browser_extractor is not None:
            return self.etsy_browser_extractor(canonical_url, settings, cancel_event)
        proxy_assignments, _ = resolve_proxy_assignments(
            self.project_root,
            max(1, settings.browser_profiles),
            config_path=self.config.proxy_config_path,
        )
        pool = PlaywrightPool(
            profile_root=self.project_root / ".runtime" / "etsy_browser_profiles",
            source_platform="etsy",
            profiles=max(1, min(2, settings.browser_profiles)),
            tabs_per_profile=1,
            headless=settings.headless,
            captcha_timeout=settings.captcha_timeout_seconds,
            navigation_timeout=settings.navigation_timeout_seconds,
            selector_timeout=settings.selector_timeout_seconds,
            customization_timeout=settings.customization_timeout_seconds,
            zip_code=settings.amazon_zip,
            proxy_assignments=proxy_assignments,
            on_captcha=on_captcha,
        )
        try:
            return pool.extract_etsy_listing(canonical_url, cancel_event=cancel_event, fixed_catalog=fixed_catalog,
                                             expect_variants=expect_variants, personalization_only=personalization_only)
        finally:
            pool.close()

    def _run_etsy_batch(
        self,
        batch: list[dict[str, Any]],
        cancel_event: threading.Event,
        loop: asyncio.AbstractEventLoop,
    ) -> None:
        for assignment in batch:
            started_monotonic = time.monotonic()
            task_id = str(assignment["taskId"])
            lease_id = str(assignment["leaseId"])
            listing_id = str(assignment.get("listingId") or assignment.get("sourceProductId") or "").strip()
            source_url = str(assignment.get("url") or assignment.get("source") or f"https://www.etsy.com/listing/{listing_id}")
            task_cancel_event = self.task_cancel_events.get(task_id, cancel_event)
            effective_settings = self._agent_limits().apply(dict(assignment.get("settings") or {}))
            effective_settings["profileSlug"] = "default"
            effective_settings["applyJeminisePreset"] = False
            settings = CrawlSettings.from_api(effective_settings)
            actual_settings = settings.api_dict()

            def emit_progress(phase: str, message: str, percent: int, *, variant_completed: int = 0, variant_total: int = 0) -> None:
                if task_cancel_event.is_set():
                    return
                self._captcha_waiting = phase == "captcha"
                self._update_task_activity(task_id, message, percent)
                progress_payload = {
                    "phase": phase,
                    "source": assignment.get("source") or source_url,
                    "message": message,
                    "percent": percent,
                    "items": [
                        {
                            "source": assignment.get("source") or source_url,
                            "asin": listing_id,
                            "currentAsin": listing_id,
                            "phase": phase,
                            "message": message,
                            "variantCompleted": variant_completed,
                            "variantTotal": variant_total,
                        }
                    ],
                }
                asyncio.run_coroutine_threadsafe(
                    self.outbound_queue.put(
                        {
                            "type": "progress",
                            "taskId": task_id,
                            "leaseId": lease_id,
                            "progress": progress_payload,
                        }
                    ),
                    loop,
                )
                loop.call_soon_threadsafe(self._dashboard_progress, [assignment], progress_payload)

            if task_cancel_event.is_set():
                asyncio.run_coroutine_threadsafe(
                    self.completion_queue.put({"type": "cancelled", "taskId": task_id, "leaseId": lease_id}),
                    loop,
                )
                continue

            try:
                emit_progress("product", f"Đang tải thông tin listing Etsy #{listing_id} từ API tập trung...", 20)
                baseline = self._fetch_etsy_baseline(assignment)
                if task_cancel_event.is_set():
                    asyncio.run_coroutine_threadsafe(
                        self.completion_queue.put({"type": "cancelled", "taskId": task_id, "leaseId": lease_id}),
                        loop,
                    )
                    continue

                canonical_url = str(baseline.get("canonicalUrl") or source_url)
                task_settings = assignment.get("settings") or {}
                profile = task_settings.get("etsyPriceProfile")
                fixed_catalog = profile in CATALOG_PROFILES
                catalog_only = can_use_etsy_listing_evidence(
                    baseline.get("apiProduct") or {}, profile, task_settings.get("productType") or "",
                    use_profiles=task_settings.get("useProductProfiles") is True)
                profile_catalog = uses_etsy_product_profiles(task_settings)
                if profile_catalog:
                    needs_browser = needs_listing_personalization(baseline["apiProduct"])
                else:
                    needs_browser = not catalog_only and bool(baseline.get("needsBrowserVariants") or (
                        not fixed_catalog and baseline.get("needsPriceVerification")))
                browser_payload: dict[str, Any] | None = None
                browser_error: str | None = None
                manual_intervention = False
                captcha_seen = False

                api_variants = ((baseline.get("apiProduct") or {}).get("variants") or {}).get("variants") or []
                initial_variant_count = len(api_variants) if isinstance(api_variants, list) else 0

                if needs_browser:
                    emit_progress(
                        "variant_matrix",
                        f"Đang kiểm tra form cá nhân hóa Etsy #{listing_id}..." if profile_catalog else
                        f"Đang xác minh biến thể & giá hiển thị US trên trình duyệt cho listing #{listing_id}...",
                        55,
                        variant_completed=0,
                        variant_total=initial_variant_count,
                    )

                    def handle_captcha(_url: str) -> None:
                        nonlocal captcha_seen
                        captcha_seen = True
                        emit_progress(
                            "captcha",
                            f"Trang Etsy #{listing_id} yêu cầu thao tác xác minh thủ công trên trình duyệt Agent.",
                            60,
                            variant_completed=0,
                            variant_total=initial_variant_count,
                        )

                    try:
                        browser_payload = self._extract_etsy_with_browser(
                            canonical_url,
                            settings,
                            task_cancel_event,
                            on_captcha=handle_captcha,
                            fixed_catalog=fixed_catalog,
                            personalization_only=profile_catalog,
                            expect_variants=not profile_catalog and bool(baseline.get("needsBrowserVariants")),
                        )
                    except CaptchaTimeout as exc:
                        manual_intervention = True
                        browser_error = redact(exc)
                    except InterruptedError:
                        asyncio.run_coroutine_threadsafe(
                            self.completion_queue.put({"type": "cancelled", "taskId": task_id, "leaseId": lease_id}),
                            loop,
                        )
                        continue
                    except Exception as exc:
                        browser_error = redact(exc)

                if task_cancel_event.is_set():
                    asyncio.run_coroutine_threadsafe(
                        self.completion_queue.put({"type": "cancelled", "taskId": task_id, "leaseId": lease_id}),
                        loop,
                    )
                    continue

                merged_etsy = merge_etsy_browser_verification(
                    baseline,
                    browser_payload,
                    browser_error=browser_error,
                    requires_manual_intervention=manual_intervention,
                    catalog_only=catalog_only,
                    profile_catalog=profile_catalog,
                )
                product = build_ffp_etsy_crawled_product(
                    merged_etsy, diagnostics={"captchaEncountered": captcha_seen or manual_intervention})
                remaining = [reason for reason in product["syncBlockers"]
                             if not (fixed_catalog and reason in product["etsyPriceBlockers"])]
                final_variant_count = len(product.get("variants") or [])
                summary = "dùng bảng giá của store" if profile_catalog else f"{final_variant_count} biến thể"
                product_key = str(product.get("sourceKey") or f"etsy:{listing_id}")
                completed_at = utc_iso()

                emit_progress(
                    "seo",
                    (
                        f"Đã thu thập listing #{listing_id} ({summary}); có cảnh báo cần xử lý tại Review."
                        if remaining
                        else f"Đã hoàn tất cào listing Etsy #{listing_id} ({summary}); đang bàn giao SEO Queue..."
                    ),
                    90,
                    variant_completed=final_variant_count,
                    variant_total=final_variant_count,
                )

                product_envelope = {
                    "version": "distributed-2",
                    "agentVersion": AGENT_VERSION,
                    "taskId": task_id,
                    "jobId": assignment["jobId"],
                    "leaseId": lease_id,
                    "clientId": self.client_id,
                    "source": assignment["source"],
                    "asin": "",
                    "sourcePlatform": "etsy",
                    "sourceProductId": listing_id,
                    "completedAt": completed_at,
                    "productChecksum": payload_checksum(product),
                    "sourceKey": product_key,
                    "productId": str(product.get("id") or product_key),
                    "product": product,
                }
                self.store.spool_product(
                    task_id=task_id,
                    product_key=product_key,
                    lease_id=lease_id,
                    checksum=payload_checksum(product_envelope),
                    payload=product_envelope,
                )

                duration_ms = max(0, int((time.monotonic() - started_monotonic) * 1000))
                core_result = {
                    "status": "completed",
                    "products": [product],
                    "errors": [],
                    "warnings": list(product.get("warnings") or []),
                    "durationMs": duration_ms,
                    "completedAsins": [],
                    "failedAsins": [],
                    "retryableAsins": [],
                    "nonRetryableAsins": [],
                }
                result_envelope = {
                    "version": "distributed-1",
                    "agentVersion": AGENT_VERSION,
                    "taskId": task_id,
                    "jobId": assignment["jobId"],
                    "requestId": assignment.get("requestId", task_id),
                    "leaseId": lease_id,
                    "clientId": self.client_id,
                    "source": assignment["source"],
                    "asin": "",
                    "sourcePlatform": "etsy",
                    "sourceProductId": listing_id,
                    "requestedSettingsFingerprint": assignment["settingsFingerprint"],
                    "settingsFingerprint": settings_fingerprint(actual_settings),
                    "settings": actual_settings,
                    "completedAt": completed_at,
                    "resultChecksum": payload_checksum(core_result),
                    **core_result,
                }
                self.store.spool_result(
                    task_id=task_id,
                    lease_id=lease_id,
                    checksum=payload_checksum(result_envelope),
                    payload=result_envelope,
                )
                asyncio.run_coroutine_threadsafe(
                    self.completion_queue.put({"type": "completed", "taskId": task_id}),
                    loop,
                )
            except Exception as error:
                task_error = getattr(error, "task_error", None)
                if isinstance(task_error, dict) and task_error.get("errorCode") in {"TASK_CANCELLED", "LEASE_STALE"}:
                    asyncio.run_coroutine_threadsafe(
                        self.completion_queue.put({"type": "cancelled", "taskId": task_id, "leaseId": lease_id}),
                        loop,
                    )
                    continue
                if not isinstance(task_error, dict):
                    task_error = {
                        "errorCode": "ETSY_CRAWL_FAILED",
                        "message": f"Lỗi cào listing Etsy #{listing_id}: {redact(error)}",
                        "retryable": True,
                    }
                asyncio.run_coroutine_threadsafe(
                    self.completion_queue.put(
                        {
                            "type": "failed",
                            "taskId": task_id,
                            "leaseId": lease_id,
                            "error": task_error,
                        }
                    ),
                    loop,
                )
            finally:
                self._captcha_waiting = False
                loop.call_soon_threadsafe(self._publish_status)

    def _current_tasks_snapshot(self) -> list[dict[str, Any]]:
        active_task_ids = set(self.active)
        with self._task_activity_lock:
            for stale_task_id in set(self._task_activity) - active_task_ids:
                self._task_activity.pop(stale_task_id, None)
            activities = {task_id: dict(activity) for task_id, activity in self._task_activity.items()}
        snapshots: list[dict[str, Any]] = []
        assignments = {assignment["taskId"]: assignment for assignment in self.store.uploading_assignments()}
        assignments.update(self.active)
        for task_id, assignment in assignments.items():
            settings = assignment.get("settings") if isinstance(assignment.get("settings"), dict) else {}
            activity = activities.get(task_id, {})
            queries = settings.get("custom_queries") if isinstance(settings.get("custom_queries"), list) else []
            snapshots.append({
                "taskId": task_id,
                "jobId": str(assignment.get("jobId") or ""),
                "leaseId": str(assignment.get("leaseId") or ""),
                "channel": str(assignment.get("channel") or settings.get("channel") or "amazon"),
                "stage": str(assignment.get("action") or settings.get("stage") or "crawl"),
                "source": str(assignment.get("source") or ""),
                "niche": str(settings.get("niche") or assignment.get("source") or ""),
                "product": str(settings.get("product") or ""),
                "queryCount": len(queries),
                "message": str(activity.get("message") or (
                    "Đã cào xong; đang chờ server xác nhận kết quả."
                    if task_id not in self.active else "Đang chuẩn bị tác vụ trên Agent."
                )),
                "percent": max(0, min(100, int(activity.get("percent") or 0))),
                "updatedAt": activity.get("updatedAt"),
            })
        return snapshots

    def _update_task_activity(self, task_id: str, message: str, percent: int) -> None:
        with self._task_activity_lock:
            self._task_activity[task_id] = {
                "message": message[:500],
                "percent": max(0, min(100, int(percent))),
                "updatedAt": utc_iso(),
            }

    def _run_pinterest_batch(self, batch: list[dict[str, Any]], cancel_event: threading.Event, loop: asyncio.AbstractEventLoop) -> None:
        pod_server_dir = self.project_root / "src" / "modules" / "pinterest-pod" / "server"
        if pod_server_dir.is_dir() and str(pod_server_dir) not in sys.path:
            sys.path.insert(0, str(pod_server_dir))
        import pinterest_pod_bridge as pod_bridge

        first = batch[0]
        settings = dict(first.get("settings") or {})
        job_id = str(first.get("jobId") or "")
        task_id = str(first.get("taskId") or "")
        lease_id = str(first.get("leaseId") or "")
        cancel_event = self.task_cancel_events.get(task_id, cancel_event)

        def enqueue_cancelled() -> None:
            asyncio.run_coroutine_threadsafe(self.completion_queue.put({
                "type": "cancelled",
                "taskId": task_id,
                "leaseId": lease_id,
            }), loop)

        def enqueue_progress(msg: str, percent: int = 50) -> None:
            if cancel_event.is_set():
                return
            self._update_task_activity(task_id, msg, percent)
            progress_payload = {
                "phase": "pinterest",
                "message": msg,
                "percent": percent,
            }
            asyncio.run_coroutine_threadsafe(self.outbound_queue.put({
                "type": "progress",
                "taskId": task_id,
                "leaseId": lease_id,
                "progress": progress_payload,
            }), loop)
            loop.call_soon_threadsafe(self._dashboard_progress, batch, progress_payload)

        def enqueue_completed(payload: dict[str, Any]) -> None:
            if cancel_event.is_set():
                enqueue_cancelled()
                return
            core_result = {
                "status": "completed",
                "products": [],
                "errors": [],
                "warnings": [],
                "durationMs": 0,
                **payload,
            }
            envelope = {
                "version": "distributed-pinterest-1",
                "agentVersion": AGENT_VERSION,
                "taskId": task_id,
                "jobId": job_id,
                "leaseId": lease_id,
                "clientId": self.client_id,
                "source": first.get("source", ""),
                "asin": first.get("asin", ""),
                "completedAt": utc_iso(),
                "resultChecksum": payload_checksum(core_result),
                **core_result,
            }
            checksum = payload_checksum(envelope)
            self.store.spool_result(
                task_id=task_id,
                lease_id=lease_id,
                checksum=checksum,
                payload=envelope,
            )
            asyncio.run_coroutine_threadsafe(self.completion_queue.put({
                "type": "completed",
                "taskId": task_id,
            }), loop)

        def enqueue_failed(error_msg: str) -> None:
            asyncio.run_coroutine_threadsafe(self.completion_queue.put({
                "type": "failed",
                "taskId": task_id,
                "leaseId": lease_id,
                "error": {"message": error_msg, "retryable": False},
            }), loop)

        if cancel_event.is_set():
            enqueue_cancelled()
            return

        enqueue_progress("Khởi tạo Pinterest POD pipeline cục bộ...", 10)
        req_body = dict(settings)
        if "source_run_id" not in req_body:
            resolved_source = req_body.get("jobId") or req_body.get("job_id") or first.get("source")
            if resolved_source:
                req_body["source_run_id"] = str(resolved_source)
        if "workflow_stage" not in req_body:
            req_body["workflow_stage"] = req_body.get("stage") or req_body.get("action") or "crawl_and_review"

        def on_pod_progress(msg: str) -> None:
            enqueue_progress(msg, 50)

        try:
            pod_bridge._run_local_pipeline_worker(
                job_id, req_body, self.config.server_url, cancel_event, progress_callback=on_pod_progress
            )
        except Exception as exc:
            stage_check = str(settings.get("stage") or settings.get("action") or "crawl").lower()
            if stage_check == "production":
                job_data = pod_bridge.ACTIVE_JOBS.get(job_id) or pod_bridge.load_job_manifest(job_id) or {}
                run_id = job_data.get("run_id") or job_data.get("runId") or req_body.get("source_run_id") or job_id
                recovered = pod_bridge.load_standalone_run(str(run_id), self.config.server_url) if run_id else None
                if recovered and (recovered.get("deliverables") or {}).get("lifestyle_mockups"):
                    pod_bridge.ACTIVE_JOBS[job_id] = recovered
                elif cancel_event.is_set():
                    enqueue_cancelled()
                    return
                else:
                    enqueue_failed(f"Pinterest POD execution error: {exc}")
                    return
            elif cancel_event.is_set():
                enqueue_cancelled()
                return
            else:
                enqueue_failed(f"Pinterest POD execution error: {exc}")
                return

        if cancel_event.is_set():
            stage_check = str(settings.get("stage") or settings.get("action") or "crawl").lower()
            if stage_check == "production":
                job_data = pod_bridge.ACTIVE_JOBS.get(job_id) or pod_bridge.load_job_manifest(job_id) or {}
                run_id = job_data.get("run_id") or job_data.get("runId") or req_body.get("source_run_id") or job_id
                recovered = pod_bridge.load_standalone_run(str(run_id), self.config.server_url) if run_id else None
                if recovered and (recovered.get("deliverables") or {}).get("lifestyle_mockups"):
                    pod_bridge.ACTIVE_JOBS[job_id] = recovered
                else:
                    enqueue_cancelled()
                    return
            else:
                enqueue_cancelled()
                return

        job_data = pod_bridge.ACTIVE_JOBS.get(job_id) or pod_bridge.load_job_manifest(job_id) or {}
        if str(job_data.get("status") or "").lower() == "failed":
            err_msg = job_data.get("error") or job_data.get("message") or "Pinterest POD local pipeline execution failed."
            enqueue_failed(str(err_msg))
            return

        stage = str(settings.get("stage") or settings.get("action") or "crawl").lower()

        if stage in {"crawl", "crawl_and_review"}:
            raw_cands = job_data.get("candidates") or []
            candidates = []
            for c in raw_cands:
                item = c.to_dict() if hasattr(c, "to_dict") else dict(c)
                candidates.append(item)
            rejected = job_data.get("rejected_candidates") or []
            logs = job_data.get("logs") or []
            enqueue_completed({
                "candidates": candidates,
                "rejected_candidates": rejected,
                "total_candidates": len(candidates),
                "logs": logs,
            })
        else:
            deliverables = job_data.get("deliverables") or {}
            metrics = job_data.get("summaryMetrics") or job_data.get("summary_metrics") or {}
            logs = job_data.get("logs") or []

            has_mockups = bool(
                deliverables.get("lifestyle_mockups")
                or deliverables.get("print_cmyk_images")
                or deliverables.get("final_png_images")
            )
            if str(job_data.get("status") or "").lower() != "completed" and not has_mockups:
                err_msg = job_data.get("error") or "Không tạo được ảnh thành phẩm cho tác vụ này (deliverables trống)."
                enqueue_failed(str(err_msg))
                return

            run_id = job_data.get("run_id") or job_data.get("runId") or req_body.get("source_run_id") or job_id
            run_dir = pod_bridge.resolve_run_dir(run_id)
            if run_dir and run_dir.is_dir():
                for subfolder in (
                    "lifestyle_mockups",
                    "product_cutouts_white",
                    "rendered_products",
                    "product_cutouts",
                    "final_png_images",
                    "final_print",
                ):
                    sub_dir = run_dir / subfolder
                    if sub_dir.is_dir():
                        for img_file in sub_dir.glob("*.*"):
                            if img_file.is_file() and img_file.stat().st_size <= 10 * 1024 * 1024:
                                file_bytes = img_file.read_bytes()
                                if run_id:
                                    try:
                                        self._upload_asset(str(run_id), img_file.name, file_bytes, first)
                                    except Exception:
                                        if self.config.auth_mode == "key":
                                            enqueue_failed("Authenticated asset upload failed; local files retained.")
                                            return
                                        pass
                                if job_id and str(job_id) != str(run_id):
                                    try:
                                        self._upload_asset(str(job_id), img_file.name, file_bytes, first)
                                    except Exception:
                                        if self.config.auth_mode == "key":
                                            enqueue_failed("Authenticated asset upload failed; local files retained.")
                                            return
                                        pass

            enqueue_completed({
                "deliverables": deliverables,
                "summaryMetrics": metrics,
                "summary_metrics": metrics,
                "logs": logs,
            })

    async def _completion_loop(self) -> None:
        while True:
            completion = await self.completion_queue.get()
            task_id = str(completion["taskId"])
            lease_id = str(completion.get("leaseId") or "")
            if (
                completion["type"] == "failed"
                and self.store.has_uploadable_products(task_id, lease_id)
            ):
                # A streamed product belongs to the current lease. Closing the
                # lease first turns an otherwise valid upload into HTTP 409.
                await asyncio.sleep(0.1)
                await self.completion_queue.put(completion)
                continue
            with self._pause_release_lock:
                pause_release = self._pause_releases.get((task_id, lease_id))
            assignment = self.active.pop(task_id, None)
            if assignment is not None:
                self._dashboard_update("finish", assignment, str(completion["type"]), completion.get("error"))
            if pause_release is not None:
                if bool(pause_release.get("acknowledged")):
                    with self._pause_release_lock:
                        self._pause_releases.pop((task_id, lease_id), None)
            elif completion["type"] == "failed" and assignment is not None:
                await self.outbound_queue.put({
                    "type": "task_failed", "taskId": task_id,
                    "leaseId": completion["leaseId"], "error": completion["error"],
                })
                self.store.complete_lease(task_id)
            elif completion["type"] == "cancelled":
                self.store.discard_task(task_id)
                await self.outbound_queue.put({
                    "type": "cancel_ack",
                    "taskId": task_id,
                    "leaseId": completion["leaseId"],
                })
            await self.outbound_queue.put({"type": "ready", "availableSlots": self._available_slots()})
            self._publish_status()

    async def _upload_loop(self) -> None:
        while True:
            upload_failed = False
            retry_delay = 1
            pending_products = self.store.pending_products()
            # Bound concurrency independently from crawler slots. A slow HTTP
            # request must not prevent other durable products from reaching us.
            upload_slots = asyncio.Semaphore(3)
            product_delays = await asyncio.gather(*(
                self._deliver_product(product, upload_slots) for product in pending_products
            ))
            if any(product_delays):
                upload_failed = True
                retry_delay = max(retry_delay, *product_delays)
            pending = self.store.pending_results()
            if not pending:
                self._uploads_checked.set()
                self._publish_status()
                await asyncio.sleep(retry_delay if upload_failed else 1)
                continue
            eligible = [result for result in pending
                        if self.store.is_upload_pending(result["resultId"])
                        and not self.store.has_pending_products(result["taskId"], result["leaseId"])]
            batches: list[list[dict[str, Any]]] = []
            current_batch: list[dict[str, Any]] = []
            current_bytes = 0
            for result in eligible:
                item_size = len(json.dumps(result["payload"], ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
                # Leave room for envelopes and stay below the server's decompressed 50 MiB cap.
                if current_batch and (len(current_batch) >= 10 or current_bytes + item_size > 45 * 1024 * 1024):
                    batches.append(current_batch)
                    current_batch, current_bytes = [], 0
                current_batch.append(result)
                current_bytes += item_size
            if current_batch:
                batches.append(current_batch)

            for batch in batches:
                try:
                    for result in batch:
                        self._dashboard_update("delivery", str(result["taskId"]), str(result["leaseId"]), "uploading")
                    if len(batch) == 1:
                        single_receipt = await asyncio.to_thread(self._upload_result, batch[0])
                        receipts = [{"taskId": batch[0]["taskId"], "leaseId": batch[0]["leaseId"], **single_receipt}]
                    else:
                        receipts = await asyncio.to_thread(self._upload_result_batch, batch)
                    receipt_by_identity = {
                        (str(receipt.get("taskId") or ""), str(receipt.get("leaseId") or "")): receipt
                        for receipt in receipts
                    }
                    for result in batch:
                        try:
                            receipt = receipt_by_identity.get((str(result["taskId"]), str(result["leaseId"])))
                            if receipt is None:
                                raise ValueError("Batch response omitted a result receipt")
                            self._validate_upload_receipt(result, receipt)
                            self._dashboard_update("delivery", str(result["taskId"]), str(result["leaseId"]),
                                                   "sent", receipt.get("linkProgress", ""))
                            self.store.acknowledge_result(result["resultId"])
                            if self.active.get(result["taskId"], {}).get("leaseId") == result["leaseId"]:
                                self.active.pop(result["taskId"], None)
                            await self.outbound_queue.put({"type": "ready", "availableSlots": self._available_slots()})
                        except Exception as error:
                            was_quarantined = self._quarantine_rejected_upload(result, error)
                            self._dashboard_update(
                                "delivery",
                                str(result["taskId"]),
                                str(result["leaseId"]),
                                "quarantined" if was_quarantined else "retry",
                            )
                            self.store.result_failed(result["resultId"], redact(error))
                            upload_failed = True
                            retry_delay = max(retry_delay, min(30, 2 ** min(int(result.get("attempts", 0)), 5)))
                except Exception as error:
                    for result in batch:
                        was_quarantined = self._quarantine_rejected_upload(result, error)
                        self._dashboard_update(
                            "delivery",
                            str(result["taskId"]),
                            str(result["leaseId"]),
                            "quarantined" if was_quarantined else "retry",
                        )
                        self.store.result_failed(result["resultId"], redact(error))
                        upload_failed = True
                        retry_delay = max(retry_delay, min(30, 2 ** min(int(result.get("attempts", 0)), 5)))
            self._publish_status()
            self._uploads_checked.set()
            await asyncio.sleep(retry_delay if upload_failed else 1)

    async def _deliver_product(self, product: dict[str, Any], slots: asyncio.Semaphore) -> int:
        async with slots:
            if not self.store.is_upload_pending(product["resultId"]):
                return 0
            try:
                response = await asyncio.to_thread(self._upload_product, product)
                self._validate_upload_receipt(product, response)
                self.store.acknowledge_product(product["resultId"])
                return 0
            except Exception as error:
                was_quarantined = self._quarantine_rejected_upload(product, error)
                self._dashboard_update("delivery", str(product["taskId"]), str(product["leaseId"]),
                                       "quarantined" if was_quarantined else "retry")
                self.store.product_failed(product["resultId"], redact(error))
                return min(30, 2 ** min(int(product.get("attempts", 0)), 5))

    def _quarantine_rejected_upload(self, upload: dict[str, Any], error: Exception) -> bool:
        if isinstance(error, urllib.error.HTTPError) and error.code in {404, 409}:
            # These are not successful receipts. Keep data for an operator;
            # never repeatedly publish it or infer deletion permission.
            self.store.quarantine_attempt(upload["taskId"], upload["leaseId"], f"upload_http_{error.code}")
            return True
        return False

    def _validate_upload_receipt(self, upload: dict[str, Any], response: dict[str, Any]) -> None:
        if response.get("status") in {"cancelled", "stale", "conflict", "invalid", "missing"}:
            self.store.quarantine_attempt(upload["taskId"], upload["leaseId"], f"upload_{response['status']}")
        # Local resultId selects the exact immutable row. Task 05's server
        # adapter identifies that upload by attempt and canonical product key.
        is_product = "productKey" in upload
        source_key = product_source_key(upload["payload"]["product"]) if is_product else ""
        expected = payload_checksum(["product" if is_product else "final", upload["taskId"],
                                     self.client_id, upload["leaseId"], source_key])
        if (response.get("status") not in {"accepted", "duplicate"}
                or response.get("receiptId") != expected
                or response.get("checksum") != payload_checksum(upload["payload"])):
            raise ValueError("Upload response lacks a matching durable receipt")

    def _upload_product(self, product: dict[str, Any]) -> dict[str, Any]:
        body = gzip.compress(json.dumps(product["payload"], ensure_ascii=False).encode("utf-8"))
        product_key = urllib.parse.quote(str(product["productKey"]), safe="")
        request = urllib.request.Request(
            f"{self.config.server_url}/api/v1/worker/tasks/{product['taskId']}/products/{product_key}",
            data=body,
            method="PUT",
            headers={
                "Content-Type": "application/json",
                "Content-Encoding": "gzip",
                "X-Client-Id": self.client_id,
                "X-Lease-Id": product["leaseId"],
                "X-Result-Checksum": product["checksum"],
            },
        )
        with self._open_agent_request(request) as response:
            return json.loads(response.read().decode("utf-8"))

    def _upload_result(self, result: dict[str, Any]) -> dict[str, Any]:
        raw = json.dumps(result["payload"], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        request = urllib.request.Request(
            f"{self.config.server_url}/api/v1/worker/tasks/{result['taskId']}/result",
            data=gzip.compress(raw),
            method="PUT",
            headers={
                "Content-Type": "application/json", "Content-Encoding": "gzip",
                "X-Client-Id": self.client_id, "X-Lease-Id": result["leaseId"],
                "X-Result-Checksum": result["checksum"],
            },
        )
        with self._open_agent_request(request) as response:
            return json.loads(response.read())

    def _upload_result_batch(self, results: list[dict[str, Any]]) -> list[dict[str, Any]]:
        items = [{"taskId": row["taskId"], "leaseId": row["leaseId"],
                  "checksum": row["checksum"], "payload": row["payload"]} for row in results]
        raw = json.dumps({"items": items}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(raw) > 50 * 1024 * 1024:
            raise ValueError("Result batch exceeds the 50 MiB server limit")
        request = urllib.request.Request(
            f"{self.config.server_url}/api/v1/worker/results/batch",
            data=gzip.compress(raw), method="PUT",
            headers={"Content-Type": "application/json", "Content-Encoding": "gzip", "X-Client-Id": self.client_id},
        )
        with self._open_agent_request(request) as response:
            envelope = json.loads(response.read())
        receipts = envelope.get("results") if isinstance(envelope, dict) else None
        if not isinstance(receipts, list):
            raise ValueError("Batch response does not contain per-result receipts")
        return [receipt for receipt in receipts if isinstance(receipt, dict)]

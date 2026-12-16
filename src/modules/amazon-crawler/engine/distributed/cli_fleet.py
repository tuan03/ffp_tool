"""Select a Windows agent using its current local CLI checks and durable assignments."""
import re
import time
from threading import RLock

from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.orm import load_only

from .coordinator_models import ClientRecord, CrawlTask
from .global_admission_gate import GlobalAdmissionGate, GLOBAL_ADMISSION_GATE_ID
from .discovery_models import DiscoveryRun
from .machine_cli import REASONS, RUNNERS
from .seo_cli_models import SeoCliBatch


def cli_slot_count(db, agent):
    searching = select(func.count(DiscoveryRun.id)).where(DiscoveryRun.agent == agent,
        DiscoveryRun.status.in_(("running", "queued", "checking"))).scalar_subquery()
    seo = select(func.count(SeoCliBatch.id)).where(SeoCliBatch.agent == agent,
        SeoCliBatch.status.in_(("queued", "running"))).scalar_subquery()
    return db.scalar(select(searching + seo))


def _crawl_slots(agent):
    return select(func.count(CrawlTask.id)).where(CrawlTask.assigned_client_id == agent,
        CrawlTask.status.in_(("leased", "running", "cancelling"))).scalar_subquery()


def _accepting(machine, record, gate):
    return (machine["slots"] > 0 and record is not None and record.status in ("online", "busy", "degraded")
            and not machine.get("failuresExceeded")
            and record.applied_execution_state == record.desired_execution_state == "RUNNING"
            and record.global_admission_gate_state == gate.state and record.global_admission_gate_revision == gate.revision)


class CliFleet:
    def __init__(self):
        self.machines = {}
        self.lock = RLock()

    def report(self, agent, name, report, slots, accepting, ttl=60, *,
               health_state="", resource_pressure=False, failures_exceeded=False):
        if not isinstance(report, dict) or report.get("version") != 1:
            self.machines.pop(agent, None)
            return
        offered = report.get("runners")
        runners = {}
        for runner in RUNNERS:
            spec = offered.get(runner) if isinstance(offered, dict) else None
            if not isinstance(spec, dict):
                continue
            model, effort = spec.get("model"), spec.get("effort")
            if not isinstance(model, str) or (model and not re.fullmatch(r"[\w.\-:/]{1,128}", model)):
                continue
            if effort is not None and (not isinstance(effort, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,23}", effort)):
                continue
            entry = {"model": model, "effort": effort}
            for kind in ("discovery", "seo"):
                reason = spec.get(kind)
                entry[kind] = reason if isinstance(reason, str) and (reason in REASONS or (reason == "" and model)) else "CLI_PROBE_PENDING"
            runners[runner] = entry
        self.machines[agent] = {"name": name, "runners": runners, "seoDefault": report.get("seoDefault") if report.get("seoDefault") in RUNNERS else None,
                                "dual": report.get("maxSeoRunners") == 2,
                                "parallelDiscovery": bool(report.get("parallelDiscovery")),
                                "etsyDiscovery": report.get("etsyDiscovery") is True,
                                "similarDiscovery": bool(report.get("similarDiscovery")),
                                "healthState": str(health_state or ""),
                                "resourcePressure": bool(resource_pressure),
                                "failuresExceeded": bool(failures_exceeded),
                                "slots": slots if accepting else 0, "expires": time.monotonic() + ttl}

    @staticmethod
    def unavailable_reason(machine, record=None):
        if isinstance(machine, dict) and machine.get("failuresExceeded"):
            return "Máy đang gặp nhiều lỗi liên tiếp (degraded), tạm ngừng nhận việc."
        is_degraded = (
            (record is not None and getattr(record, "status", None) == "degraded")
            or (isinstance(machine, dict) and machine.get("healthState") == "degraded")
        )
        if is_degraded and isinstance(machine, dict) and machine.get("resourcePressure"):
            return "Máy đang dùng nhiều RAM/CPU do trình duyệt cào, tạm hết slot trống."
        if is_degraded:
            return "Máy đang ở trạng thái giảm tải (degraded), tạm hết slot trống."
        return "Máy đang bận hoặc tạm ngừng nhận việc."

    @staticmethod
    def _ordered_runners(machine):
        default = machine.get("seoDefault")
        candidates = [default, *RUNNERS] if default in RUNNERS else list(RUNNERS)
        ordered = []
        for runner in candidates:
            if runner in machine["runners"] and runner not in ordered:
                ordered.append(runner)
        return ordered

    @staticmethod
    def capacity_reason(db, key, machine, record, kind, runner, exclude=None):
        if record is None:
            return "Máy chưa sẵn sàng."
        dual = machine["dual"] and record.max_concurrent_inputs >= 2
        parallel_discovery = bool(machine.get("parallelDiscovery")) and record.max_concurrent_inputs >= 2
        if kind == "seo" and not dual and runner != machine["seoDefault"]:
            return "Máy chỉ nhận lô SEO bằng CLI mặc định."
        searches = db.scalars(select(DiscoveryRun.state["runner"].as_string()).where(DiscoveryRun.agent == key,
            DiscoveryRun.status.in_(("running", "queued", "checking")))).all()
        batches = db.execute(select(SeoCliBatch.id, SeoCliBatch.status, SeoCliBatch.state["runner"].as_string()).where(
            SeoCliBatch.agent == key, SeoCliBatch.active_agent.is_not(None))).all()
        others = [(status, state) for bid, status, state in batches if bid != exclude]
        if kind == "discovery":
            if searches:
                return "Máy đang xử lý tác vụ tìm ASIN."
            running_seo = [(status, other) for status, other in others if status != "paused"]
            if not parallel_discovery and any(other == runner or not dual for _, other in running_seo):
                return "CLI đang có lô SEO."
        else:
            if not parallel_discovery and any(not dual or other == runner for other in searches):
                return "CLI đang xử lý tác vụ tìm ASIN."
            if any(other == runner or not dual and (not exclude or status != "paused") for status, other in others):
                return "CLI đang có lô SEO."
        occupied = len(searches) + sum(status != "paused" for status, _ in others)
        if occupied + db.scalar(select(_crawl_slots(key))) >= record.max_concurrent_inputs:
            return "Máy đã dùng hết số tác vụ đồng thời."
        return ""

    def discovery_machines(self, db, supports):
        now = time.monotonic()
        online = {key: m for key, m in self.machines.copy().items() if m["expires"] > now}
        if not online:
            return []
        gate = db.get(GlobalAdmissionGate, GLOBAL_ADMISSION_GATE_ID)
        # Polling observes capacity without acquiring the row locks used for reservations.
        loads = {record.id: record for record in db.scalars(select(ClientRecord).options(
                     load_only(ClientRecord.id, ClientRecord.max_concurrent_inputs, ClientRecord.status,
                     ClientRecord.desired_execution_state, ClientRecord.applied_execution_state,
                     ClientRecord.global_admission_gate_state, ClientRecord.global_admission_gate_revision))
                 .where(ClientRecord.id.in_(online)))}
        choices = []
        for agent, machine in online.items():
            record = loads.get(agent)
            lanes = []
            for runner in self._ordered_runners(machine):
                spec = machine["runners"].get(runner, {})
                model, effort = spec.get("model", ""), spec.get("effort")
                if not model and not spec.get("discovery"):
                    continue
                lane_reason = REASONS.get(spec.get("discovery", "CLI_NOT_CONFIGURED"), "")
                if gate is None or gate.state != "OPEN":
                    lane_reason = "Hệ thống đang tạm ngừng giao việc."
                elif not lane_reason:
                    if not supports(agent, runner, model, effort):
                        lane_reason = "Máy chưa xác nhận cấu hình CLI cho tác vụ tìm ASIN."
                    elif not _accepting(machine, record, gate):
                        lane_reason = self.unavailable_reason(machine, record)
                    else:
                        lane_reason = self.capacity_reason(db, agent, machine, record, "discovery", runner)
                lanes.append({"runner": runner, "model": model, "effort": effort, "reason": lane_reason})
            primary = next((lane for lane in lanes if not lane["reason"]), lanes[0] if lanes else None)
            if primary is None:
                fallback_runner = machine["seoDefault"]
                spec = machine["runners"].get(fallback_runner, {})
                fallback_reason = (
                    "Hệ thống đang tạm ngừng giao việc."
                    if gate is None or gate.state != "OPEN"
                    else REASONS.get(spec.get("discovery", "CLI_NOT_CONFIGURED"), "") or "Chưa cấu hình CLI trên máy."
                )
                primary = {"runner": fallback_runner, "model": spec.get("model", ""), "effort": spec.get("effort"), "reason": fallback_reason}
            choices.append({"id": agent, "name": machine["name"], "runner": primary["runner"], "model": primary["model"],
                            "effort": primary["effort"], "reason": primary["reason"], "lanes": lanes,
                            "etsyDiscovery": bool(machine.get("etsyDiscovery")),
                            "similarDiscovery": bool(machine.get("similarDiscovery"))})
        return sorted(choices, key=lambda choice: (choice["name"].casefold(), choice["id"]))

    def choose(self, db, kind, runner=None, agent=None, expected=None, exclude=None, require_similar=False, require_etsy=False):
        machines = dict(self.machines)
        candidates = [(key, m) for key, m in machines.items() if (not agent or key == agent) and m["expires"] > time.monotonic()]
        if not candidates:
            if agent:
                raise HTTPException(409, "Máy đã chọn chưa kết nối hoặc chưa báo cấu hình CLI.")
            raise HTTPException(409, "Chưa có máy kết nối hỗ trợ cấu hình CLI. Hãy cập nhật và mở Windows Agent.")
        if require_etsy:
            candidates = [(key, m) for key, m in candidates if m.get("etsyDiscovery")]
            if not candidates:
                raise HTTPException(409, "Hãy cập nhật Windows Agent để tìm sản phẩm Etsy.")
        elif require_similar:
            candidates = [(key, m) for key, m in candidates if m.get("similarDiscovery")]
            if not candidates:
                raise HTTPException(409, "Hãy cập nhật Windows Agent để mở rộng sản phẩm tương tự từ trang Amazon.")
        gate = db.get(GlobalAdmissionGate, GLOBAL_ADMISSION_GATE_ID, with_for_update={"read": True})
        if gate is None or gate.state != "OPEN":
            raise HTTPException(409, "Hệ thống đang tạm ngừng giao việc.")
        errors = []
        for key, machine in sorted(candidates, key=lambda pair: (-pair[1]["slots"], pair[0])):
            runner_choices = [runner] if runner else (
                self._ordered_runners(machine) or [machine["seoDefault"]]
                if kind == "discovery"
                else [machine["seoDefault"]]
            )
            # Serialize all admission paths against the same persisted machine row.
            record = None
            locked_checked = False
            for cli in runner_choices:
                spec = machine["runners"].get(cli, {})
                reason = spec.get(kind, "CLI_NOT_CONFIGURED")
                label = f"{machine['name']} ({cli or 'CLI'})"
                if reason:
                    errors.append(f"{label} · {REASONS[reason]}")
                    continue
                if expected and (spec["model"], spec["effort"]) != (expected["model"], expected.get("effort")):
                    errors.append(f"{label} · Lô cần {expected['model']} {expected.get('effort') or ''}.")
                    continue
                if not locked_checked:
                    record = db.scalar(select(ClientRecord).where(ClientRecord.id == key).with_for_update(skip_locked=True))
                    locked_checked = True
                if not _accepting(machine, record, gate):
                    errors.append(f"{label} · {self.unavailable_reason(machine, record)}")
                    break
                busy = self.capacity_reason(db, key, machine, record, kind, cli, exclude)
                if busy:
                    errors.append(f"{label} · {busy}")
                    continue
                return key, {"runner": cli, "model": spec["model"], "effort": spec["effort"], "agentName": machine["name"]}
        raise HTTPException(409, " ".join(errors[:5]))

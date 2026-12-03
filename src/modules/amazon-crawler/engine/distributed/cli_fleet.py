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


def _cli_assignment(agent):
    searching = select(DiscoveryRun.id).where(DiscoveryRun.agent == agent,
        DiscoveryRun.status.in_(("running", "queued", "checking"))).exists()
    processing_seo = select(SeoCliBatch.id).where(SeoCliBatch.active_agent == agent,
        SeoCliBatch.status.in_(("queued", "running"))).exists()
    return searching | processing_seo


def has_cli_assignment(db, agent):
    return bool(db.scalar(select(_cli_assignment(agent))))


def _crawl_slots(agent):
    return select(func.count(CrawlTask.id)).where(CrawlTask.assigned_client_id == agent,
        CrawlTask.status.in_(("leased", "running", "cancelling"))).scalar_subquery()


def _accepting(machine, record, gate):
    return (machine["slots"] > 0 and record is not None and record.status in ("online", "busy")
            and record.applied_execution_state == record.desired_execution_state == "RUNNING"
            and record.global_admission_gate_state == gate.state and record.global_admission_gate_revision == gate.revision)


class CliFleet:
    def __init__(self):
        self.machines = {}
        self.lock = RLock()

    def report(self, agent, name, report, slots, accepting, ttl=60):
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
                                "slots": slots if accepting else 0, "expires": time.monotonic() + ttl}

    def discovery_machines(self, db, supports):
        now = time.monotonic()
        online = {key: m for key, m in self.machines.copy().items() if m["expires"] > now}
        if not online:
            return []
        gate = db.get(GlobalAdmissionGate, GLOBAL_ADMISSION_GATE_ID)
        # Polling observes capacity without acquiring the row locks used for reservations.
        loads = {record.id: (record, used >= record.max_concurrent_inputs or occupied)
                 for record, used, occupied in db.execute(select(
                     ClientRecord, _crawl_slots(ClientRecord.id), _cli_assignment(ClientRecord.id)
                 ).options(load_only(ClientRecord.id, ClientRecord.max_concurrent_inputs, ClientRecord.status,
                     ClientRecord.desired_execution_state, ClientRecord.applied_execution_state,
                     ClientRecord.global_admission_gate_state, ClientRecord.global_admission_gate_revision))
                 .where(ClientRecord.id.in_(online)))}
        choices = []
        for agent, machine in online.items():
            runner = machine["seoDefault"]
            spec = machine["runners"].get(runner, {})
            model, effort = spec.get("model", ""), spec.get("effort")
            reason = REASONS.get(spec.get("discovery", "CLI_NOT_CONFIGURED"), "")
            record, occupied = loads.get(agent, (None, False))
            if gate is None or gate.state != "OPEN":
                reason = "Hệ thống đang tạm ngừng giao việc."
            elif not reason:
                if not supports(agent, runner, model, effort):
                    reason = "Máy chưa xác nhận cấu hình CLI cho tác vụ tìm ASIN."
                elif not _accepting(machine, record, gate):
                    reason = "Máy bận hoặc đang tạm ngừng nhận việc."
                elif occupied:
                    reason = "Máy đang xử lý một lô khác."
            choices.append({"id": agent, "name": machine["name"], "runner": runner, "model": model,
                            "effort": effort, "reason": reason})
        return sorted(choices, key=lambda choice: (choice["name"].casefold(), choice["id"]))

    def choose(self, db, kind, runner=None, agent=None, expected=None):
        machines = dict(self.machines)
        candidates = [(key, m) for key, m in machines.items() if (not agent or key == agent) and m["expires"] > time.monotonic()]
        if not candidates:
            if agent:
                raise HTTPException(409, "Máy đã chọn chưa kết nối hoặc chưa báo cấu hình CLI.")
            raise HTTPException(409, "Chưa có máy kết nối hỗ trợ cấu hình CLI. Hãy cập nhật và mở Windows Agent.")
        gate = db.get(GlobalAdmissionGate, GLOBAL_ADMISSION_GATE_ID, with_for_update={"read": True})
        if gate is None or gate.state != "OPEN":
            raise HTTPException(409, "Hệ thống đang tạm ngừng giao việc.")
        errors = []
        for key, machine in sorted(candidates, key=lambda pair: (-pair[1]["slots"], pair[0])):
            cli = runner or machine["seoDefault"]
            spec = machine["runners"].get(cli, {})
            reason = spec.get(kind, "CLI_NOT_CONFIGURED")
            label = f"{machine['name']} ({cli or 'CLI'})"
            if reason:
                errors.append(f"{label} · {REASONS[reason]}")
                continue
            if expected and (spec["model"], spec["effort"]) != (expected["model"], expected.get("effort")):
                errors.append(f"{label} · Lô cần {expected['model']} {expected.get('effort') or ''}.")
                continue
            # Serialize all admission paths against the same persisted machine row.
            record = db.scalar(select(ClientRecord).where(ClientRecord.id == key).with_for_update(skip_locked=True))
            if not _accepting(machine, record, gate):
                errors.append(f"{label} · Máy bận hoặc đang tạm ngừng nhận việc.")
                continue
            crawl_slots = db.scalar(select(_crawl_slots(key)))
            if crawl_slots >= record.max_concurrent_inputs or has_cli_assignment(db, key):
                errors.append(f"{label} · Máy đang xử lý một lô khác.")
                continue
            return key, {"runner": cli, "model": spec["model"], "effort": spec["effort"], "agentName": machine["name"]}
        raise HTTPException(409, " ".join(errors[:5]))

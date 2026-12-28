"""One local, explicitly queued batch. No HTTP listener or access to the user's Chrome profile."""

import argparse
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src/modules/amazon-crawler"))

from engine.distributed.sales_chrome import batch_ids, evaluate_sample
from engine.distributed.sales_export_audit import audit_export

HOST = "com.ffp.amazon_sales_pilot"
ORIGIN = "chrome-extension://gloaimcgedpdhcpddobcklpjeoapgjdi/"
FOLDER = Path(os.environ.get("LOCALAPPDATA", ROOT / ".runtime")) / "FFP" / "SalesPilot"
REGISTRY = "Software\\Google\\Chrome\\NativeMessagingHosts\\" + HOST


def save(path, data):
    temporary = path.with_suffix("." + uuid.uuid4().hex + ".tmp")
    temporary.write_text(json.dumps(data), encoding="utf-8")
    temporary.replace(path)


def install(remove=False):
    import winreg
    manifest = FOLDER / "host.json"
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, REGISTRY) as key:
            if Path(winreg.QueryValueEx(key, "")[0]) != manifest:
                raise RuntimeError("A different pilot installation is already registered.")
    except FileNotFoundError:
        if remove:
            return
    if remove:
        winreg.DeleteKey(winreg.HKEY_CURRENT_USER, REGISTRY)
        for name in ("host.json", "host.cmd", "pending.json"):
            (FOLDER / name).unlink(missing_ok=True)
        return
    launcher = FOLDER / "host.cmd"
    launcher.write_text(
        f'@echo off\n"{sys.executable}" -I -B "{Path(__file__).resolve()}" "%~1"\n', encoding="utf-8"
    )
    save(manifest, {"name": HOST, "type": "stdio", "description": "FFP local sales pilot",
                    "path": str(launcher), "allowed_origins": [ORIGIN]})
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, REGISTRY) as key:
        winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(manifest))


def receive():
    size = struct.unpack("<I", sys.stdin.buffer.read(4))[0]
    if size > 32768:
        raise ValueError("Message too large")
    frame = json.loads(sys.stdin.buffer.read(size))
    if not isinstance(frame, dict):
        raise ValueError("Invalid frame")
    return frame


def send(frame):
    payload = json.dumps(frame).encode()
    sys.stdout.buffer.write(struct.pack("<I", len(payload)) + payload)
    sys.stdout.buffer.flush()


def serve():
    if os.name == "nt":
        import msvcrt
        for stream in (sys.stdin, sys.stdout):
            msvcrt.setmode(stream.fileno(), os.O_BINARY)
    if receive() != {"type": "ready"}:
        return
    pending = FOLDER / "pending.json"
    if not pending.exists():
        send({"type": "idle"})
        return
    job = json.loads(pending.read_text(encoding="utf-8"))
    samples = batch_ids(job["samples"])
    if not 0 <= time.time() - job["queued"] < 1800:
        send({"type": "idle"})
        return
    output = FOLDER / (str(uuid.UUID(job["id"])) + ".json")
    # Claim once, even if two windows are open or the extension is reloaded.
    with output.open("x", encoding="utf-8") as out:
        json.dump({"status": "started"}, out)
    pending.unlink(missing_ok=True)
    send({"type": "batch", "samples": samples})
    rows = []
    for index, asin in enumerate(samples):
        frame = receive()
        if frame == {"type": "stop"}:
            save(output, {"status": "stopped", "rows": rows})
            return
        sample = frame.get("sample")
        if not isinstance(sample, dict) or frame.get("index") != index:
            raise ValueError("Unexpected sample")
        row = {"asin": asin, **evaluate_sample(asin, sample), "xray": sample.get("xray") is True}
        rows.append(row)
        blocked = row["status"] in ("USER_CHECK", "AUTH_REQUIRED", "CHROME_CLOSED")
        status = "paused" if blocked else "done" if len(rows) == len(samples) else "running"
        save(output, {"status": status, "rows": rows})
        send({"type": "row", "row": row, "status": status})
        if blocked:
            return


def pilot_summaries(job_id, family):
    output = FOLDER / (str(uuid.UUID(job_id)) + ".json")
    job = json.loads(output.read_text(encoding="utf-8"))
    if job.get("status") != "done":
        raise ValueError("Cần một lô thử đã hoàn thành.")
    summaries = {row["asin"]: row["metrics"].get("summaryUnits") for row in job["rows"]}
    if family is not None and family not in summaries:
        raise ValueError("ASIN không thuộc lô thử đã chọn.")
    return summaries


def audit_batch(job_id, report_path, *, family=None):
    report = Path(report_path)
    if report.is_symlink() or not report.is_file() or report.suffix.lower() not in (".csv", ".xlsx"):
        raise ValueError("Hãy chọn file CSV hoặc XLSX trên máy.")
    if report.stat().st_size > 12 * 1024 * 1024:
        raise ValueError("File báo cáo vượt quá 12 MB.")
    summaries = pilot_summaries(job_id, family)
    samples = [family] if family else list(summaries)
    return audit_export(report.read_bytes(), report.suffix[1:].lower(), samples, summaries, expand=bool(family))


def export_with_windows(asin, profile, folder):
    if os.name != "nt":
        raise ValueError("WINDOWS_REQUIRED")
    driver = Path(__file__).with_name("export-xray.ps1")
    try:
        run = subprocess.run(
            ["pwsh.exe", "-NoProfile", "-NonInteractive", "-File", str(driver),
             "-Asin", asin, "-ProfileName", profile, "-Downloads", str(folder)],
            capture_output=True, timeout=110, creationflags=subprocess.CREATE_NO_WINDOW,
        )
    except subprocess.TimeoutExpired as exc:
        raise ValueError("XRAY_TIMEOUT") from exc
    except OSError as exc:
        raise ValueError("POWERSHELL_7_REQUIRED") from exc
    if run.returncode:
        reason = run.stdout.decode("ascii", errors="ignore").strip()
        raise ValueError(reason if re.fullmatch("[A-Z_]{3,60}", reason) else "WINDOWS_UI_FAILED")


def collect_xray(job_id, asin, profile, folder):
    batch_ids([asin])
    pilot_summaries(job_id, asin)
    if not profile or not re.fullmatch(r"[\w .()@-]{1,64}", profile) or profile.startswith("-"):
        raise ValueError("PROFILE_REQUIRED")
    if not folder.is_dir():
        raise ValueError("DOWNLOADS_MISSING")

    def reports():
        return {f for f in folder.glob("Helium_10_Xray_*.csv") if f.is_file() and not f.is_symlink()}

    # Lock the physical desktop, not just a batch. Closing releases the lock even on a crash.
    with (FOLDER / "xray.lock").open("a+b") as lock:
        try:
            if os.name == "nt":
                import msvcrt
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise ValueError("XRAY_BUSY") from exc
        before = reports()
        export_with_windows(asin, profile, folder)
        fresh = reports() - before
    if not fresh:
        raise ValueError("NO_NEW_EXPORT")
    if len(fresh) != 1:
        raise ValueError("AMBIGUOUS_EXPORT")
    return audit_batch(job_id, fresh.pop(), family=asin)


def main():
    if sys.argv[1:2] == [ORIGIN]:
        try:
            serve()
        except (ValueError, OSError, struct.error, KeyError, TypeError):
            send({"type": "error"})
        return
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["install", "remove", "queue", "status", "cancel", "audit", "xray"])
    parser.add_argument("samples", nargs="*")
    parser.add_argument("--family", metavar="ASIN", help="Inspect one display group in a single Xray export")
    parser.add_argument("--profile", help="Chrome profile name shown in the FFP pilot window")
    args = parser.parse_args()
    if args.family is not None and args.action != "audit":
        parser.error("--family requires audit")
    FOLDER.mkdir(parents=True, exist_ok=True)
    pending = FOLDER / "pending.json"
    if args.action == "xray":
        if len(args.samples) != 2 or not args.profile:
            parser.error("xray <batch-id> <asin> --profile <name>")
        try:
            report = collect_xray(*args.samples, args.profile, Path.home() / "Downloads")
            print(json.dumps(report, indent=2))
        except (OSError, KeyError, TypeError, ValueError) as exc:
            parser.error(str(exc) if isinstance(exc, ValueError) else "Không đọc được lô hoặc báo cáo.")
    elif args.action == "audit":
        if len(args.samples) != 2:
            parser.error("audit <batch-id> <report.csv|report.xlsx>")
        try:
            print(json.dumps(audit_batch(*args.samples, family=args.family), indent=2))
        except (OSError, KeyError, TypeError, ValueError) as exc:
            parser.error(str(exc) if isinstance(exc, ValueError) else "Không đọc được lô hoặc báo cáo.")
    elif args.action in ("install", "remove"):
        install(args.action == "remove")
    elif args.action == "queue":
        if pending.exists() and time.time() - pending.stat().st_mtime < 1800:
            raise SystemExit("A pilot is pending. Cancel that request before replacing it.")
        job = {"samples": batch_ids(args.samples), "queued": time.time(), "id": str(uuid.uuid4())}
        save(pending, job)
        print(job["id"])
    elif args.action == "cancel":
        pending.unlink(missing_ok=True)
    else:
        files = sorted(FOLDER.glob("????????-????-????-????-????????????.json"), key=lambda p: p.stat().st_mtime)
        if pending.exists():
            print("expired" if time.time() - pending.stat().st_mtime >= 1800 else "pending")
        else:
            print(files[-1].read_text() if files else "idle")


if __name__ == "__main__":
    main()

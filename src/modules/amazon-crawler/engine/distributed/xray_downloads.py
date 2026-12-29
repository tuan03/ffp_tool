"""Resolve the local Chrome download directory and verify Xray reports."""
import ctypes
import json
import os
from pathlib import Path
import re
from uuid import UUID

from .sales_export_audit import audit_export

MAX_REPORT_BYTES = 12 * 1024 * 1024
DOWNLOAD_PAUSES = {"XRAY_DOWNLOAD_PENDING", "XRAY_AMBIGUOUS", "XRAY_INVALID_REPORT", "XRAY_SAVE_INCOMPLETE"}


def file_stamp(path):
    info = path.stat()
    return info.st_size, info.st_mtime_ns, info.st_ctime_ns


def report_snapshot(folders):
    reports = {}
    for folder in folders:
        try:
            # On Windows scandir includes timestamps without a second lookup per file.
            with os.scandir(folder) as entries:
                for entry in entries:
                    name = entry.name.lower()
                    if not name.startswith("helium_10_xray_") or not name.endswith((".csv", ".csv.crdownload")):
                        continue
                    try:
                        if entry.is_file(follow_symlinks=False):
                            reports[folder / entry.name] = file_stamp(entry)
                    except OSError:
                        continue  # Chrome can rename a temporary file mid-scan.
        except OSError as exc:
            # A failed baseline must never make pre-existing reports look new.
            raise ValueError("CHECK_SAVE_DIALOG") from exc
    return reports


def usable_folder(folder: Path) -> bool:
    return folder.is_dir() and os.access(folder, os.R_OK | os.W_OK)


def windows_downloads() -> Path:
    if os.name == "nt":
        # Windows allows Downloads to be relocated independently of the home directory.
        folder_id = ctypes.create_string_buffer(UUID("374de290-123f-4565-9164-39c4925e467b").bytes_le)
        path = ctypes.c_wchar_p()
        try:
            get_path = ctypes.windll.shell32.SHGetKnownFolderPath
            get_path.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_wchar_p)]
            get_path.restype = ctypes.c_long
            if get_path(folder_id, 0, None, ctypes.byref(path)) == 0 and path.value:
                return Path(path.value)
        except (AttributeError, OSError):
            pass
        finally:
            if path:
                ctypes.windll.ole32.CoTaskMemFree(path)
    return Path.home() / "Downloads"


def chrome_downloads(profile_id: str) -> Path:
    root = os.environ.get("LOCALAPPDATA")
    if root and re.fullmatch(r"Default|Profile [0-9]{1,6}", profile_id):
        prefs = Path(root) / "Google/Chrome/User Data" / profile_id / "Preferences"
        try:
            value = json.loads(prefs.read_text(encoding="utf-8-sig")).get("download", {}).get("default_directory")
            if isinstance(value, str) and "\0" not in value and Path(value).is_absolute():
                return Path(value)
        except (AttributeError, OSError, ValueError):
            pass
    return windows_downloads()


def read_report(path: Path, asin: str) -> bytes:
    if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= MAX_REPORT_BYTES:
        raise ValueError("CHECK_SAVE_DIALOG")
    with path.open("rb") as stream:
        raw = stream.read(MAX_REPORT_BYTES + 1)
    # Require one organic Display Order group containing the requested ASIN.
    audit_export(raw, "csv", [asin], expand=True)
    return raw

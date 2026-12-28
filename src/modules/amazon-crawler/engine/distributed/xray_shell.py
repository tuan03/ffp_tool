"""PowerShell hosts for the Windows Xray driver shared by the Agent and desktop pilot."""

from collections.abc import Iterator
import os
from pathlib import Path
import shutil
import subprocess


def _installed(root: str, relative: str) -> str | None:
    directory = os.environ.get(root)
    if not directory:
        return None
    executable = Path(directory) / relative
    return str(executable) if executable.is_file() else None


def driver_commands(script: Path, arguments: list[str]) -> Iterator[list[str]]:
    if not script.is_file():
        raise ValueError("XRAY_SCRIPT_MISSING")
    preferred = shutil.which("pwsh.exe") or _installed("ProgramFiles", "PowerShell/7/pwsh.exe")
    inbox = _installed("SystemRoot", "System32/WindowsPowerShell/v1.0/powershell.exe") or shutil.which("powershell.exe")
    for shell in (preferred, inbox):
        if shell:
            yield [shell, "-NoProfile", "-NonInteractive", "-File", str(script), *arguments]


def run_driver(script: Path, arguments: list[str], *, timeout: int) -> subprocess.CompletedProcess:
    for command in driver_commands(script, arguments):
        try:
            return subprocess.run(command, timeout=timeout, capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
        except (FileNotFoundError, PermissionError):
            # An existing process may already have consumed an Xray search. Never retry its exit or timeout.
            continue
    raise ValueError("POWERSHELL_UNAVAILABLE")

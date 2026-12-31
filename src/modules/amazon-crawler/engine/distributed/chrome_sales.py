"""Single-use, killable UIA driver. The child owns COM objects and the desktop lock."""
import asyncio
from contextlib import suppress
from dataclasses import dataclass, field
import multiprocessing
import re
import time

from .chrome_uia import Chrome, DriverError, browser_lock


@dataclass
class DriverResult:
    code: str
    stats: dict | None = None
    report: str = ""
    steps: list[str] = field(default_factory=list)


def _perform(provider, profile, target, multiple, destination, secondary, send):
    from .chrome_heyetsy import read_etsy
    from .chrome_xray import export_xray, helium_status

    def step(name):
        send(("step", name))

    def captcha(waiting):
        send(("captcha", waiting))

    with browser_lock():
        chrome = Chrome(profile, step)
        if provider == "heyetsy":
            stats = read_etsy(chrome, target, captcha, step)
            return DriverResult("READY", stats=stats)
        status = helium_status(chrome)
        if not target:
            return DriverResult(status)
        report = export_xray(chrome, target, multiple, destination, captcha, secondary=secondary, step=step)
        return DriverResult("EXPORTED", report=report)


def _worker(channel, *args):
    with channel:
        try:
            result = _perform(*args, channel.send)
        except DriverError as exc:
            result = DriverResult(str(exc))
        except ImportError:
            result = DriverResult("UIA_MISSING")
        except Exception as exc:
            # Never send exception text, URLs, profile names or document contents to the UI.
            denied = isinstance(exc, PermissionError) or getattr(exc, "hresult", 0) == -2147024891
            result = DriverResult("ACCESS_DENIED" if denied else "CHROME_ACCESS")
        channel.send(("result", result))


def spawn_driver(*args):
    ctx = multiprocessing.get_context("spawn")
    receive, send = ctx.Pipe(duplex=False)
    process = ctx.Process(target=_worker, args=(send, *args), daemon=True)
    try:
        process.start()
    except BaseException:
        receive.close()
        raise
    finally:
        send.close()
    return process, receive


async def run_sales(provider, profile, target="", *, multiple=False, destination=None, secondary=None,
                    on_captcha=None, timeout=125):
    if provider not in ("xray", "heyetsy") or (target and not re.fullmatch(
            r"[0-9]{6,20}" if provider == "heyetsy" else r"[A-Z0-9]{10}", target)):
        raise ValueError("WORKER_ERROR")
    steps = []
    waiting = None
    completed = False
    try:
        process, channel = spawn_driver(provider, profile, target, multiple, destination, secondary)
    except (OSError, RuntimeError):
        return DriverResult("DRIVER_START")
    try:
        deadline = time.monotonic() + timeout
        while time.monotonic() < (waiting + 190 if waiting else deadline):
            if not channel.poll():
                if not process.is_alive() and not channel.poll():
                    break
                await asyncio.sleep(0.05)
                continue
            kind, value = channel.recv()
            if kind == "step":
                steps.append(value)
            elif kind == "result":
                value.steps = steps
                completed = True
                return value
            elif kind == "captcha" and bool(waiting) != value:
                if value:
                    waiting = time.monotonic()
                else:
                    deadline += time.monotonic() - waiting
                    waiting = None
                if on_captcha:
                    on_captcha(value)
        else:
            return DriverResult("USER_CHECK" if waiting else "TIMEOUT", steps=steps)
    except (OSError, EOFError):
        pass
    finally:
        channel.close()
        if completed:
            process.join(0.1)
        if process.is_alive():
            process.terminate()
        process.join(1)
        with suppress(ValueError):
            process.close()
    return DriverResult("CHROME_ACCESS" if steps else "DRIVER_START", steps=steps)


def check_browser(provider, profile):
    try:
        return asyncio.run(run_sales(provider, profile, timeout=15))
    except Exception:
        return DriverResult("DRIVER_START")

"""Concurrent persistent Playwright pool with CAPTCHA and context recovery."""

from __future__ import annotations

from .observability import mark_captcha, observe_attempt, observed_stage, redact, trace_fields, trace_scope

import asyncio
import concurrent.futures
import json
import sys
import threading
import time
from pathlib import Path
from typing import Any, Awaitable, Callable, TypeVar
from urllib.parse import urlsplit

from bs4 import BeautifulSoup

from .amazon_customization_entry import ACTION_LABEL, BUY_BOX_IDS, RenderedCustomizationEntry, customization_form_url, has_standard_purchase, offer_customization_entry
from .amazon_locale import USER_AGENT, force_us_profile_url, html_is_location_blocked, playwright_us_cookies
from .proxy_profiles import ProxyAssignment
from .retry_policy import FetchFailure, captcha_skip_failure, html_is_captcha, parser_failure, response_failure, retry_delay
from .timeouts import CrawlTimeout, async_bounded_method, await_stage, check_deadline, remaining_seconds, timeout_scope, transport_context


class PlaywrightUnavailable(RuntimeError):
    pass


class CaptchaTimeout(RuntimeError):
    pass


def _has_button_only_continue_challenge(html: str) -> bool:
    form = BeautifulSoup(html, "html.parser").select_one('form[action="/errors_page/validateCaptcha"]')
    if form is None:
        return False
    button = form.select_one('button[type="submit"]')
    return bool(
        button is not None
        and button.get_text(" ", strip=True).casefold() == "continue shopping"
        and not form.select("input:not([type='hidden']), textarea, select, img")
    )


def start_with_playwright_event_loop(start: Callable[[], Any]) -> Any:
    """Retain the sync startup compatibility helper used by older integrations."""
    if sys.platform != "win32":
        return start()
    selector_policy_type = getattr(asyncio, "WindowsSelectorEventLoopPolicy", None)
    proactor_policy_type = getattr(asyncio, "WindowsProactorEventLoopPolicy", None)
    previous_policy = asyncio.get_event_loop_policy()
    if selector_policy_type is None or proactor_policy_type is None or not isinstance(previous_policy, selector_policy_type):
        return start()
    asyncio.set_event_loop_policy(proactor_policy_type())
    try:
        return start()
    finally:
        asyncio.set_event_loop_policy(previous_policy)


T = TypeVar("T")
ProfileOperation = Callable[[int, Any], Awaitable[T]]


class PlaywrightPool:
    def __init__(
        self,
        *,
        profile_root: Path,
        profiles: int,
        tabs_per_profile: int,
        headless: bool,
        captcha_timeout: int,
        navigation_timeout: float = 60,
        selector_timeout: float = 15,
        customization_timeout: float = 120,
        zip_code: str,
        source_platform: str = "amazon",
        proxy_assignments: list[ProxyAssignment] | None = None,
        on_captcha: Callable[[str], None] | None = None,
        on_activity: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        self.profile_root = profile_root
        self.profiles = max(1, profiles)
        self.tabs_per_profile = max(1, tabs_per_profile)
        self.headless = headless
        self.captcha_timeout = captcha_timeout
        self.navigation_timeout = navigation_timeout
        self.selector_timeout = selector_timeout
        self.customization_timeout = customization_timeout
        self.zip_code = zip_code
        self.source_platform = source_platform
        configured_proxies = [assignment for assignment in proxy_assignments or [] if assignment.is_enabled][:self.profiles]
        direct_assignments = [
            ProxyAssignment(index=index, name=f"direct-{index + 1}")
            for index in range(self.profiles)
        ]
        fallback_assignments = [
            ProxyAssignment(
                index=self.profiles + index,
                name=assignment.name,
                server=assignment.server,
                username=assignment.username,
                password=assignment.password,
            )
            for index, assignment in enumerate(configured_proxies)
        ]
        self.proxy_assignments = direct_assignments + fallback_assignments
        self.direct_profile_indices = list(range(self.profiles))
        self.proxy_profile_indices = list(range(self.profiles, len(self.proxy_assignments)))
        self.total_profiles = len(self.proxy_assignments)
        self.on_captcha = on_captcha
        self.on_activity = on_activity

        self._runtime: Any = None
        self._contexts: list[Any | None] = [None] * self.total_profiles
        self._us_profile_applied: dict[int, bool] = {}
        self._blocked_until: dict[int, float] = {}
        self._start_lock: asyncio.Lock | None = None
        self._context_locks: list[asyncio.Lock] | None = None
        self._profile_slots: list[asyncio.Semaphore] | None = None
        self._direct_slot_queue: asyncio.Queue[int] | None = None
        self._proxy_slot_queue: asyncio.Queue[int] | None = None
        self._async_state_loop: asyncio.AbstractEventLoop | None = None
        self._active_direct = 0
        self._active_proxy = 0
        self._queued_direct = 0
        self._queued_proxy = 0

        self._lifecycle_lock = threading.Lock()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._loop_thread: threading.Thread | None = None
        self._loop_ready = threading.Event()
        self._thread_diagnostics = threading.local()
        self._is_closed = False

    def last_diagnostics(self) -> list[dict[str, Any]]:
        return list(getattr(self._thread_diagnostics, "attempts", []))

    @staticmethod
    def _new_worker_loop() -> asyncio.AbstractEventLoop:
        if sys.platform == "win32":
            proactor_policy_type = getattr(asyncio, "WindowsProactorEventLoopPolicy", None)
            if proactor_policy_type is not None:
                return proactor_policy_type().new_event_loop()
        return asyncio.new_event_loop()

    def _run_loop(self) -> None:
        loop = self._new_worker_loop()
        asyncio.set_event_loop(loop)
        self._loop = loop
        self._loop_ready.set()
        try:
            loop.run_forever()
        finally:
            pending = asyncio.all_tasks(loop)
            for task in pending:
                task.cancel()
            if pending:
                loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            loop.close()

    def _ensure_loop(self) -> asyncio.AbstractEventLoop:
        with self._lifecycle_lock:
            if self._is_closed:
                raise RuntimeError("Playwright pool is closed.")
            if self._loop_thread is None:
                self._loop_ready.clear()
                self._loop_thread = threading.Thread(
                    target=self._run_loop,
                    name="amazon-playwright-loop",
                    daemon=True,
                )
                self._loop_thread.start()
        if not self._loop_ready.wait(timeout=remaining_seconds(5)):
            check_deadline()
            raise CrawlTimeout("browser_startup", started=time.monotonic() - 5)
        if self._loop is None:
            raise RuntimeError("Playwright event loop failed to start.")
        return self._loop

    def _submit(self, awaitable: Awaitable[T]) -> T:
        future = None
        try:
            with timeout_scope("browser", max(1, self.total_profiles) * (self.navigation_timeout + self.captcha_timeout + self.customization_timeout + 60)):
                loop = self._ensure_loop()
                future = asyncio.run_coroutine_threadsafe(awaitable, loop)
                while True:
                    check_deadline()
                    try:
                        return future.result(timeout=remaining_seconds(0.05))
                    except CrawlTimeout:
                        raise
                    except concurrent.futures.TimeoutError:
                        if future.done():
                            return future.result()
        except BaseException:
            if future is not None:
                future.cancel()
            else:
                close = getattr(awaitable, "close", None)
                if callable(close):
                    close()
            raise

    def _ensure_async_state(self) -> None:
        loop = asyncio.get_running_loop()
        if self._async_state_loop is loop:
            return
        if self._async_state_loop is not None:
            raise RuntimeError("Playwright pool cannot be shared across event loops.")
        self._async_state_loop = loop
        self._start_lock = asyncio.Lock()
        self._context_locks = [asyncio.Lock() for _ in range(self.total_profiles)]
        self._profile_slots = [asyncio.Semaphore(self.tabs_per_profile) for _ in range(self.total_profiles)]
        self._direct_slot_queue = asyncio.Queue()
        self._proxy_slot_queue = asyncio.Queue()
        # Spread work across browser contexts before opening a second tab in a
        # context. Proxy slots stay in a separate lazy fallback queue.
        for _tab_index in range(self.tabs_per_profile):
            for profile_index in self.direct_profile_indices:
                self._direct_slot_queue.put_nowait(profile_index)
            for profile_index in self.proxy_profile_indices:
                self._proxy_slot_queue.put_nowait(profile_index)

    async def _ensure_runtime(self) -> None:
        self._ensure_async_state()
        if self._runtime is not None:
            return
        if self._start_lock is None:
            raise RuntimeError("Playwright runtime lock was not initialized.")
        async with self._start_lock:
            if self._runtime is not None:
                return
            try:
                from playwright.async_api import async_playwright
            except ImportError as error:
                raise PlaywrightUnavailable(
                    "Playwright is not installed. Run pip install -r engine/requirements.txt."
                ) from error
            self._runtime = await async_playwright().start()

    async def _launch_context(
        self,
        index: int,
        cancel_event: threading.Event | None = None,
        allow_manual_captcha: bool = True,
    ) -> Any:
        await self._ensure_runtime()
        if index < self.profiles:
            profile = self.profile_root / f"direct-{index + 1}"
        else:
            profile = self.profile_root / f"proxy-{index - self.profiles + 1}"
        profile.mkdir(parents=True, exist_ok=True)
        options: dict[str, Any] = {
            "headless": self.headless,
            "locale": "en-US",
            "timezone_id": "America/New_York",
            "user_agent": USER_AGENT,
            "args": [
                "--disable-blink-features=AutomationControlled",
                "--disable-dev-shm-usage",
                "--no-sandbox",
                "--no-default-browser-check",
            ],
            "viewport": {"width": 1365, "height": 900},
        }
        proxy = self.proxy_assignments[index].playwright_proxy()
        if proxy:
            options["proxy"] = proxy
        context = await self._runtime.chromium.launch_persistent_context(str(profile), **options)
        if self.source_platform == "etsy":
            return context
        try:
            await context.add_cookies(playwright_us_cookies())
            self._us_profile_applied[index] = await self._set_amazon_zip(
                context,
                cancel_event,
                allow_manual_captcha=allow_manual_captcha,
            )
        except (CaptchaTimeout, CrawlTimeout, FetchFailure, InterruptedError):
            try:
                await context.close()
            except Exception:
                pass
            raise
        except Exception:
            self._us_profile_applied[index] = False
        return context

    async def _set_amazon_zip(
        self,
        context: Any,
        cancel_event: threading.Event | None = None,
        *,
        allow_manual_captcha: bool = True,
    ) -> bool:
        page = await context.new_page()
        timeout_ms = int(min(15, self.navigation_timeout) * 1000)
        home_url = "https://www.amazon.com/?language=en_US&currency=USD"
        try:
            response = await await_stage(page.goto(home_url, wait_until="commit", timeout=timeout_ms), "navigation", timeout_ms / 1000)
            html = await await_stage(page.content(), "selector", min(5, self.selector_timeout))
            failure = response_failure(getattr(response, "status", None), html, getattr(response, "headers", {}))
            if failure is not None and failure.reason != "captcha":
                raise failure
            try:
                await await_stage(page.wait_for_selector("body", state="attached", timeout=min(5, self.selector_timeout) * 1000), "selector", min(5, self.selector_timeout))
            except CrawlTimeout:
                raise
            except Exception:
                pass
            await self._wait_for_captcha(
                page,
                home_url,
                cancel_event,
                allow_manual=allow_manual_captcha,
            )
            result = await page.evaluate(
                """async ({ zipCode, timeoutMs }) => {
                    const body = new URLSearchParams({
                        locationType: "LOCATION_INPUT", zipCode, storeContext: "generic",
                        deviceType: "web", pageType: "Gateway", actionSource: "glow"
                    });
                    const controller = new AbortController();
                    const timer = setTimeout(() => controller.abort(), timeoutMs);
                    try {
                        const response = await fetch("/gp/delivery/ajax/address-change.html", {
                            method: "POST", credentials: "include",
                            headers: {
                                "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
                                "x-requested-with": "XMLHttpRequest"
                            },
                            body: body.toString(), signal: controller.signal
                        });
                        const text = await response.text();
                        let payload = null;
                        try { payload = JSON.parse(text); } catch {}
                        return { ok: response.ok, status: response.status, text: text.slice(0, 300), payload,
                                 headers: {"Retry-After": response.headers.get("Retry-After") || ""} };
                    } finally { clearTimeout(timer); }
                }""",
                {"zipCode": self.zip_code, "timeoutMs": timeout_ms},
            )
            payload = result.get("payload") if isinstance(result, dict) else None
            if isinstance(result, dict):
                failure = response_failure(result.get("status"), str(result.get("text") or ""), result.get("headers"))
                if failure is not None:
                    raise failure
            return bool(
                isinstance(result, dict)
                and result.get("ok")
                and (not isinstance(payload, dict) or payload.get("isAddressUpdated") or payload.get("successful"))
            )
        finally:
            await page.close()

    @staticmethod
    async def _load_product_page(page: Any, url: str, navigation_timeout: float = 60, selector_timeout: float = 15) -> str:
        response = await await_stage(page.goto(force_us_profile_url(url), wait_until="commit", timeout=navigation_timeout * 1000), "navigation", navigation_timeout)
        status = getattr(response, "status", None)
        headers = getattr(response, "headers", {})
        html = await await_stage(page.content(), "selector", selector_timeout)
        if html_is_captcha(html):
            return html
        failure = response_failure(status, html, headers, verified=True)
        if failure is not None and failure.reason != "not_found_unverified":
            raise failure
        try:
            await await_stage(page.wait_for_selector("#productTitle, #ppd, #dp-container", state="attached", timeout=selector_timeout * 1000), "selector", selector_timeout)
        except CrawlTimeout as error:
            check_deadline()  # Preserve child/family/job deadlines rather than treating them as parser failures.
            if error.details["stage"] != "selector":
                raise
            html = await await_stage(page.content(), "selector", selector_timeout)
            if html_is_captcha(html):
                return html
            failure = response_failure(status, html, headers, verified=True)
            if failure is not None:
                raise failure
            if BeautifulSoup(html, "html.parser").get_text(" ", strip=True):
                raise parser_failure() from error
            raise
        except Exception:
            pass
        try:
            await await_stage(page.wait_for_selector(
                "#landingImage, #imgBlkFront, #main-image, #altImages",
                state="attached",
                timeout=5_000,
            ), "selector", min(5, selector_timeout))
        except CrawlTimeout:
            check_deadline()  # Optional gallery selectors may be absent on otherwise usable products.
        except Exception:
            pass
        # Amazon lazily materializes part of the gallery. Scrolling and clicking
        # each image thumbnail makes those URLs available in the rendered DOM.
        # Video thumbnails are deliberately skipped.
        rendered_gallery: list[dict[str, Any]] = []

        async def capture_current_image() -> None:
            try:
                captured = await page.eval_on_selector(
                    "#landingImage, #imgBlkFront, #main-image",
                    """element => ({
                        hiRes: element.getAttribute('data-old-hires') || '',
                        large: (() => {
                          const raw = element.getAttribute('data-a-dynamic-image') || '';
                          try { return Object.keys(JSON.parse(raw))[0] || ''; } catch { return ''; }
                        })(),
                        mainUrl: element.currentSrc || element.src || ''
                    })""",
                )
                if isinstance(captured, dict):
                    rendered_gallery.append(captured)
            except Exception:
                pass

        await capture_current_image()
        try:
            thumbnails = page.locator(
                "#altImages li:not(.videoThumbnail) img, "
                "#altImages li:not([class*='video']) input[type='image']"
            )
            count = min(await thumbnails.count(), 30)
            for index in range(count):
                thumbnail = thumbnails.nth(index)
                try:
                    await thumbnail.scroll_into_view_if_needed(timeout=1_500)
                    await thumbnail.click(timeout=1_500)
                    await page.wait_for_timeout(80)
                    await capture_current_image()
                except Exception:
                    continue
        except Exception:
            pass
        if rendered_gallery:
            await page.evaluate(
                """entries => {
                    const previous = document.querySelector('#ffp-rendered-gallery');
                    if (previous) previous.remove();
                    const script = document.createElement('script');
                    script.id = 'ffp-rendered-gallery';
                    script.type = 'application/json';
                    script.textContent = JSON.stringify(entries);
                    document.body.appendChild(script);
                }""",
                rendered_gallery,
            )
        await page.wait_for_timeout(250)
        return await page.content()

    @staticmethod
    async def _load_customization_page(
        page: Any,
        url: str,
        *,
        markers: tuple[str, ...],
        timeout_ms: int = 20_000,
        navigation_timeout: float = 60,
        selector_timeout: float = 15,
    ) -> str:
        started = time.monotonic()
        response = await await_stage(page.goto(force_us_profile_url(url), wait_until="commit", timeout=navigation_timeout * 1000), "navigation", navigation_timeout)
        html = await await_stage(page.content(), "selector", selector_timeout)
        if html_is_captcha(html):
            return html
        failure = response_failure(getattr(response, "status", None), html, getattr(response, "headers", {}))
        if failure is not None:
            raise failure
        try:
            await await_stage(page.wait_for_selector("body", state="attached", timeout=min(10, selector_timeout) * 1000), "selector", min(10, selector_timeout))
        except CrawlTimeout:
            raise
        except Exception:
            pass
        attempts = max(1, timeout_ms // 250)
        html = await page.content()
        for _ in range(attempts):
            if (
                any(marker.casefold() in html.casefold() for marker in markers)
                or html_is_captcha(html)
                or html_is_location_blocked(html)
            ):
                return html
            await page.wait_for_timeout(250)
            html = await page.content()
        if BeautifulSoup(html, "html.parser").get_text(" ", strip=True) and "loading" not in html.casefold():
            raise parser_failure("customization")
        raise CrawlTimeout("customization", started=started)

    async def _ensure_context(
        self,
        index: int,
        cancel_event: threading.Event | None = None,
        allow_manual_captcha: bool = True,
    ) -> Any:
        self._ensure_async_state()
        if self._context_locks is None:
            raise RuntimeError("Playwright context locks were not initialized.")
        async with self._context_locks[index]:
            context = self._contexts[index]
            if context is not None:
                try:
                    context.pages
                    return context
                except Exception:
                    try:
                        await context.close()
                    except Exception:
                        pass
            context = await self._launch_context(index, cancel_event, allow_manual_captcha)
            self._contexts[index] = context
            return context

    async def _replace_context(self, index: int, failed_context: Any) -> None:
        if self._context_locks is None:
            return
        async with self._context_locks[index]:
            if self._contexts[index] is not failed_context:
                return
            try:
                await failed_context.close()
            except Exception:
                pass
            self._contexts[index] = None
            self._us_profile_applied[index] = False

    async def _ensure_us_profile(
        self,
        index: int,
        context: Any,
        cancel_event: threading.Event | None,
        allow_manual_captcha: bool,
    ) -> None:
        if self._us_profile_applied.get(index) is True:
            return
        if self._context_locks is None:
            raise RuntimeError("Playwright context locks were not initialized.")
        async with self._context_locks[index]:
            if self._us_profile_applied.get(index) is not True:
                self._us_profile_applied[index] = await self._set_amazon_zip(
                    context,
                    cancel_event,
                    allow_manual_captcha=allow_manual_captcha,
                )
        if self._us_profile_applied.get(index) is not True:
            raise RuntimeError(f"Unable to confirm Amazon US ZIP {self.zip_code} for browser profile {index + 1}.")

    def _route_kind(self, index: int) -> str:
        return "direct" if index < self.profiles else "proxy"

    def _activity_snapshot(self) -> dict[str, Any]:
        return {
            "directProfiles": self.profiles,
            "proxyProfiles": len(self.proxy_profile_indices),
            "tabsPerProfile": self.tabs_per_profile,
            "directActive": self._active_direct,
            "proxyActive": self._active_proxy,
            "directQueued": self._queued_direct,
            "proxyQueued": self._queued_proxy,
            "browserContexts": sum(context is not None for context in self._contexts),
            "browserPages": sum(len(getattr(context, "pages", [])) for context in self._contexts if context is not None),
        }

    def _emit_activity(self, url: str, index: int | None = None) -> None:
        if self.on_activity is None:
            return
        payload = self._activity_snapshot()
        payload["url"] = url
        if index is not None:
            assignment = self.proxy_assignments[index]
            payload.update({
                "networkRoute": self._route_kind(index),
                "browserProfile": assignment.name,
            })
        self.on_activity(payload)

    def _block_profile(self, index: int, error: Exception) -> None:
        message = str(error).casefold()
        seconds = 300 if isinstance(error, CaptchaTimeout) or "captcha" in message or "location" in message else 30
        if isinstance(error, FetchFailure) and error.reason in {"http_429", "http_503"}:
            seconds = max(seconds, error.delay)
        self._blocked_until[index] = time.monotonic() + seconds

    async def _run_with_profile_slot(
        self,
        operation: ProfileOperation[T],
        *,
        route: str = "direct",
        url: str = "",
        cancel_event: threading.Event | None = None,
        allow_manual_captcha: bool = True,
    ) -> T:
        self._ensure_async_state()
        queue = self._direct_slot_queue if route == "direct" else self._proxy_slot_queue
        if queue is None:
            raise RuntimeError("Playwright profile slots were not initialized.")
        route_indices = self.direct_profile_indices if route == "direct" else self.proxy_profile_indices
        if not route_indices:
            raise RuntimeError(f"No {route} browser profiles are configured.")
        queued = False
        index: int | None = None
        try:
            slot_count = len(route_indices) * self.tabs_per_profile
            for _ in range(slot_count):
                try:
                    candidate = queue.get_nowait()
                except asyncio.QueueEmpty:
                    if not queued:
                        if route == "direct":
                            self._queued_direct += 1
                        else:
                            self._queued_proxy += 1
                        queued = True
                        self._emit_activity(url)
                    candidate = await await_stage(queue.get(), "browser_slot", self.navigation_timeout)
                if self._blocked_until.get(candidate, 0) <= time.monotonic():
                    index = candidate
                    break
                queue.put_nowait(candidate)
            if index is None:
                raise RuntimeError(f"All {route} browser profiles are temporarily cooling down.")
            if queued:
                if route == "direct":
                    self._queued_direct -= 1
                else:
                    self._queued_proxy -= 1
            if route == "direct":
                self._active_direct += 1
            else:
                self._active_proxy += 1
            self._emit_activity(url, index)
            with transport_context(profile=self.proxy_assignments[index].name, route=route), observe_attempt(
                "browser_attempt", stage=trace_fields().get("stage", "browser"),
                attempt=trace_fields().get("attempt", 1), profile=self.proxy_assignments[index].name, route=route,
            ):
                context = await self._ensure_context(index, cancel_event, allow_manual_captcha)
                self._emit_activity(url, index)
                return await operation(index, context)
        except Exception as error:
            if index is not None:
                setattr(error, "browser_profile_index", index)
            raise
        finally:
            if index is None:
                if queued:
                    if route == "direct":
                        self._queued_direct = max(0, self._queued_direct - 1)
                    else:
                        self._queued_proxy = max(0, self._queued_proxy - 1)
            else:
                if route == "direct":
                    self._active_direct = max(0, self._active_direct - 1)
                else:
                    self._active_proxy = max(0, self._active_proxy - 1)
                queue.put_nowait(index)
            self._emit_activity(url, index)

    async def _run_with_profile_index(self, index: int, operation: ProfileOperation[T]) -> T:
        self._ensure_async_state()
        if self._profile_slots is None:
            raise RuntimeError("Playwright profile slots were not initialized.")
        async with self._profile_slots[index]:
            try:
                context = await self._ensure_context(index)
                return await operation(index, context)
            except Exception as error:
                setattr(error, "browser_profile_index", index)
                raise

    async def _wait_for_captcha(
        self,
        page: Any,
        url: str,
        cancel_event: threading.Event | None,
        *,
        allow_manual: bool = True,
    ) -> str:
        html = await await_stage(page.content(), "selector", self.selector_timeout)
        if not html_is_captcha(html):
            return html
        return await self._solve_captcha(page, url, cancel_event, html=html, allow_manual=allow_manual)

    @async_bounded_method("captcha", "captcha_timeout")
    async def _solve_captcha(self, page: Any, url: str, cancel_event: threading.Event | None,
                             *, html: str, allow_manual: bool) -> str:
        mark_captcha()
        if self.source_platform == "amazon":
            raise captcha_skip_failure()
        if _has_button_only_continue_challenge(html):
            if cancel_event and cancel_event.is_set():
                raise InterruptedError("Crawler job cancelled while waiting for CAPTCHA.")
            try:
                await page.click('form[action="/errors_page/validateCaptcha"] button[type="submit"]', timeout=5_000)
                html = await page.content()
                for _ in range(6):
                    if not html_is_captcha(html):
                        return html
                    if cancel_event and cancel_event.is_set():
                        raise InterruptedError("Crawler job cancelled while waiting for CAPTCHA.")
                    await page.wait_for_timeout(500)
                    html = await page.content()
            except InterruptedError:
                raise
            except Exception:
                html = await page.content()
        if self.headless or not allow_manual:
            raise CaptchaTimeout("CAPTCHA requires a headed browser profile or another proxy.")
        await page.bring_to_front()
        if self.on_captcha:
            self.on_captcha(url)
        deadline = time.monotonic() + self.captcha_timeout
        while html_is_captcha(html):
            if cancel_event and cancel_event.is_set():
                raise InterruptedError("Crawler job cancelled while waiting for CAPTCHA.")
            if time.monotonic() >= deadline:
                raise CrawlTimeout("captcha", started=deadline - self.captcha_timeout)
            await page.wait_for_timeout(1000)
            html = await page.content()
        return html

    async def _fetch_once(
        self,
        url: str,
        cancel_event: threading.Event | None,
        *,
        route: str,
        allow_manual_captcha: bool,
        customization_markers: tuple[str, ...] | None = None,
        inspect_page: Callable[[Any], Awaitable[None]] | None = None,
    ) -> tuple[str, int]:
        async def fetch_from_context(index: int, context: Any) -> tuple[str, int]:
            page: Any = None
            try:
                await self._ensure_us_profile(index, context, cancel_event, allow_manual_captcha)
                page = await context.new_page()
                self._emit_activity(url, index)
                if customization_markers is None:
                    html = await self._load_product_page(page, url, self.navigation_timeout, self.selector_timeout)
                else:
                    html = await await_stage(self._load_customization_page(
                        page,
                        url,
                        markers=customization_markers,
                        navigation_timeout=self.navigation_timeout, selector_timeout=self.selector_timeout,
                    ), "customization", self.customization_timeout)
                html = await self._wait_for_captcha(
                    page,
                    url,
                    cancel_event,
                    allow_manual=allow_manual_captcha,
                )
                if html_is_location_blocked(html):
                    if not await self._set_amazon_zip(
                        context,
                        cancel_event,
                        allow_manual_captcha=allow_manual_captcha,
                    ):
                        raise RuntimeError(f"Unable to switch Amazon profile to US ZIP {self.zip_code}.")
                    self._us_profile_applied[index] = True
                    if customization_markers is None:
                        html = await self._load_product_page(page, url, self.navigation_timeout, self.selector_timeout)
                    else:
                        html = await await_stage(self._load_customization_page(
                            page,
                            url,
                            markers=customization_markers,
                            navigation_timeout=self.navigation_timeout, selector_timeout=self.selector_timeout,
                        ), "customization", self.customization_timeout)
                    html = await self._wait_for_captcha(
                        page,
                        url,
                        cancel_event,
                        allow_manual=allow_manual_captcha,
                    )
                    if html_is_location_blocked(html):
                        raise RuntimeError(
                            f"Amazon still returned a location-blocked offer after applying US ZIP {self.zip_code}."
                        )
                if customization_markers is not None and not any(
                    marker.casefold() in html.casefold()
                    for marker in customization_markers
                ):
                    raise parser_failure("customization")
                if inspect_page is not None:
                    await inspect_page(page)
                return html, index
            except Exception as error:
                message = str(error).casefold()
                if "closed" in message or "target page" in message:
                    await self._replace_context(index, context)
                raise
            finally:
                if page is not None:
                    try:
                        await page.close()
                    except Exception:
                        pass

        return await self._run_with_profile_slot(
            fetch_from_context,
            route=route,
            url=url,
            cancel_event=cancel_event,
            allow_manual_captcha=allow_manual_captcha,
        )

    async def _fetch_with_retries(
        self,
        url: str,
        cancel_event: threading.Event | None,
        prefer_proxy: bool = False,
        customization_markers: tuple[str, ...] | None = None,
        inspect_page: Callable[[Any], Awaitable[None]] | None = None,
    ) -> tuple[str, list[dict[str, Any]]]:
        last_error: Exception | None = None
        diagnostics: list[dict[str, Any]] = []
        routes: list[str] = []
        if not prefer_proxy:
            direct_attempts = self.profiles if self.proxy_profile_indices else max(3, self.profiles)
            routes.extend("direct" for _ in range(direct_attempts))
        routes.extend("proxy" for _ in self.proxy_profile_indices)
        if not routes:
            routes.append("direct")
        skip_remaining_direct = False
        for attempt, route in enumerate(routes, start=1):
            if route == "direct" and skip_remaining_direct:
                continue
            is_last_route = attempt == len(routes)
            allow_manual_captcha = self.source_platform != "amazon" and not self.headless and (
                is_last_route or (route == "direct" and attempt == 1)
            )
            try:
                fetch_options: dict[str, Any] = {
                    "route": route,
                    "allow_manual_captcha": allow_manual_captcha,
                }
                if customization_markers is not None:
                    fetch_options["customization_markers"] = customization_markers
                if inspect_page is not None:
                    fetch_options["inspect_page"] = inspect_page
                with transport_context(attempt=attempt, route=route), trace_scope(attempt=attempt, route=route):
                    html, profile_index = await self._fetch_once(url, cancel_event, **fetch_options)
                assignment = self.proxy_assignments[profile_index]
                diagnostics.append({
                    **trace_fields(),
                    "attempt": attempt,
                    "profile": assignment.name,
                    "proxyEnabled": assignment.is_enabled,
                    "networkRoute": route,
                    "amazonZip": self.zip_code,
                    "usProfileApplied": self._us_profile_applied.get(profile_index) is True,
                    "outcome": "success",
                    "htmlBytes": len(html),
                })
                return html, diagnostics
            except CaptchaTimeout as error:
                if self.source_platform == "amazon":
                    raise captcha_skip_failure() from error
                last_error = error
                profile_index = getattr(error, "browser_profile_index", None)
                if isinstance(profile_index, int):
                    self._block_profile(profile_index, error)
                diagnostics.append(self._browser_error_trace(attempt, profile_index, error, "captcha"))
                if allow_manual_captcha and is_last_route:
                    setattr(error, "diagnostics", diagnostics)
                    raise
            except Exception as error:
                check_deadline()
                last_error = error
                profile_index = getattr(error, "browser_profile_index", None)
                message = str(error).casefold()
                if route == "direct" and "all direct browser profiles are temporarily cooling down" in message:
                    skip_remaining_direct = True
                should_cooldown_profile = (
                    not (isinstance(error, FetchFailure) and error.reason == "captcha_skipped")
                    and
                    "closed" not in message
                    and "target page" not in message
                    and "customize markers" not in message
                )
                if isinstance(profile_index, int) and should_cooldown_profile:
                    self._block_profile(profile_index, error)
                diagnostics.append(self._browser_error_trace(attempt, profile_index, error, "error"))
                if isinstance(error, FetchFailure):
                    diagnostics[-1]["httpStatus"] = error.http_status
                    if not error.retryable or error.reason == "captcha":
                        setattr(error, "diagnostics", diagnostics)
                        raise
                if isinstance(error, CrawlTimeout) and error.details["stage"] == "captcha":
                    setattr(error, "diagnostics", diagnostics)
                    raise
                is_retryable = isinstance(error, (CrawlTimeout, FetchFailure)) or any(marker in message for marker in (
                    "closed", "target page", "net::err_", "timeout", "connection", "navigation",
                    "amazon us zip", "http_response_code_failure", "cooling down", "location",
                    "customize markers",
                ))
                if not is_retryable or is_last_route:
                    setattr(error, "diagnostics", diagnostics)
                    raise
                await asyncio.sleep(remaining_seconds(retry_delay(attempt, retry_after=error.delay if isinstance(error, FetchFailure) and error.reason in {"http_429", "http_503"} else 0)))
        if isinstance(last_error, CaptchaTimeout):
            error: Exception = CaptchaTimeout(f"All browser routes encountered CAPTCHA: {last_error}")
        else:
            error = RuntimeError(f"All browser routes failed: {last_error}")
        setattr(error, "diagnostics", diagnostics)
        raise error

    def _browser_error_trace(
        self,
        attempt: int,
        profile_index: int | None,
        error: Exception,
        outcome: str,
    ) -> dict[str, Any]:
        trace: dict[str, Any] = {
            "attempt": attempt,
            "amazonZip": self.zip_code,
            "outcome": outcome,
            "error": redact(error),
        }
        if isinstance(error, CrawlTimeout):
            trace.update(error.details)
        trace.update({key: value for key, value in trace_fields().items() if key not in {"attempt", "route", "profile"}})
        if isinstance(profile_index, int) and 0 <= profile_index < len(self.proxy_assignments):
            assignment = self.proxy_assignments[profile_index]
            trace.update({
                "profile": assignment.name,
                "proxyEnabled": assignment.is_enabled,
                "networkRoute": self._route_kind(profile_index),
                "usProfileApplied": self._us_profile_applied.get(profile_index) is True,
            })
        return trace

    def fetch(
        self,
        url: str,
        *,
        cancel_event: threading.Event | None = None,
        prefer_proxy: bool = False,
    ) -> str:
        if self._is_closed:
            raise RuntimeError("Playwright pool is closed.")
        try:
            html, diagnostics = self._submit(self._fetch_with_retries(url, cancel_event, prefer_proxy))
            self._thread_diagnostics.attempts = diagnostics
            return html
        except Exception as error:
            self._thread_diagnostics.attempts = list(getattr(error, "diagnostics", []))
            raise

    async def read_discovery_page(self, url: str) -> str:
        """Use a dedicated pool and require a confirmed US location before reading search results."""
        try:
            context = await self._ensure_context(0, allow_manual_captcha=False)
            await self._ensure_us_profile(0, context, None, False)
            page = await context.new_page()
            response = await page.goto(url, wait_until="domcontentloaded", timeout=60000)
            await self._wait_for_captcha(page, url, None, allow_manual=False)
            if response is None or response.status >= 400:
                raise RuntimeError("Amazon chưa trả trang kết quả tìm kiếm.")
            return await page.content()
        finally:
            await self._close_async()

    def fetch_proxy_fallback(self, url: str, *, cancel_event: threading.Event | None = None) -> str:
        return self.fetch(url, cancel_event=cancel_event, prefer_proxy=True)

    @observed_stage("media")
    def fetch_gallery(self, url: str, *, cancel_event: threading.Event | None = None) -> str:
        """Render the complete image gallery using the normal direct/proxy routing."""
        return self.fetch(url, cancel_event=cancel_event)

    def _fetch_customization(
        self,
        url: str,
        *,
        markers: tuple[str, ...],
        cancel_event: threading.Event | None = None,
    ) -> str:
        if self._is_closed:
            raise RuntimeError("Playwright pool is closed.")
        try:
            html, diagnostics = self._submit(
                self._fetch_with_retries(
                    url,
                    cancel_event,
                    customization_markers=markers,
                )
            )
            self._thread_diagnostics.attempts = diagnostics
            return html
        except Exception as error:
            self._thread_diagnostics.attempts = list(getattr(error, "diagnostics", []))
            raise

    @staticmethod
    async def _open_customization_entry(page: Any, asin: str, *, timeout_ms: int = 5_000) -> RenderedCustomizationEntry:
        from playwright.async_api import TimeoutError as PlaywrightTimeout

        await page.wait_for_load_state("domcontentloaded", timeout=timeout_ms)
        html = await page.content()
        soup = BeautifulSoup(html, "html.parser")
        selected = soup.select_one("input#ASIN")
        if selected is None or str(selected.get("value", "")).upper() != asin:
            return RenderedCustomizationEntry(html, None, asin_verified=False)
        _, form, action = offer_customization_entry(soup, asin)
        if not form and action is None and not has_standard_purchase(soup):
            # A previous read found a real signal; allow an asynchronously inserted buy box to finish.
            try:
                await page.wait_for_selector(
                    'button#gestalt-popover-button-announce, #customizeNow, #customize-now-button, '
                    'a[href*="/customization/form"], script[data-a-state*="gc:productInfo"], '
                    'button:text-matches("^(customize|personalize) now$", "i")',
                    state="attached", timeout=timeout_ms,
                )
            except PlaywrightTimeout:
                pass
            html = await page.content()
            soup = BeautifulSoup(html, "html.parser")
            selected = soup.select_one("input#ASIN")
            if selected is None or str(selected.get("value", "")).upper() != asin:
                return RenderedCustomizationEntry(html, None, asin_verified=False)
            _, form, action = offer_customization_entry(soup, asin)
        if form or action is None:
            return RenderedCustomizationEntry(html, form)

        area = next((node for node in action.parents if node.get("id") in BUY_BOX_IDS), None)
        scope = page.locator(f'[id={json.dumps(area["id"])}]:visible').first if area else page
        if action.get("id"):
            button = scope.locator(f'[id={json.dumps(action["id"])}]:visible').first
        else:
            role = "link" if action.name == "a" and action.get("role") != "button" else "button"
            button = scope.get_by_role(role, name=ACTION_LABEL).first

        received = asyncio.Event()
        def capture(request: Any) -> None:
            nonlocal form
            candidate = customization_form_url(request.url, asin)
            if candidate and not form:
                form = candidate
                received.set()

        page.on("request", capture)
        try:
            try:
                await button.click(timeout=timeout_ms)
                await asyncio.wait_for(received.wait(), timeout=timeout_ms / 1000)
            except (PlaywrightTimeout, asyncio.TimeoutError):
                pass
            if not form:
                # Some popovers insert the configuration into the product DOM without navigating.
                current = await page.content()
                selected = BeautifulSoup(current, "html.parser").select_one("input#ASIN")
                if selected and str(selected.get("value", "")).upper() == asin:
                    html = current
            return RenderedCustomizationEntry(html, form)
        finally:
            page.remove_listener("request", capture)

    def fetch_customization_entry(
        self,
        url: str,
        *,
        cancel_event: threading.Event | None = None,
    ) -> RenderedCustomizationEntry:
        if self._is_closed:
            raise RuntimeError("Playwright pool is closed.")
        asin = urlsplit(url).path.rstrip("/").split("/")[-1].upper()
        entry: RenderedCustomizationEntry | None = None

        async def verify(page: Any) -> None:
            nonlocal entry
            entry = await self._open_customization_entry(page, asin)

        try:
            html, diagnostics = self._submit(self._fetch_with_retries(url, cancel_event, inspect_page=verify))
            self._thread_diagnostics.attempts = diagnostics
            return entry or RenderedCustomizationEntry(html, None, asin_verified=False)
        except Exception as error:
            self._thread_diagnostics.attempts = list(getattr(error, "diagnostics", []))
            raise

    def fetch_customization_form(
        self,
        url: str,
        *,
        cancel_event: threading.Event | None = None,
    ) -> str:
        return self._fetch_customization(
            url,
            markers=("gc-widget", "sellerConfigComponents", "customizationConfig", "OptionChooserComponent"),
            cancel_event=cancel_event,
        )

    async def _sweep_variant_matrix_async(
        self,
        url: str,
        cap: int,
        cancel_event: threading.Event | None,
    ) -> list[str]:
        async def sweep_context(index: int, context: Any) -> list[str]:
            await self._ensure_us_profile(index, context, cancel_event, True)
            page = await context.new_page()
            self._emit_activity(url, index)
            pages: list[str] = []
            seen_asins: set[str] = set()
            try:
                html = await self._load_product_page(page, url, self.navigation_timeout, self.selector_timeout)
                html = await self._wait_for_captcha(page, url, cancel_event)
                if html_is_location_blocked(html):
                    if not await self._set_amazon_zip(context, cancel_event):
                        raise RuntimeError(f"Unable to switch Amazon profile to US ZIP {self.zip_code}.")
                    self._us_profile_applied[index] = True
                    html = await self._load_product_page(page, url, self.navigation_timeout, self.selector_timeout)
                    html = await self._wait_for_captcha(page, url, cancel_event)
                pages.append(html)
                selectors = [
                    "#twister li[data-asin]:not(.a-disabled)",
                    "#twister .a-button-toggle:not(.a-button-disabled)",
                    "#variation_color_name li[data-asin]:not(.a-disabled)",
                ]
                for selector in selectors:
                    count = await page.locator(selector).count()
                    for item_index in range(count):
                        if len(seen_asins) >= cap:
                            return pages
                        if cancel_event and cancel_event.is_set():
                            raise InterruptedError("Crawler job cancelled during variant matrix sweep.")
                        locator = page.locator(selector).nth(item_index)
                        asin = str(await locator.get_attribute("data-asin") or "").strip().upper()
                        if asin and asin in seen_asins:
                            continue
                        try:
                            await locator.click(timeout=8_000)
                            await page.wait_for_timeout(500)
                            html = await self._wait_for_captcha(page, url, cancel_event)
                            pages.append(html)
                            current_asin = await page.locator("#ASIN").get_attribute("value") or asin
                            if current_asin:
                                seen_asins.add(str(current_asin).upper())
                        except Exception:
                            continue
                return pages
            finally:
                try:
                    await page.close()
                except Exception:
                    pass

        return await self._run_with_profile_slot(
            sweep_context,
            route="direct",
            url=url,
            cancel_event=cancel_event,
            allow_manual_captcha=True,
        )

    @observed_stage("matrix")
    def sweep_variant_matrix(
        self,
        url: str,
        *,
        cap: int,
        cancel_event: threading.Event | None = None,
    ) -> list[str]:
        if self._is_closed:
            raise RuntimeError("Playwright pool is closed.")
        return self._submit(self._sweep_variant_matrix_async(url, cap, cancel_event))

    async def _extract_etsy_listing_async(
        self,
        url: str,
        *,
        wait_ms: int = 650,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        target_url = url if "currency=" in url else (f"{url}&currency=USD" if "?" in url else f"{url}?currency=USD")

        async def extract_from_context(index: int, context: Any) -> dict[str, Any]:
            page = await context.new_page()
            self._emit_activity(target_url, index)
            video_resources: list[str] = []

            def on_response(response: Any) -> None:
                try:
                    resp_url = str(response.url or "")
                    lowered = resp_url.lower()
                    if (
                        any(ext in lowered for ext in (".mp4", ".m3u8", ".webm"))
                        and resp_url not in video_resources
                    ):
                        video_resources.append(resp_url)
                except Exception:
                    pass

            page.on("response", on_response)
            try:
                await page.set_extra_http_headers({"Accept-Language": "en-US,en;q=0.9"})
                response = await page.goto(
                    target_url,
                    wait_until="domcontentloaded",
                    timeout=int(max(30, self.navigation_timeout) * 1000),
                )
                await page.wait_for_timeout(max(500, min(wait_ms * 2, 8_000)))
                source = await page.content()
                lower = source.lower()
                is_challenge = (
                    "captcha-delivery.com" in lower
                    or "datadome" in lower
                    or (response is not None and response.status == 403 and "etsy" in lower and "verify" in lower)
                )
                if is_challenge:
                    mark_captcha()
                    if self.headless:
                        raise CaptchaTimeout(
                            "Trang Etsy yêu cầu thao tác xác minh thủ công (DataDome/CAPTCHA). "
                            "Hãy tắt chế độ headless trên Agent để mở trình duyệt xử lý."
                        )
                    await page.bring_to_front()
                    if self.on_captcha:
                        self.on_captcha(url)
                    deadline = time.monotonic() + self.captcha_timeout
                    while "captcha-delivery.com" in lower or "datadome" in lower:
                        if cancel_event and cancel_event.is_set():
                            raise InterruptedError("Đã hủy tác vụ Etsy khi đang chờ xử lý CAPTCHA.")
                        if time.monotonic() >= deadline:
                            raise CaptchaTimeout(
                                f"Chưa hoàn tất xác minh thủ công trên trang Etsy sau {self.captcha_timeout}s."
                            )
                        await page.wait_for_timeout(1500)
                        source = await page.content()
                        lower = source.lower()
                    await page.wait_for_timeout(max(500, min(wait_ms * 2, 6_000)))

                records = await page.evaluate(
                    r"""async ({ waitMs }) => {
                        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
                        const selectQuery = [
                            'select[id*="variation"]',
                            'select[name*="variation"]',
                            '[data-selector*="variation"] select',
                            'select[data-variation-number]'
                        ].join(',');
                        const selects = () => Array.from(document.querySelectorAll(selectQuery));
                        const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
                        const labelFor = (node, index) => {
                            const id = node.id;
                            const explicit = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
                            return clean(
                                explicit?.textContent
                                || node.getAttribute('aria-label')
                                || node.closest('label')?.textContent?.split('\n')[0]
                                || `Option ${index + 1}`
                            );
                        };
                        const optionList = node => Array.from(node.options || []).filter(option => {
                            const text = clean(option.textContent);
                            return !option.disabled && option.value && !/^select\b|^choose\b|^please\b/i.test(text);
                        });
                        const priceDetails = () => {
                            const region = document.querySelector('[data-buy-box-region="price"]') || document;
                            const isOriginal = node => !!node?.closest?.('[class*="strikethrough"], [class*="original"], s, del, .wt-text-strikethrough');
                            const values = Array.from(region.querySelectorAll('[class*="currency-value"], [data-selector="price-only"]'))
                                .map(node => ({ node, text: clean(node.textContent) }))
                                .filter(item => /\d/.test(item.text));
                            const symbolNode = region.querySelector('[class*="currency-symbol"]');
                            const symbol = clean(symbolNode?.textContent || '$');
                            const withCurrency = raw => {
                                if (!raw) return '';
                                if (/^(?:US\$|\$|USD)/i.test(raw)) return raw;
                                if (symbol === '$' || symbol.toUpperCase() === 'US$' || symbol.toUpperCase() === 'USD') {
                                    return `$${raw}`;
                                }
                                return `${symbol}${raw}`;
                            };
                            const current = withCurrency(values.find(item => !isOriginal(item.node))?.text || '');
                            const original = withCurrency(values.find(item => isOriginal(item.node))?.text || '');
                            const regionText = clean(region.textContent);
                            const discount = regionText.match(/(\d+(?:\.\d+)?)\s*%\s*off/i)?.[1] || '';
                            if (current) return { priceText: current, originalPriceText: original, discountPercentage: discount };
                            const candidates = regionText.match(/(?:US\$|\$|USD\s*)\s*\d[\d,]*(?:\.\d{1,2})?/gi) || [];
                            return { priceText: candidates[0] || '', originalPriceText: candidates[1] || '', discountPercentage: discount };
                        };
                        const image = () => {
                            const selectors = [
                                '[data-carousel-pane="image-main"] img',
                                '[data-carousel-pane] img',
                                'img[data-src-zoom-image]',
                                '[data-listing-page-image] img'
                            ];
                            for (const selector of selectors) {
                                const node = document.querySelector(selector);
                                const value = node?.getAttribute('data-src-zoom-image') || node?.currentSrc || node?.src;
                                if (value && !value.startsWith('data:')) return value;
                            }
                            return '';
                        };
                        const records = [];
                        const seen = new Set();
                        const walk = async (depth, selected) => {
                            if (records.length >= 2500) return;
                            const current = selects();
                            if (!current.length) {
                                records.push({ optionValues: {}, ...priceDetails(), imageUrl: image() });
                                return;
                            }
                            if (depth >= current.length) {
                                const key = JSON.stringify(selected);
                                if (!seen.has(key)) {
                                    seen.add(key);
                                    records.push({ optionValues: { ...selected }, ...priceDetails(), imageUrl: image() });
                                }
                                return;
                            }
                            const node = current[depth];
                            const label = labelFor(node, depth);
                            const options = optionList(node);
                            if (!options.length) {
                                await walk(depth + 1, selected);
                                return;
                            }
                            for (const option of options) {
                                const latest = selects()[depth];
                                if (!latest) continue;
                                latest.value = option.value;
                                latest.dispatchEvent(new Event('input', { bubbles: true }));
                                latest.dispatchEvent(new Event('change', { bubbles: true }));
                                await sleep(waitMs);
                                await walk(depth + 1, { ...selected, [label]: clean(option.textContent) });
                            }
                        };
                        await walk(0, {});
                        return { records: records.slice(0, 2500), variationCount: selects().length,
                            inventoryComplete: records.length < 2500 };
                    }""",
                    {"waitMs": max(300, min(wait_ms, 2_500))},
                )
                assignment = self.proxy_assignments[index]
                return {
                    "url": page.url or url,
                    "status": response.status if response else "playwright",
                    "html": await page.content(),
                    "etsyVariants": (records or {}).get("records") or [],
                    "etsyVariationCount": (records or {}).get("variationCount") or 0,
                    "etsyInventoryComplete": bool((records or {}).get("inventoryComplete")),
                    "videoResources": video_resources,
                    "playwrightProfile": assignment.name,
                    "networkRoute": self._route_kind(index),
                }
            finally:
                if hasattr(page, "remove_listener"):
                    try:
                        page.remove_listener("response", on_response)
                    except Exception:
                        pass
                try:
                    await page.close()
                except Exception:
                    pass

        routes = ["direct"] + (["proxy"] if self.proxy_profile_indices else [])
        last_error: Exception | None = None
        for route_idx, route in enumerate(routes):
            try:
                return await self._run_with_profile_slot(
                    extract_from_context,
                    route=route,
                    url=target_url,
                    cancel_event=cancel_event,
                    allow_manual_captcha=not self.headless,
                )
            except CaptchaTimeout:
                raise
            except InterruptedError:
                raise
            except Exception as error:
                last_error = error
                if route_idx == len(routes) - 1:
                    raise
        assert last_error is not None
        raise last_error

    def extract_etsy_listing(
        self,
        url: str,
        *,
        wait_ms: int = 650,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        if self._is_closed:
            raise RuntimeError("Playwright pool is closed.")
        return self._submit(self._extract_etsy_listing_async(url, wait_ms=wait_ms, cancel_event=cancel_event))

    async def _close_async(self) -> None:
        contexts = [context for context in self._contexts if context is not None]
        if contexts:
            await asyncio.gather(*(context.close() for context in contexts), return_exceptions=True)
        self._contexts = [None] * self.total_profiles
        self._us_profile_applied.clear()
        if self._runtime is not None:
            try:
                await self._runtime.stop()
            except Exception:
                pass
            self._runtime = None

    def close(self) -> None:
        with self._lifecycle_lock:
            if self._is_closed:
                return
            self._is_closed = True
            loop = self._loop
            thread = self._loop_thread
        if loop is None or thread is None:
            return
        try:
            future = asyncio.run_coroutine_threadsafe(self._close_async(), loop)
            future.result(timeout=30)
        except (concurrent.futures.TimeoutError, RuntimeError):
            pass
        finally:
            loop.call_soon_threadsafe(loop.stop)
            thread.join(timeout=10)

"""Classified page failures and retry delays shared by HTTP, browser and coordinator."""

from __future__ import annotations

import random
import re
import math
import threading
import time
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Mapping
from urllib.parse import urljoin, urlsplit

from bs4 import BeautifulSoup


RETRY_FIELDS = ("httpStatus", "notFoundConfirmed")


class FetchFailure(RuntimeError):
    def __init__(self, message: str, *, status: str, reason: str, retryable: bool,
                 delay: float, http_status: int | None = None, confirmed: bool = False) -> None:
        super().__init__(message)
        self.status = status
        self.reason = reason
        self.retryable = retryable
        self.delay = delay
        self.http_status = http_status
        self.confirmed = confirmed

    def policy(self) -> dict[str, Any]:
        return {"status": self.status, "reason": self.reason, "retryable": self.retryable,
                "retryAfterSeconds": self.delay, "httpStatus": self.http_status,
                "notFoundConfirmed": self.confirmed}


class OperatorVerificationRequired(FetchFailure):
    def __init__(self, proxy_name: str | None) -> None:
        super().__init__("Amazon yêu cầu xác minh trong trình duyệt của Agent.", status="captcha_skipped",
                         reason="captcha_skipped", retryable=False, delay=0)
        self.proxy_name = proxy_name


class AmazonAccessCooldown(FetchFailure):
    """The transport has not read the offer. This is never a price or stock verdict."""

    def __init__(self, seconds: float = 30, *, checkpoint: bool = True, manual_allowed: bool = True) -> None:
        super().__init__("Amazon yêu cầu xác minh truy cập." if checkpoint else "Trình duyệt đang tạm nghỉ.",
                         status="temporarily_blocked", reason="access_cooldown", retryable=True, delay=max(0, seconds))
        self.checkpoint = checkpoint
        self.manual_allowed = checkpoint and manual_allowed
        self.until = time.monotonic() + self.delay

    def retry_at(self) -> str:
        return (datetime.now(timezone.utc) + timedelta(seconds=max(0, self.until - time.monotonic()))).isoformat()

    @classmethod
    def from_headers(cls, headers: Mapping[str, str] | None, status: int | None = None) -> AmazonAccessCooldown:
        retry_after = _retry_after(headers)
        return cls(max(30, retry_after), manual_allowed=not retry_after and status not in {429, 503})


class AmazonAccessGate:
    """Share a confirmed Amazon checkpoint across the worker's pending HTTP and browser reads."""

    def __init__(self) -> None:
        self._until = 0.0
        self._lock = threading.Lock()

    def observe(self, failure: AmazonAccessCooldown) -> None:
        if failure.checkpoint:
            with self._lock:
                self._until = max(self._until, failure.until)

    def check(self) -> None:
        with self._lock:
            seconds = self._until - time.monotonic()
            if seconds > 0:
                failure = AmazonAccessCooldown(seconds, manual_allowed=False)
                failure.until = self._until
                raise failure


class AmazonAccessUnresolved(FetchFailure):
    def __init__(self, cooldown: AmazonAccessCooldown | None = None) -> None:
        super().__init__("Vẫn chưa đọc được dữ liệu Amazon sau một lần kiểm tra lại. Có thể thử lại thủ công sau.",
                         status="access_blocked", reason="access_recheck_exhausted", retryable=False, delay=0)
        self.resume_at = cooldown.retry_at() if cooldown else None


def is_amazon_checkpoint(url: str | None) -> bool:
    if not isinstance(url, str) or "/checkpoint" not in url.casefold():
        return False
    try:
        parsed = urlsplit(url)
        return bool(parsed.scheme in {"http", "https"} and
                    re.search(r"(?:^|\.)amazon\.(?:[a-z]{2,3}|(?:com|co)\.[a-z]{2})$", parsed.hostname or "") and
                    parsed.path.casefold().split("/")[:2] == ["", "checkpoint"])
    except ValueError:
        return False


def retry_delay(attempt: int, *, base: float = 2, cap: float = 300,
                retry_after: float = 0) -> float:
    interval = min(cap, base * 2 ** min(10, max(0, attempt - 1)))
    # Positive jitter never shortens the minimum requested by the server.
    jitter = random.uniform(0, interval / 2)
    return max(retry_after, interval) + jitter if retry_after > cap else min(cap, max(retry_after, interval) + jitter)


def _retry_after(headers: Mapping[str, str] | None) -> float:
    value = next((str(value) for name, value in (headers or {}).items() if name.casefold() == "retry-after"), "")
    try:
        seconds = float(value)
    except ValueError:
        try:
            date = parsedate_to_datetime(value)
            if date.tzinfo is None:
                date = date.replace(tzinfo=timezone.utc)
            seconds = (date - datetime.now(timezone.utc)).total_seconds()
        except (ValueError, TypeError, OverflowError):
            return 0
    if not math.isfinite(seconds):
        return 0
    try:
        datetime.now(timezone.utc) + timedelta(seconds=max(0, seconds) + 600)
    except (ValueError, OverflowError):
        return 0
    return max(0, seconds)


def html_is_captcha(html: str) -> bool:
    if not html:
        return False
    soup = BeautifulSoup(html, "html.parser")
    # A support address or a script/comment mentioning CAPTCHA is not a challenge.
    if soup.select('form[action*="validateCaptcha"], form[action*="validatecaptcha"], input#captchacharacters, input[name="field-keywords"][placeholder*="characters"], iframe[src*="opfcaptcha.amazon.com"]'):
        return True
    if not soup.select_one("#productTitle") and soup.select_one('input[type="checkbox"], [role="checkbox"]'):
        if re.search(r"\b(?:verify|confirm|prove) (?:that )?you(?: are|'re) (?:a )?human\b|\bi(?: am|'m) (?:a human|not a robot)\b",
                     soup.get_text(" ", strip=True).replace("’", "'"), re.I):
            return True
    for node in soup.select("script, style, template"):
        node.decompose()
    lowered = " ".join(soup.get_text(" ", strip=True).casefold().split())
    return any(marker in lowered for marker in (
        "enter the characters you see below", "click the button below to continue shopping",
        "sorry, we just need to make sure you're not a robot", "robot check",
    ))


def captcha_skip_failure(http_status: int | None = None) -> FetchFailure:
    return FetchFailure("Chưa kiểm tra được — Amazon yêu cầu xác minh CAPTCHA. Đã bỏ qua trong lượt này; có thể thử lại sau.",
                        status="captcha_skipped", reason="captcha_skipped", retryable=False, delay=0, http_status=http_status)


def has_checkpoint_form(html: str, url: str | None = None) -> bool:
    if "/checkpoint" not in html.casefold() or re.search(r'id=["\'](?:productTitle|ppd|dp-container)["\']', html, re.I):
        return False
    return any(is_amazon_checkpoint(urljoin(url or "https://www.amazon.com/", form["action"]))
               for form in BeautifulSoup(html, "html.parser").select("form[action]"))


def response_failure(status: int | None, html: str, headers: Mapping[str, str] | None = None,
                     *, verified: bool = False, url: str | None = None) -> FetchFailure | None:
    if is_amazon_checkpoint(url) or has_checkpoint_form(html, url):
        return AmazonAccessCooldown.from_headers(headers, status)
    has_product = bool(re.search(r'id=["\'](?:productTitle|ppd|dp-container)["\']', html, re.I))
    if html_is_captcha(html):
        if status in {429, 503} or _retry_after(headers):
            return AmazonAccessCooldown.from_headers(headers, status)
        return FetchFailure("Amazon CAPTCHA/bot-check page detected.", status="temporarily_blocked",
                            reason="captcha", retryable=True, delay=120, http_status=status)
    if has_product and status not in {429, 503}:
        return None  # Some routes return an error status with a usable product document.
    if status in {429, 503}:
        return FetchFailure(f"Amazon HTTP {status}; network route needs a cooldown.", status="network_error",
                            reason=f"http_{status}", retryable=True, delay=max(30, _retry_after(headers)), http_status=status)
    soup = BeautifulSoup(html, "html.parser")
    # Amazon's Dogs error page renders its message as an image. get_text()
    # alone loses the alt text and turns a confirmed missing page into retries.
    text = " ".join([soup.get_text(" ", strip=True), *(str(image.get("alt") or "") for image in soup.select("img[alt]"))])
    text = " ".join(text.casefold().replace("’", "'").split())
    is_missing = any(marker in text for marker in (
        "sorry! we couldn't find that page", "sorry, we couldn't find that page",
        "sorry we couldn't find that page", "product not found",
    ))
    if is_missing or status == 404:
        confirmed = is_missing and (status == 404 or (verified and status in {None, 200}))
        return FetchFailure("Bỏ qua: trang sản phẩm Amazon không tồn tại (đã xác nhận nội dung trang lỗi)." if confirmed else "Amazon 404 has not been verified.",
                            status="not_found" if confirmed else "network_error",
                            reason="not_found" if confirmed else "not_found_unverified",
                            retryable=not confirmed, delay=86400 if confirmed else 30,
                            http_status=status, confirmed=confirmed)
    if status is not None and status >= 400:
        return FetchFailure(f"Amazon HTTP {status}.", status="network_error", reason=f"http_{status}",
                            retryable=True, delay=30, http_status=status)
    return None


def parser_failure(selector: str = "product") -> FetchFailure:
    return FetchFailure(f"Amazon rendered HTML does not contain the required {selector} selector.",
                        status="parser_error", reason="html_changed", retryable=False, delay=600)

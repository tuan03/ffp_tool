"""Coordinator operator boundary and durable, payload-free audit."""
from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import hmac
import re
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime

OPERATOR_SESSION_COOKIE_NAME = "ffp_operator_session"
OPERATOR_SESSION_LOGGED_OUT_VALUE = "logged_out"
_SESSION_SIGNING_DOMAIN = b"ffp-operator-session-v1"

from fastapi.responses import JSONResponse
from sqlalchemy import DateTime, Integer, String
from sqlalchemy.orm import Mapped, mapped_column
from starlette.routing import Match

from .coordinator_models import Base
from .protocol import utc_now


@dataclass(frozen=True)
class OperatorCredentials:
    username: str
    password: str = field(repr=False)

    def __post_init__(self):
        if not self.username or len(self.username) > 200 or not self.password or ":" in self.username:
            raise ValueError("Complete operator credentials are required")

    def accepts(self, authorization: str) -> bool:
        scheme, _, encoded = authorization.partition(" ")
        if scheme.lower() != "basic" or len(encoded) > 8192:
            return False
        try:
            supplied = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error):
            return False
        expected = f"{self.username}:{self.password}".encode("utf-8")
        return hmac.compare_digest(supplied, expected)

    def _session_signing_key(self) -> bytes:
        return hmac.new(
            _SESSION_SIGNING_DOMAIN,
            f"{self.username}\0{self.password}".encode("utf-8"),
            hashlib.sha256,
        ).digest()

    def create_session_token(self, *, ttl_seconds: int = 86400, now: float | None = None) -> str:
        expires_at = int((now if now is not None else time.time()) + ttl_seconds)
        signature = hmac.new(
            self._session_signing_key(),
            f"v1.{self.username}.{expires_at}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        return f"v1.{expires_at}.{signature}"

    @staticmethod
    def _extract_session_cookie(cookie_header: str) -> str:
        if not cookie_header or len(cookie_header) > 16384:
            return ""
        for segment in cookie_header.split(";"):
            key, sep, value = segment.strip().partition("=")
            if sep and key.strip() == OPERATOR_SESSION_COOKIE_NAME:
                return value.strip()
        return ""

    def accepts_cookie(self, cookie_header: str, *, now: float | None = None) -> bool:
        token = self._extract_session_cookie(cookie_header)
        if not token or token == OPERATOR_SESSION_LOGGED_OUT_VALUE or len(token) > 256:
            return False
        parts = token.split(".")
        if len(parts) != 3 or parts[0] != "v1":
            return False
        if not parts[1].isdigit() or not re.fullmatch(r"[0-9a-f]{64}", parts[2]):
            return False
        expires_at = int(parts[1])
        current_seconds = int(now if now is not None else time.time())
        if expires_at <= current_seconds:
            return False
        expected = hmac.new(
            self._session_signing_key(),
            f"v1.{self.username}.{expires_at}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        return hmac.compare_digest(parts[2], expected)

    def accepts_request(self, headers) -> bool:
        cookie_header = headers.get("cookie", "")
        if self._extract_session_cookie(cookie_header) == OPERATOR_SESSION_LOGGED_OUT_VALUE:
            return False
        return self.accepts(headers.get("authorization", "")) or self.accepts_cookie(cookie_header)


class OperatorAudit(Base):
    __tablename__ = "crawler_operator_audit"
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, index=True)
    actor: Mapped[str] = mapped_column(String(200))
    method: Mapped[str] = mapped_column(String(16))
    route: Mapped[str] = mapped_column(String(300))
    target_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    outcome: Mapped[str] = mapped_column(String(24))
    reason: Mapped[str] = mapped_column(String(64))
    status_code: Mapped[int | None] = mapped_column(Integer, nullable=True)


# High-frequency read-only polling routes still enforce full authentication,
# but skip per-poll audit writes so crawler_operator_audit does not bloat on GETs.
HIGH_FREQUENCY_READ_ONLY_AUDIT_SKIP_ROUTES = frozenset({
    "/api/v1/clients/{client_id}/commands",
    "/api/v1/crawl-jobs",
    "/api/v1/crawl-jobs/monitor",
    "/api/v1/crawl-jobs/{job_id}/summary",
    "/api/v1/crawl-jobs/{job_id}/results",
    "/api/v1/crawl-jobs/{job_id}/products/{item_id}/variants",
    "/api/v1/operator/seo-cli/{store}",
    "/api/v1/asin-discovery/{store}",
    "/api/v1/product-reviews/catalog",
    "/api/v1/product-reviews/catalog/events",
    "/api/v1/product-reviews/events",
})


def install_operator_authorization(app, sessions, credentials: OperatorCredentials | None, *,
                                   allow_anonymous: bool = False) -> None:
    @app.middleware("http")
    async def authorize(request, call_next):
        path = request.scope["path"]
        if (getattr(app.state, "agent_security", None) is not None
                and path.startswith("/api/v1/pinterest-assets/") and request.method in {"POST", "PUT"}):
            # The asset handler authenticates the agent and fences its current lease.
            return await call_next(request)
        if path in {"/api/v1/health", "/api/v1/ready", "/api/v1/agent-release", "/api/v1/operator/security"} or path.startswith(("/api/v1/worker/", "/api/v1/internal/")):
            # These have distinct worker/pipeline contracts, not operator rights.
            return await call_next(request)
        operator_authenticated = bool(credentials and credentials.accepts_request(request.headers))
        review_authorization = getattr(app.state, "review_image_authorization", None)
        bridge_authenticated = bool(callable(review_authorization) and review_authorization(
            request.scope, request.headers.get("x-bridge-token", "")))
        authenticated = operator_authenticated or bridge_authenticated
        origin = request.headers.get("origin")
        forwarded_scheme = request.headers.get("x-forwarded-proto", request.url.scheme)
        expected_origin = f"{forwarded_scheme}://{request.headers.get('host', '')}"
        unsafe_method = request.method not in {"GET", "HEAD", "OPTIONS"}
        cross_origin = unsafe_method and (
            (origin is not None and (forwarded_scheme not in {"http", "https"} or origin != expected_origin))
            or request.headers.get("sec-fetch-site") == "cross-site"
        )
        allowed = (authenticated or allow_anonymous) and not cross_origin
        denial_status = 403 if authenticated or cross_origin else 401
        denial_reason = "OPERATOR_ORIGIN_DENIED" if authenticated or cross_origin else "OPERATOR_AUTH_REQUIRED"
        route_name, target = "unmatched", None
        for route in app.router.routes:
            match, scope = route.matches(request.scope)
            if match == Match.FULL:
                route_name = getattr(route, "path", "unmatched")
                for value in scope.get("path_params", {}).values():
                    if re.fullmatch(r"[0-9a-f]{32}", str(value)):
                        target = str(value)
                        break
                break
        if allowed and not unsafe_method and route_name in HIGH_FREQUENCY_READ_ONLY_AUDIT_SKIP_ROUTES:
            request.state.operator_audit_id = None
            return await call_next(request)
        audit_id = uuid.uuid4().hex
        actor = ("review-image-bridge" if bridge_authenticated else
            credentials.username if operator_authenticated and credentials is not None else
            "public" if allow_anonymous and allowed else "unauthenticated")

        def record_audit_start() -> None:
            with sessions.begin() as session:
                session.add(OperatorAudit(id=audit_id, actor=actor,
                    method=request.method, route=route_name, target_id=target,
                    outcome="authorized" if allowed else "denied", status_code=None if allowed else denial_status,
                    reason=("PUBLIC_OPERATOR_ACCESS" if allow_anonymous and not authenticated and allowed else
                        "OPERATOR_AUTH_ACCEPTED" if allowed else denial_reason)))

        try:
            await asyncio.to_thread(record_audit_start)
        except Exception:
            # No management side effect when mandatory audit cannot be persisted.
            return JSONResponse({"error": {"code": "OPERATOR_AUDIT_UNAVAILABLE"}}, status_code=503)
        if not allowed:
            headers = {"X-Request-Id": audit_id}
            if not request.headers.get("sec-fetch-mode"):
                headers["WWW-Authenticate"] = 'Basic realm="FFP Operator"'
            return JSONResponse({"error": {"code": denial_reason}}, status_code=denial_status, headers=headers)
        try:
            request.state.operator_audit_id = audit_id
            response = await call_next(request)
        except Exception:
            # Keep the durable authorization attempt as an unknown outcome.
            return JSONResponse({"error": {"code": "OPERATOR_OPERATION_FAILED", "requestId": audit_id}}, status_code=500)

        def record_audit_outcome() -> None:
            with sessions.begin() as session:
                audit = session.get(OperatorAudit, audit_id)
                audit.outcome = "completed" if response.status_code < 400 else "rejected"
                audit.status_code = response.status_code
                if audit.reason == "OPERATOR_AUTH_ACCEPTED":
                    audit.reason = "HTTP_RESPONSE_RECORDED"

        try:
            await asyncio.to_thread(record_audit_outcome)
        except Exception:
            # Action may already have committed: never report it was rolled back.
            return JSONResponse({"error": {"code": "OPERATOR_OUTCOME_UNKNOWN", "requestId": audit_id}}, status_code=503)
        response.headers["X-Request-Id"] = audit_id
        return response

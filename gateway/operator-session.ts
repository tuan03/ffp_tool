import crypto from "node:crypto";
import type http from "node:http";

export const OPERATOR_SESSION_COOKIE_NAME = "ffp_operator_session";
export const OPERATOR_SESSION_LOGGED_OUT_VALUE = "logged_out";
export const SESSION_TTL_SECONDS = 24 * 60 * 60; // 24 hours for browser session
export const REMEMBER_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days when "remember" is checked

const SIGNING_KEY_DOMAIN = "ffp-operator-session-v1";
const MAX_LOGIN_BODY_BYTES = 4096;

function deriveSigningKey(username: string, password: string): Buffer {
  return crypto
    .createHmac("sha256", SIGNING_KEY_DOMAIN)
    .update(`${username}\0${password}`, "utf8")
    .digest();
}

function signPayload(signingKey: Buffer, username: string, expiresAtSeconds: number): string {
  return crypto
    .createHmac("sha256", signingKey)
    .update(`v1.${username}.${expiresAtSeconds}`, "utf8")
    .digest("hex");
}

export function createOperatorSessionToken(
  username: string,
  password: string,
  options?: { readonly remember?: boolean; readonly nowMs?: number },
): { readonly token: string; readonly expiresAtSeconds: number; readonly maxAgeSeconds: number | null } {
  const nowSeconds = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  const remember = Boolean(options?.remember);
  const ttlSeconds = remember ? REMEMBER_TTL_SECONDS : SESSION_TTL_SECONDS;
  const expiresAtSeconds = nowSeconds + ttlSeconds;
  const signingKey = deriveSigningKey(username, password);
  const signature = signPayload(signingKey, username, expiresAtSeconds);
  return {
    token: `v1.${expiresAtSeconds}.${signature}`,
    expiresAtSeconds,
    maxAgeSeconds: remember ? ttlSeconds : null,
  };
}

export function parseCookieValue(cookieHeader: string | string[] | undefined, name: string): string | undefined {
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader;
  if (!raw) return undefined;
  for (const segment of raw.split(";")) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    if (key === name) {
      return trimmed.slice(eqIndex + 1).trim();
    }
  }
  return undefined;
}

export function verifyOperatorSessionToken(
  token: string | undefined,
  username: string,
  password: string,
  nowMs?: number,
): boolean {
  if (!token || token.length > 256) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const expiresAtSeconds = Number(parts[1]);
  if (!Number.isSafeInteger(expiresAtSeconds) || !/^\d+$/.test(parts[1])) return false;
  const suppliedSignature = parts[2];
  if (!/^[0-9a-f]{64}$/.test(suppliedSignature)) return false;

  const nowSeconds = Math.floor((nowMs ?? Date.now()) / 1000);
  if (expiresAtSeconds <= nowSeconds) return false;

  const signingKey = deriveSigningKey(username, password);
  const expectedSignature = signPayload(signingKey, username, expiresAtSeconds);
  const suppliedBuf = Buffer.from(suppliedSignature, "utf8");
  const expectedBuf = Buffer.from(expectedSignature, "utf8");
  return suppliedBuf.length === expectedBuf.length && crypto.timingSafeEqual(suppliedBuf, expectedBuf);
}

export function isOperatorSessionLoggedOut(cookieHeader: string | string[] | undefined): boolean {
  return parseCookieValue(cookieHeader, OPERATOR_SESSION_COOKIE_NAME) === OPERATOR_SESSION_LOGGED_OUT_VALUE;
}

export function isOperatorSessionCookieAuthorized(
  cookieHeader: string | string[] | undefined,
  username: string,
  password: string,
  nowMs?: number,
): boolean {
  const token = parseCookieValue(cookieHeader, OPERATOR_SESSION_COOKIE_NAME);
  return verifyOperatorSessionToken(token, username, password, nowMs);
}

export function verifyOperatorCredentials(
  suppliedUsername: string,
  suppliedPassword: string,
  expectedUsername: string,
  expectedPassword: string,
): boolean {
  const actual = Buffer.from(`${suppliedUsername}\0${suppliedPassword}`, "utf8");
  const expected = Buffer.from(`${expectedUsername}\0${expectedPassword}`, "utf8");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function isSecureRequest(req: http.IncomingMessage): boolean {
  const forwardedProto = req.headers["x-forwarded-proto"];
  const proto = (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto)?.split(",")[0]?.trim().toLowerCase();
  if (proto === "https") return true;
  return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

export function buildSessionCookieHeader(
  token: string,
  options: { readonly maxAgeSeconds: number | null; readonly secure: boolean },
): string {
  const attributes = [
    `${OPERATOR_SESSION_COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (options.maxAgeSeconds !== null) {
    attributes.push(`Max-Age=${options.maxAgeSeconds}`);
  }
  if (options.secure) {
    attributes.push("Secure");
  }
  return attributes.join("; ");
}

export function buildClearSessionCookieHeader(secure: boolean): string {
  // Set an explicit session-scoped logout sentinel rather than deleting the cookie,
  // so browsers that still cache a legacy HTTP Basic Authorization header from an
  // earlier session stay logged out until the user submits /login again.
  const attributes = [
    `${OPERATOR_SESSION_COOKIE_NAME}=${OPERATOR_SESSION_LOGGED_OUT_VALUE}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) {
    attributes.push("Secure");
  }
  return attributes.join("; ");
}

async function readRawBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > MAX_LOGIN_BODY_BYTES) {
      throw new Error("BODY_TOO_LARGE");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function sanitizeNextPath(raw: unknown): string {
  if (typeof raw !== "string") return "/";
  const candidate = raw.trim();
  if (
    !candidate ||
    !candidate.startsWith("/") ||
    candidate.startsWith("//") ||
    candidate.startsWith("/\\") ||
    /[\r\n]/.test(candidate) ||
    candidate === "/login" ||
    candidate.startsWith("/login?") ||
    candidate.startsWith("/login.html")
  ) {
    return "/";
  }
  return candidate;
}

function sendRedirect(res: http.ServerResponse, location: string, extraHeaders?: Record<string, string>): void {
  res.statusCode = 303;
  res.setHeader("Location", location);
  res.setHeader("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }
  res.end();
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown, extraHeaders?: Record<string, string>): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }
  res.end(JSON.stringify(body));
}

export interface OperatorAuthRouteContext {
  readonly operatorUsername?: string;
  readonly operatorPassword?: string;
  readonly isAuthenticatedOperator: boolean;
  readonly hasDirectGatewayKey: boolean;
}

export async function handleOperatorAuthHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  context: OperatorAuthRouteContext,
): Promise<boolean> {
  const pathname = (req.url || "/").split("?")[0];
  if (!pathname.startsWith("/api/auth/")) return false;

  const hasOperatorAuth = Boolean(context.operatorUsername && context.operatorPassword);

  if (pathname === "/api/auth/verify") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: { code: "METHOD_NOT_ALLOWED" } });
      return true;
    }
    if (!hasOperatorAuth || context.isAuthenticatedOperator || context.hasDirectGatewayKey) {
      res.statusCode = 204;
      res.setHeader("Cache-Control", "no-store");
      res.end();
      return true;
    }
    res.statusCode = 401;
    res.setHeader("Cache-Control", "no-store");
    res.end();
    return true;
  }

  if (pathname === "/api/auth/session") {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: { code: "METHOD_NOT_ALLOWED" } });
      return true;
    }
    if (!hasOperatorAuth) {
      sendJson(res, 200, { authenticated: true, authRequired: false });
      return true;
    }
    sendJson(res, 200, {
      authenticated: context.isAuthenticatedOperator,
      authRequired: true,
      ...(context.isAuthenticatedOperator ? { username: context.operatorUsername } : {}),
    });
    return true;
  }

  if (pathname === "/api/auth/login") {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: { code: "METHOD_NOT_ALLOWED" } });
      return true;
    }
    if (req.headers["sec-fetch-site"] === "cross-site") {
      sendJson(res, 403, { error: { code: "FORBIDDEN_ORIGIN", message: "Yêu cầu không hợp lệ." } });
      return true;
    }

    const contentType = (req.headers["content-type"] || "").toLowerCase();
    const isFormSubmit = contentType.includes("application/x-www-form-urlencoded");

    if (!hasOperatorAuth || !context.operatorUsername || !context.operatorPassword) {
      if (isFormSubmit) {
        sendRedirect(res, "/");
      } else {
        sendJson(res, 200, { ok: true, authRequired: false });
      }
      return true;
    }

    let username = "";
    let password = "";
    let remember = true;
    let nextPath = "/";

    try {
      const raw = await readRawBody(req);
      if (isFormSubmit) {
        const params = new URLSearchParams(raw);
        username = (params.get("username") || "").trim();
        password = params.get("password") || "";
        const rememberRaw = params.get("remember");
        remember = rememberRaw === "1" || rememberRaw === "on" || rememberRaw === "true";
        nextPath = sanitizeNextPath(params.get("next"));
      } else {
        const trimmed = raw.trim();
        const parsed: unknown = trimmed ? JSON.parse(trimmed) : {};
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("INVALID_JSON");
        }
        const payload = parsed as Record<string, unknown>;
        username = typeof payload.username === "string" ? payload.username.trim() : "";
        password = typeof payload.password === "string" ? payload.password : "";
        remember = payload.remember !== false;
        nextPath = sanitizeNextPath(payload.next);
      }
    } catch (error) {
      const code = error instanceof Error && error.message === "BODY_TOO_LARGE" ? "PAYLOAD_TOO_LARGE" : "INVALID_INPUT";
      if (isFormSubmit) {
        sendRedirect(res, "/login?error=invalid");
      } else {
        sendJson(res, code === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
          error: { code, message: "Dữ liệu đăng nhập không hợp lệ." },
        });
      }
      return true;
    }

    const buildErrorRedirect = (errorCode: "required" | "invalid"): string => {
      const nextSuffix = nextPath && nextPath !== "/" ? `&next=${encodeURIComponent(nextPath)}` : "";
      return `/login?error=${errorCode}${nextSuffix}`;
    };

    if (!username || !password) {
      if (isFormSubmit) {
        sendRedirect(res, buildErrorRedirect("required"));
      } else {
        sendJson(res, 400, {
          error: { code: "CREDENTIALS_REQUIRED", message: "Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu." },
        });
      }
      return true;
    }

    if (!verifyOperatorCredentials(username, password, context.operatorUsername, context.operatorPassword)) {
      if (isFormSubmit) {
        sendRedirect(res, buildErrorRedirect("invalid"));
      } else {
        sendJson(res, 401, {
          error: { code: "INVALID_CREDENTIALS", message: "Tên đăng nhập hoặc mật khẩu không đúng." },
        });
      }
      return true;
    }

    const { token, maxAgeSeconds } = createOperatorSessionToken(
      context.operatorUsername,
      context.operatorPassword,
      { remember },
    );
    const cookieHeader = buildSessionCookieHeader(token, {
      maxAgeSeconds,
      secure: isSecureRequest(req),
    });
    if (isFormSubmit) {
      sendRedirect(res, nextPath, { "Set-Cookie": cookieHeader });
    } else {
      sendJson(res, 200, { ok: true, username: context.operatorUsername }, { "Set-Cookie": cookieHeader });
    }
    return true;
  }

  if (pathname === "/api/auth/logout") {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: { code: "METHOD_NOT_ALLOWED" } });
      return true;
    }
    if (req.headers["sec-fetch-site"] === "cross-site") {
      sendJson(res, 403, { error: { code: "FORBIDDEN_ORIGIN", message: "Yêu cầu không hợp lệ." } });
      return true;
    }
    const cookieHeader = buildClearSessionCookieHeader(isSecureRequest(req));
    sendJson(res, 200, { ok: true }, { "Set-Cookie": cookieHeader });
    return true;
  }

  return false;
}

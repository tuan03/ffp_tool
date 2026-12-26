import type { IncomingHttpHeaders } from "node:http";

import { SeoWorkerError } from "./protocol";
import type { WorkerLease } from "./protocol";

export const MCP_PROTOCOL_VERSION = 2 as const;
export const CLIENT_PACKAGE_VERSION = "2.0.0" as const;

export const HEADER_MCP_PROTOCOL = "x-ffp-mcp-protocol" as const;
export const HEADER_REQUEST_ID = "x-ffp-request-id" as const;
export const HEADER_CLIENT_INFO = "x-ffp-client" as const;
export const HEADER_MCP_SESSION_ID = "mcp-session-id" as const;

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0]?.trim();
  return typeof value === "string" ? value.trim() : undefined;
}

/**
 * Allows standard native MCP Streamable HTTP clients (Codex, Antigravity, MCP SDK)
 * with zero custom FFP headers, while rejecting retired local FFP Python bridges
 * (`FFP-SEO-Worker/*` / `ffp-stdio-bridge/*`) or explicit legacy protocol headers (`!= 2`).
 */
export function assertDirectMcpTransportAllowed(headers: IncomingHttpHeaders): void {
  const userAgent = firstHeader(headers["user-agent"]) ?? "";
  const clientInfo = firstHeader(headers[HEADER_CLIENT_INFO]) ?? "";
  if (/^FFP-SEO-Worker\//i.test(userAgent) || /^ffp-stdio-bridge\//i.test(clientInfo)) {
    throw new SeoWorkerError("CLIENT_BRIDGE_RETIRED");
  }
  const explicitProtocol = firstHeader(headers[HEADER_MCP_PROTOCOL]);
  if (explicitProtocol !== undefined && explicitProtocol !== "") {
    if (!/^\d+$/.test(explicitProtocol) || Number.parseInt(explicitProtocol, 10) !== MCP_PROTOCOL_VERSION) {
      throw new SeoWorkerError("CLIENT_UPGRADE_REQUIRED");
    }
  }
}

export function assertSupportedMcpProtocol(headers: IncomingHttpHeaders): number {
  const raw = firstHeader(headers[HEADER_MCP_PROTOCOL]);
  if (!raw || !/^\d+$/.test(raw)) {
    throw new SeoWorkerError("CLIENT_UPGRADE_REQUIRED");
  }
  const parsed = Number.parseInt(raw, 10);
  if (parsed !== MCP_PROTOCOL_VERSION) {
    throw new SeoWorkerError("CLIENT_UPGRADE_REQUIRED");
  }
  return parsed;
}

export function resolveMcpSessionIdFromHeaders(headers: IncomingHttpHeaders | undefined): string | undefined {
  const candidate = headers ? firstHeader(headers[HEADER_MCP_SESSION_ID]) : undefined;
  if (!candidate) return undefined;
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(candidate)) return undefined;
  return candidate;
}

export function resolveRequestIdFromHeaders(
  headers: IncomingHttpHeaders | undefined,
  fallback?: string,
): string | undefined {
  const fromHeader = headers ? firstHeader(headers[HEADER_REQUEST_ID]) : undefined;
  const candidate = fromHeader || (typeof fallback === "string" ? fallback.trim() : undefined);
  if (!candidate) return undefined;
  if (candidate.length > 200 || /[\x00-\x1f]/.test(candidate)) {
    throw new SeoWorkerError("INVALID_IDENTIFIER");
  }
  return candidate;
}

export function resolveTransportCorrelationId(
  headers: IncomingHttpHeaders | undefined,
  jsonRpcBody: unknown,
): string | undefined {
  const explicit = resolveRequestIdFromHeaders(headers);
  if (explicit) return explicit;
  const sessionId = resolveMcpSessionIdFromHeaders(headers);
  if (!sessionId) return undefined;
  if (
    typeof jsonRpcBody === "object"
    && jsonRpcBody !== null
    && !Array.isArray(jsonRpcBody)
    && "id" in jsonRpcBody
  ) {
    const rpcId = (jsonRpcBody as { readonly id?: unknown }).id;
    if (typeof rpcId === "string" || typeof rpcId === "number") {
      const token = `mcp:${sessionId}:${String(rpcId)}`;
      if (token.length <= 200 && !/[\x00-\x1f]/.test(token)) {
        return token;
      }
    }
  }
  return undefined;
}

const WORK_TOKEN_PATTERN = /^wk_([A-Za-z0-9_-]{1,160})_v([1-9]\d{0,8})$/;

export function encodeWorkToken(lease: Pick<WorkerLease, "leaseId" | "leaseVersion">): string {
  return `wk_${lease.leaseId}_v${String(lease.leaseVersion)}`;
}

export function decodeWorkToken(workToken: string): {
  readonly leaseId: string;
  readonly leaseVersion: number;
} {
  const match = WORK_TOKEN_PATTERN.exec(workToken.trim());
  if (!match || !match[1] || !match[2]) {
    throw new SeoWorkerError("INVALID_WORK_TOKEN");
  }
  const leaseVersion = Number.parseInt(match[2], 10);
  if (!Number.isSafeInteger(leaseVersion) || leaseVersion < 1) {
    throw new SeoWorkerError("INVALID_WORK_TOKEN");
  }
  return { leaseId: match[1], leaseVersion };
}

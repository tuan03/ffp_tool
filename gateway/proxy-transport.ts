import { fetch as undiciFetch, ProxyAgent } from "undici";
import { GatewayError, sanitizeErrorMessage } from "./errors";
import type { HttpTransport, StoreConfig } from "./types";

export interface ProxyTransportFactory {
  createTransport(store: StoreConfig, baseTransport?: HttpTransport): HttpTransport;
}

/**
 * Global pool caching ProxyAgent instances by normalized proxy URL
 * to reuse underlying HTTP/TLS connections across requests.
 */
export const proxyAgentPool = new Map<string, ProxyAgent>();

export function clearProxyAgentPool(): void {
  for (const agent of proxyAgentPool.values()) {
    void agent.close().catch(() => {});
  }
  proxyAgentPool.clear();
}

export function evictProxyAgent(
  proxy: string | { url: string; username?: string; password?: string },
  username?: string,
  password?: string,
): void {
  try {
    const rawUrl = typeof proxy === "string" ? proxy : proxy.url;
    if (!rawUrl) return;
    const user = (typeof proxy === "object" ? proxy.username : username) ?? "";
    const pass = (typeof proxy === "object" ? proxy.password : password) ?? "";

    const parsed = new URL(rawUrl);
    if (user) parsed.username = user;
    if (pass) parsed.password = pass;

    const normalized = parsed.toString();
    const agent = proxyAgentPool.get(normalized);
    if (agent) {
      void agent.close().catch(() => {});
      proxyAgentPool.delete(normalized);
    } else {
      // Evict any pool entry whose host and pathname match
      for (const [key, pooledAgent] of proxyAgentPool.entries()) {
        try {
          const pooledParsed = new URL(key);
          if (pooledParsed.host === parsed.host && pooledParsed.pathname === parsed.pathname) {
            void pooledAgent.close().catch(() => {});
            proxyAgentPool.delete(key);
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // Ignore invalid proxy url during eviction
  }
}

function getOrCreateProxyAgent(normalizedUrl: string): ProxyAgent {
  let agent = proxyAgentPool.get(normalizedUrl);
  if (!agent) {
    agent = new ProxyAgent(normalizedUrl);
    proxyAgentPool.set(normalizedUrl, agent);
  }
  return agent;
}

export function createStoreTransport(
  store: StoreConfig,
  baseTransport: HttpTransport = globalThis.fetch,
  proxyTransport: HttpTransport = undiciFetch as unknown as HttpTransport,
): HttpTransport {
  const proxy = store.proxy;
  if (!proxy || !proxy.url) {
    return baseTransport;
  }

  const failClosed = proxy.failClosed !== false;

  let parsed: URL;
  try {
    parsed = new URL(proxy.url);
  } catch (err: unknown) {
    const sanitizedUrl = sanitizeErrorMessage(proxy.url, "invalid-proxy-url");
    throw new GatewayError(
      `Invalid proxy URL '${sanitizedUrl}': invalid URL format`,
      "SHOPIFY_NETWORK_ERROR",
      502,
      undefined,
      err,
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new GatewayError(
      `Invalid proxy URL protocol '${parsed.protocol}': only 'http:' and 'https:' are supported`,
      "SHOPIFY_NETWORK_ERROR",
      502,
    );
  }

  if (proxy.username) {
    parsed.username = proxy.username;
  }
  if (proxy.password) {
    parsed.password = proxy.password;
  }

  const normalizedProxyUrl = parsed.toString();
  const agent = getOrCreateProxyAgent(normalizedProxyUrl);

  return async (url: string, init?: RequestInit): Promise<Response> => {
    try {
      const requestInit = {
        ...init,
        dispatcher: agent,
      };

      return await (baseTransport === globalThis.fetch
        ? proxyTransport(url, requestInit)
        : baseTransport(url, requestInit));
    } catch (proxyError: unknown) {
      if (
        (proxyError instanceof Error &&
          (proxyError.name === "AbortError" || proxyError.name === "TimeoutError")) ||
        init?.signal?.aborted
      ) {
        throw proxyError;
      }
      if (failClosed) {
        const sanitizedErr = sanitizeErrorMessage(
          proxyError instanceof Error ? proxyError.message : String(proxyError),
          "Proxy connection failed",
        );
        throw new GatewayError(
          `Proxy transport failed: ${sanitizedErr}; connection closed per fail-closed policy`,
          "SHOPIFY_NETWORK_ERROR",
          502,
          undefined,
          proxyError,
        );
      }
      return baseTransport(url, init);
    }
  };
}

export interface ProxyCheckResult {
  readonly success: boolean;
  readonly ip?: string;
  readonly country?: string;
  readonly latencyMs?: number;
  readonly error?: string;
}

/**
 * Tests an HTTP/HTTPS proxy by querying Cloudflare trace endpoint.
 * Returns public IP, country code, and latency in milliseconds.
 */
function describeProxyFailure(err: unknown): string {
  const messages: string[] = [];
  let cursor: unknown = err;
  for (let depth = 0; depth < 4 && cursor; depth++) {
    if (cursor instanceof Error) {
      const code = (cursor as { code?: unknown }).code;
      if (typeof code === "string" && code.trim()) messages.push(code.trim());
      if (cursor.message) messages.push(cursor.message);
      cursor = (cursor as { cause?: unknown }).cause;
    } else if (typeof cursor === "object" && cursor !== null) {
      const rec = cursor as Record<string, unknown>;
      if (typeof rec.code === "string" && rec.code.trim()) messages.push(rec.code.trim());
      if (typeof rec.message === "string" && rec.message.trim()) messages.push(rec.message.trim());
      cursor = rec.cause;
    } else {
      break;
    }
  }
  const combined = messages.join(" | ");
  const lowered = combined.toLowerCase();
  if (lowered.includes("407") || lowered.includes("proxy authentication")) {
    return "Lỗi HTTP 407: Sai Username/Password hoặc Proxy đã hết hạn.";
  }
  if (lowered.includes("econnrefused")) {
    return "Proxy từ chối kết nối (ECONNREFUSED) — kiểm tra IP:Port hoặc Proxy đã ngừng hoạt động.";
  }
  if (lowered.includes("enotfound") || lowered.includes("eai_again")) {
    return "Không tìm thấy địa chỉ máy chủ Proxy (lỗi DNS).";
  }
  if (lowered.includes("etimedout") || lowered.includes("connect_timeout") || lowered.includes("timeout")) {
    return "Kết nối tới Proxy bị quá thời gian (Timeout).";
  }
  if (lowered.includes("econnreset") || lowered.includes("socket") || lowered.includes("closed")) {
    return "Proxy ngắt kết nối đột ngột — thường do Proxy đã hết hạn hoặc bị chặn.";
  }
  const primary = messages.find((m) => m.toLowerCase() !== "fetch failed") ?? messages[0] ?? "Proxy connection failed";
  return sanitizeErrorMessage(primary, "Không thể kết nối tới proxy");
}

export async function checkProxyConnection(
  proxy: { url: string; username?: string; password?: string },
  timeoutMs = 8000,
): Promise<ProxyCheckResult> {
  const trimmedUrl = String(proxy.url || "").trim();
  if (!trimmedUrl) {
    return {
      success: false,
      error: "Vui lòng nhập Proxy URL.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    return {
      success: false,
      error: `Định dạng Proxy URL không hợp lệ: '${trimmedUrl}'`,
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      success: false,
      error: `Giao thức '${parsed.protocol}' không được hỗ trợ. Chỉ hỗ trợ 'http:' hoặc 'https:'`,
    };
  }

  if (proxy.username) {
    parsed.username = proxy.username;
  }
  if (proxy.password) {
    parsed.password = proxy.password;
  }

  const normalizedProxyUrl = parsed.toString();
  const agent = new ProxyAgent(normalizedProxyUrl);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  const startTime = Date.now();
  try {
    const res = await undiciFetch("https://cloudflare.com/cdn-cgi/trace", {
      dispatcher: agent,
      signal: controller.signal,
    });

    const latencyMs = Math.round(Date.now() - startTime);

    if (res.status === 407) {
      return {
        success: false,
        latencyMs,
        error: "Lỗi HTTP 407: Sai Username hoặc Password của Proxy",
      };
    }

    if (!res.ok) {
      return {
        success: false,
        latencyMs,
        error: `Proxy phản hồi HTTP ${res.status}: ${res.statusText}`,
      };
    }

    const text = await res.text();
    let ip = "";
    let country = "";
    for (const line of text.split("\n")) {
      if (line.startsWith("ip=")) {
        ip = line.slice(3).trim();
      } else if (line.startsWith("loc=")) {
        country = line.slice(4).trim();
      }
    }

    return {
      success: true,
      ip: ip || "Unknown",
      country: country || undefined,
      latencyMs,
    };
  } catch (err: unknown) {
    const latencyMs = Math.round(Date.now() - startTime);
    if (err instanceof Error && (err.name === "AbortError" || err.message.toLowerCase().includes("aborted"))) {
      return {
        success: false,
        latencyMs,
        error: `Proxy timeout sau ${timeoutMs / 1000}s (Không thể kết nối hoặc proxy quá chậm)`,
      };
    }
    return {
      success: false,
      latencyMs,
      error: describeProxyFailure(err),
    };
  } finally {
    clearTimeout(timeoutId);
    void agent.close().catch(() => {});
  }
}

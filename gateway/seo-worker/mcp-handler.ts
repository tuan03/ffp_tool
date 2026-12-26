import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod";

import type { PerformanceService } from "../seo-performance/service";

import { createWorkerMcpServer } from "./mcp-server";
import { createPerformanceMcpServer } from "./performance-mcp-server";
import { compileBootstrapPrompt } from "./prompt-compiler";
import { SeoWorkerError } from "./protocol";
import {
  assertDirectMcpTransportAllowed,
  assertSupportedMcpProtocol,
  CLIENT_PACKAGE_VERSION,
  encodeWorkToken,
  MCP_PROTOCOL_VERSION,
  resolveMcpSessionIdFromHeaders,
  resolveRequestIdFromHeaders,
  resolveTransportCorrelationId,
} from "./protocol-handshake";
import type { SeoWorkerRepository } from "./repository";
import type { WorkerWorkflow } from "./workflow";
import type { WorkerWorkflowEngine } from "./workflow-engine";

const MAX_REQUEST_BYTES = 1_000_000;
const SSE_KEEPALIVE_INTERVAL_MS = 25_000;
const SSE_PASSIVE_HEARTBEAT_INTERVAL_MS = 60_000;

const controlLeaseSchema = z.object({
  jobId: z.string().min(1).max(160),
  runId: z.string().min(1).max(160),
  sessionId: z.string().min(1).max(160),
  leaseId: z.string().min(1).max(160),
  leaseVersion: z.number().int().min(1),
  expiresAt: z.number().int().min(1),
}).strict();

const controlCapabilitiesSchema = z.object({
  modelFamily: z.string().min(1).max(80),
  maxImages: z.number().int().min(1).max(50),
  supportsRepair: z.boolean(),
  schemaVersion: z.literal("v2"),
}).strict();

const controlTokenUsageSchema = z.object({
  inputTokens: z.number().int().min(0).optional(),
  outputTokens: z.number().int().min(0).optional(),
  cachedInputTokens: z.number().int().min(0).optional(),
  totalTokens: z.number().int().min(0).optional(),
}).strict();

const heartbeatRequestSchema = z.union([
  z.object({
    action: z.literal("status"),
  }).strict(),
  z.object({
    action: z.literal("heartbeat").optional(),
    workToken: z.string().min(4).max(320),
    requestId: z.string().min(1).max(128).optional(),
  }).strict(),
]);

const controlRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("worker_status"),
    arguments: z.record(z.string(), z.unknown()).optional(),
  }).strict(),
  z.object({
    action: z.literal("worker_select_store"),
    arguments: z.object({
      storeId: z.string().min(1).max(80),
      expectedStoreId: z.string().min(1).max(80),
      requestId: z.string().min(1).max(128),
    }).strict(),
  }).strict(),
  z.object({
    action: z.literal("worker_register"),
    arguments: z.object({
      requestId: z.string().min(1).max(128),
      capabilities: controlCapabilitiesSchema.optional(),
    }).strict(),
  }).strict(),
  z.object({
    action: z.literal("run_start"),
    arguments: z.object({
      sessionId: z.string().min(1).max(160),
      targetCount: z.number().int().min(1).max(100),
      requestId: z.string().min(1).max(128),
    }).strict(),
  }).strict(),
  z.object({
    action: z.literal("run_status"),
    arguments: z.object({
      runId: z.string().min(1).max(160),
    }).strict(),
  }).strict(),
  z.object({
    action: z.literal("queue_heartbeat"),
    arguments: z.object({
      lease: controlLeaseSchema,
      requestId: z.string().min(1).max(128),
    }).strict(),
  }).strict(),
  z.object({
    action: z.literal("queue_claim_next"),
    arguments: z.object({
      sessionId: z.string().min(1).max(160),
      runId: z.string().min(1).max(160),
      jobId: z.string().min(1).max(160).optional(),
      requestId: z.string().min(1).max(128),
    }).strict(),
  }).strict(),
  z.object({
    action: z.literal("job_status"),
    arguments: z.object({
      jobId: z.string().min(1).max(160),
    }).strict(),
  }).strict(),
  z.object({
    action: z.literal("job_report_failure"),
    arguments: z.object({
      lease: controlLeaseSchema,
      code: z.string().min(1).max(64).regex(/^[A-Z][A-Z0-9_]{0,63}$/),
      retryable: z.boolean(),
      requestId: z.string().min(1).max(128),
      collectionIds: z.array(z.string().max(100).regex(/^gid:\/\/shopify\/Collection\/[0-9]+$/)).max(3).optional(),
    }).strict(),
  }).strict(),
  z.object({
    action: z.literal("run_finish"),
    arguments: z.object({
      sessionId: z.string().min(1).max(160),
      runId: z.string().min(1).max(160),
      requestId: z.string().min(1).max(128),
    }).strict(),
  }).strict(),
  z.object({
    action: z.literal("job_bootstrap_prompt"),
    arguments: z.object({
      lease: controlLeaseSchema.optional(),
    }).strict().optional(),
  }).strict(),
  z.object({
    action: z.literal("job_record_usage"),
    arguments: z.object({
      lease: controlLeaseSchema,
      tokenUsage: controlTokenUsageSchema,
    }).strict(),
  }).strict(),
]);

function mapWorkerErrorHttpStatus(code: string): number {
  if (code === "INVALID_TOKEN" || code === "TOKEN_REVOKED" || code === "TOKEN_EXPIRED") return 401;
  if (code === "STORE_ACCESS_DENIED" || code === "FORBIDDEN") return 403;
  if (code === "JOB_NOT_FOUND" || code === "RUN_NOT_FOUND" || code === "SESSION_NOT_FOUND") return 404;
  if (
    code === "STALE_LEASE" ||
    code === "SESSION_CLOSED" ||
    code === "RUN_NOT_RUNNING" ||
    code === "VERSION_CONFLICT" ||
    code === "STORE_MISMATCH" ||
    code === "JOB_NOT_EDITABLE" ||
    code === "REPAIR_LIMIT_REACHED" ||
    code === "IDEMPOTENCY_CONFLICT"
  ) {
    return 409;
  }
  return 422;
}

function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  message: string,
  data?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...(extraHeaders ?? {}),
  });
  res.end(JSON.stringify({
    jsonrpc: "2.0",
    id: null,
    error: {
      code: -32000,
      message,
      ...(data ? { data } : {}),
    },
  }));
}

function sendHttpError(res: ServerResponse, status: number, code: string, message?: string): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({
    error: {
      code,
      ...(message ? { message } : {}),
    },
  }));
}

function sendHttpOk(res: ServerResponse, result: unknown): void {
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ ok: true, result }));
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly status: number; readonly code: string }
> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_REQUEST_BYTES) {
      return { ok: false, status: 413, code: "REQUEST_TOO_LARGE" };
    }
    chunks.push(bytes);
  }
  try {
    const raw = Buffer.concat(chunks).toString("utf8");
    return { ok: true, body: raw ? JSON.parse(raw) : {} };
  } catch {
    return { ok: false, status: 400, code: "INVALID_JSON" };
  }
}

function readHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  if (Array.isArray(value) && typeof value[0] === "string" && value[0].trim().length > 0) return value[0].trim();
  return undefined;
}

async function authenticateMcpBearer(
  req: IncomingMessage,
  repository: SeoWorkerRepository,
  options: { readonly requireExplicitV2Header?: boolean } = {},
): Promise<
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly detail?: Record<string, unknown> }
> {
  const match = /^Bearer (ffp_worker_[A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? "");
  if (!match || !match[1]) {
    return { ok: false, status: 401, code: "INVALID_TOKEN" };
  }
  const token = match[1];
  try {
    await repository.identify(token);
  } catch (error) {
    if (error instanceof SeoWorkerError) {
      await repository.metrics.record(token, error.code);
      return { ok: false, status: 401, code: error.code };
    }
    return { ok: false, status: 503, code: "WORKER_UNAVAILABLE" };
  }
  try {
    if (options.requireExplicitV2Header) {
      assertSupportedMcpProtocol(req.headers);
    } else {
      assertDirectMcpTransportAllowed(req.headers);
    }
  } catch (error) {
    const code = error instanceof SeoWorkerError ? error.code : "CLIENT_UPGRADE_REQUIRED";
    return {
      ok: false,
      status: code === "CLIENT_BRIDGE_RETIRED" ? 410 : 426,
      code,
      detail: {
        code,
        message: code === "CLIENT_BRIDGE_RETIRED"
          ? "FFP Python STDIO bridge (ffp_worker.py) is retired. Connect Codex or Antigravity directly via Streamable HTTP."
          : "Unsupported MCP protocol header. Connect directly with standard MCP Streamable HTTP.",
        requiredProtocol: MCP_PROTOCOL_VERSION,
        minClientVersion: CLIENT_PACKAGE_VERSION,
      },
    };
  }
  return { ok: true, token };
}

function isInitializeMessage(body: unknown): boolean {
  const check = (item: unknown): boolean =>
    typeof item === "object"
    && item !== null
    && (item as { readonly method?: unknown }).method === "initialize";
  return Array.isArray(body) ? body.some(check) : check(body);
}

function ensureStreamableAcceptHeader(req: IncomingMessage): void {
  const current = readHeaderValue(req.headers.accept) ?? "";
  if (!current.includes("application/json") || !current.includes("text/event-stream")) {
    req.headers.accept = "application/json, text/event-stream";
  }
}

function handlePassiveSseStream(
  req: IncomingMessage,
  res: ServerResponse,
  repository: SeoWorkerRepository,
  token: string,
  enableLeaseRenewal: boolean,
): void {
  const accept = readHeaderValue(req.headers.accept) ?? "";
  if (!accept.includes("text/event-stream")) {
    sendJsonRpcError(res, 405, "METHOD_NOT_ALLOWED", undefined, { Allow: "GET, POST, DELETE" });
    return;
  }
  const sessionId = resolveMcpSessionIdFromHeaders(req.headers);
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
  });
  res.write(": connected\n\n");

  const keepAliveTimer = setInterval(() => {
    if (!res.writableEnded) {
      res.write(": keepalive\n\n");
    }
  }, SSE_KEEPALIVE_INTERVAL_MS);
  keepAliveTimer.unref?.();

  const heartbeatTimer = enableLeaseRenewal
    ? setInterval(() => {
        void repository.heartbeatActiveTokenLease(token).catch(() => {
          // If token is revoked or lease expired, next tool call will report the exact error.
        });
      }, SSE_PASSIVE_HEARTBEAT_INTERVAL_MS)
    : undefined;
  heartbeatTimer?.unref?.();

  const cleanup = () => {
    clearInterval(keepAliveTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

export async function handleWorkerMcp(
  req: IncomingMessage,
  res: ServerResponse,
  repository: SeoWorkerRepository,
  engine: WorkerWorkflowEngine,
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
    sendJsonRpcError(res, 405, "METHOD_NOT_ALLOWED", undefined, { Allow: "GET, POST, DELETE" });
    return;
  }
  const auth = await authenticateMcpBearer(req, repository);
  if (!auth.ok) {
    const authHeaders = auth.status === 401 ? { "WWW-Authenticate": "Bearer" } : undefined;
    sendJsonRpcError(res, auth.status, auth.code, auth.detail, authHeaders);
    return;
  }

  if (req.method === "GET") {
    handlePassiveSseStream(req, res, repository, auth.token, true);
    return;
  }

  if (req.method === "DELETE") {
    try {
      await repository.closeActiveTokenSession(auth.token);
      res.writeHead(200, { "Cache-Control": "no-store" });
      res.end();
    } catch {
      sendJsonRpcError(res, 503, "WORKER_UNAVAILABLE");
    }
    return;
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    sendJsonRpcError(res, parsed.status, parsed.code);
    return;
  }

  const incomingSessionId = resolveMcpSessionIdFromHeaders(req.headers);
  const effectiveSessionId = incomingSessionId ?? (isInitializeMessage(parsed.body) ? randomUUID() : undefined);
  if (effectiveSessionId) {
    res.setHeader("Mcp-Session-Id", effectiveSessionId);
  }

  const correlationId = resolveTransportCorrelationId(req.headers, parsed.body);
  const assignedWorkToken = readHeaderValue(req.headers["x-ffp-assigned-work-token"]);
  const server = createWorkerMcpServer(repository, engine, auth.token, {
    mode: assignedWorkToken ? "seo_cli" : "interactive",
    ...(assignedWorkToken ? { assignedWorkToken } : {}),
    getTransportRequestId: () => correlationId,
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    ensureStreamableAcceptHeader(req);
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed.body);
  } catch {
    if (!res.headersSent) sendJsonRpcError(res, 500, "WORKER_UNAVAILABLE");
  } finally {
    await transport.close();
    await server.close();
  }
}

export async function handlePerformanceMcp(
  req: IncomingMessage,
  res: ServerResponse,
  repository: SeoWorkerRepository,
  performance: () => PerformanceService | undefined,
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
    sendJsonRpcError(res, 405, "METHOD_NOT_ALLOWED", undefined, { Allow: "GET, POST, DELETE" });
    return;
  }
  const auth = await authenticateMcpBearer(req, repository);
  if (!auth.ok) {
    const authHeaders = auth.status === 401 ? { "WWW-Authenticate": "Bearer" } : undefined;
    sendJsonRpcError(res, auth.status, auth.code, auth.detail, authHeaders);
    return;
  }

  if (req.method === "GET") {
    handlePassiveSseStream(req, res, repository, auth.token, false);
    return;
  }

  if (req.method === "DELETE") {
    res.writeHead(200, { "Cache-Control": "no-store" });
    res.end();
    return;
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    sendJsonRpcError(res, parsed.status, parsed.code);
    return;
  }

  const incomingSessionId = resolveMcpSessionIdFromHeaders(req.headers);
  const effectiveSessionId = incomingSessionId ?? (isInitializeMessage(parsed.body) ? randomUUID() : undefined);
  if (effectiveSessionId) {
    res.setHeader("Mcp-Session-Id", effectiveSessionId);
  }

  const correlationId = resolveTransportCorrelationId(req.headers, parsed.body);
  const server = createPerformanceMcpServer(repository, auth.token, performance, () => correlationId);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    ensureStreamableAcceptHeader(req);
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed.body);
  } catch {
    if (!res.headersSent) sendJsonRpcError(res, 500, "WORKER_UNAVAILABLE");
  } finally {
    await transport.close();
    await server.close();
  }
}

export async function handleWorkerHeartbeat(
  req: IncomingMessage,
  res: ServerResponse,
  repository: SeoWorkerRepository,
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    sendHttpError(res, 405, "METHOD_NOT_ALLOWED");
    return;
  }
  const auth = await authenticateMcpBearer(req, repository);
  if (!auth.ok) {
    sendHttpError(res, auth.status, auth.code, typeof auth.detail?.message === "string" ? auth.detail.message : undefined);
    return;
  }
  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    sendHttpError(res, parsed.status, parsed.code);
    return;
  }
  const validated = heartbeatRequestSchema.safeParse(parsed.body);
  if (!validated.success) {
    sendHttpError(res, 400, "INVALID_HEARTBEAT_PAYLOAD");
    return;
  }
  try {
    if ("action" in validated.data && validated.data.action === "status") {
      sendHttpOk(res, await repository.identify(auth.token));
      return;
    }
    const requestId = validated.data.requestId ?? resolveRequestIdFromHeaders(req.headers);
    const renewed = await repository.heartbeatWorkToken(auth.token, validated.data.workToken, requestId);
    sendHttpOk(res, renewed);
  } catch (error) {
    if (error instanceof SeoWorkerError) {
      await repository.metrics.record(auth.token, error.code);
      sendHttpError(res, mapWorkerErrorHttpStatus(error.code), error.code, error.message);
      return;
    }
    sendHttpError(res, 503, "WORKER_UNAVAILABLE");
  }
}

export async function handleWorkerControl(
  req: IncomingMessage,
  res: ServerResponse,
  repository: SeoWorkerRepository,
  workflow: WorkerWorkflow,
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    sendHttpError(res, 405, "METHOD_NOT_ALLOWED");
    return;
  }
  if (readHeaderValue(req.headers["x-ffp-agent"]) !== "1") {
    sendHttpError(res, 403, "FORBIDDEN");
    return;
  }
  const auth = await authenticateMcpBearer(req, repository, { requireExplicitV2Header: true });
  if (!auth.ok) {
    sendHttpError(res, auth.status, auth.code, typeof auth.detail?.message === "string" ? auth.detail.message : undefined);
    return;
  }
  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    sendHttpError(res, parsed.status, parsed.code);
    return;
  }
  const validated = controlRequestSchema.safeParse(parsed.body);
  if (!validated.success) {
    sendHttpError(res, 400, "INVALID_CONTROL_PAYLOAD");
    return;
  }
  try {
    const command = validated.data;
    switch (command.action) {
      case "worker_status":
        sendHttpOk(res, await repository.identify(auth.token));
        return;
      case "worker_select_store":
        sendHttpOk(
          res,
          await repository.selectStore(
            auth.token,
            command.arguments.storeId,
            command.arguments.expectedStoreId,
            command.arguments.requestId,
          ),
        );
        return;
      case "worker_register":
        sendHttpOk(
          res,
          await repository.register(auth.token, command.arguments.requestId),
        );
        return;
      case "run_start":
        sendHttpOk(
          res,
          await repository.startRun(
            auth.token,
            command.arguments.sessionId,
            command.arguments.targetCount,
            command.arguments.requestId,
          ),
        );
        return;
      case "run_status":
        sendHttpOk(res, await repository.runStatus(auth.token, command.arguments.runId));
        return;
      case "queue_heartbeat":
        sendHttpOk(
          res,
          await repository.heartbeat(auth.token, command.arguments.lease, command.arguments.requestId),
        );
        return;
      case "queue_claim_next":
        sendHttpOk(
          res,
          await repository.claim(
            auth.token,
            command.arguments.sessionId,
            command.arguments.runId,
            command.arguments.requestId,
            command.arguments.jobId,
          ),
        );
        return;
      case "job_status": {
        const status = await repository.jobResult(auth.token, command.arguments.jobId);
        sendHttpOk(res, {
          ...status,
          bootstrapPrompt: compileBootstrapPrompt("seo_cli"),
        });
        return;
      }
      case "job_report_failure": {
        const collections = command.arguments.collectionIds?.length
          ? await workflow.classificationCollectionDetails(auth.token, command.arguments.collectionIds)
          : undefined;
        sendHttpOk(
          res,
          await repository.release(
            auth.token,
            command.arguments.lease,
            {
              code: command.arguments.code,
              retryable: command.arguments.retryable,
              requestId: command.arguments.requestId,
              collectionIds: command.arguments.collectionIds,
            },
            collections,
          ),
        );
        return;
      }
      case "run_finish":
        sendHttpOk(
          res,
          await repository.finishRun(
            auth.token,
            command.arguments.sessionId,
            command.arguments.runId,
            command.arguments.requestId,
          ),
        );
        return;
      case "job_bootstrap_prompt": {
        const lease = command.arguments?.lease;
        sendHttpOk(res, {
          prompt: compileBootstrapPrompt("seo_cli"),
          ...(lease ? { workToken: encodeWorkToken(lease) } : {}),
        });
        return;
      }
      case "job_record_usage": {
        const usageRecord: Record<string, number> = {};
        for (const [key, val] of Object.entries(command.arguments.tokenUsage)) {
          if (typeof val === "number") usageRecord[key] = val;
        }
        await repository.recordAttemptUsage(
          auth.token,
          command.arguments.lease.jobId,
          command.arguments.lease.leaseVersion,
          usageRecord,
        );
        sendHttpOk(res, { recorded: true });
        return;
      }
    }
  } catch (error) {
    if (error instanceof SeoWorkerError) {
      await repository.metrics.record(auth.token, error.code);
      sendHttpError(res, mapWorkerErrorHttpStatus(error.code), error.code, error.message);
      return;
    }
    sendHttpError(res, 503, "WORKER_UNAVAILABLE");
  }
}

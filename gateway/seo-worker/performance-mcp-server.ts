import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";

import { registerPerformanceTools } from "../seo-performance/mcp-tools";
import type { PerformanceService } from "../seo-performance/service";

import { compilePerformanceAuditPrompt, PERFORMANCE_SERVER_INSTRUCTIONS } from "./prompt-compiler";
import { SeoWorkerError } from "./protocol";
import type { SeoWorkerRepository } from "./repository";

const storeLabel = z.string().min(1).max(200);

async function executeAuditCall(
  operation: () => Promise<unknown>,
  observe: (code: string) => Promise<void>,
): Promise<CallToolResult> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await operation()) }] };
  } catch (error) {
    const code = error instanceof SeoWorkerError ? error.code : "SEO_PERFORMANCE_REQUEST_FAILED";
    await observe(code);
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code } }) }] };
  }
}

export function createPerformanceMcpServer(
  repository: SeoWorkerRepository,
  token: string,
  performance: () => PerformanceService | undefined,
  getTransportRequestId: () => string | undefined = () => undefined,
): McpServer {
  const safe = (operation: () => Promise<unknown>): Promise<CallToolResult> =>
    executeAuditCall(operation, code => repository.metrics.record(token, code));

  const server = new McpServer(
    { name: "ffp-seo-performance", version: "2.0.0" },
    { instructions: PERFORMANCE_SERVER_INSTRUCTIONS },
  );

  const readonlyAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const writeAnnotations = {
    ...readonlyAnnotations,
    readOnlyHint: false,
  };

  server.registerTool(
    "audit_worker_status",
    {
      description: "Read the authenticated worker identity, authorized stores, and currently selected storeId for SEO Performance auditing.",
      inputSchema: {},
      annotations: readonlyAnnotations,
    },
    () => safe(() => repository.identify(token)),
  );

  server.registerTool(
    "audit_select_store",
    {
      description: "Switch the selected storeId for SEO Performance auditing when no active Queue run or lease is busy. Pass current storeId from audit_worker_status as expectedStoreId.",
      inputSchema: {
        storeId: storeLabel,
        expectedStoreId: storeLabel,
      },
      annotations: writeAnnotations,
    },
    input =>
      safe(() =>
        repository.selectStore(
          token,
          input.storeId,
          input.expectedStoreId,
          getTransportRequestId() ?? randomUUID(),
        ),
      ),
  );

  registerPerformanceTools(server, "", "", performance, () => repository.identify(token));

  server.registerPrompt(
    "seo_audit_store",
    {
      title: "Audit Store SEO Performance & Search Console",
      description: "Evaluate Google Search Console performance and page evidence for a target storeId and save grounded recommendations.",
      argsSchema: {
        storeId: z.string().trim().min(1).max(120).describe("Target Shopify storeId"),
        focusUrl: z.string().trim().url().max(2000).optional().describe("Optional specific product/page URL to inspect"),
      },
    },
    ({ storeId, focusUrl }) => ({
      description: `Audit SEO Performance for ${storeId}`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: compilePerformanceAuditPrompt(storeId, focusUrl),
          },
        },
      ],
    }),
  );

  return server;
}

export const CODEX_TOKEN_ENV_VAR = "FFP_SEO_WORKER_TOKEN" as const;
export const DEFAULT_TOKEN_PLACEHOLDER = "<DÁN_BEARER_TOKEN_VÀO_ĐÂY>" as const;

function normalizeOrigin(origin?: string): string {
  const cleaned = (origin ?? "").trim().replace(/\/+$/, "");
  if (cleaned && /^https?:\/\/[^\s/]+$/i.test(cleaned)) return cleaned;
  return "https://ffp.b6-team.com";
}

export function getDirectMcpEndpoints(origin?: string): {
  readonly queueUrl: string;
  readonly performanceUrl: string;
} {
  const base = normalizeOrigin(origin);
  return {
    queueUrl: `${base}/mcp/seo-worker`,
    performanceUrl: `${base}/mcp/seo-performance`,
  };
}

export function createCodexDirectMcpCommands(options: {
  readonly origin?: string;
  readonly includePerformance?: boolean;
} = {}): string {
  const { queueUrl, performanceUrl } = getDirectMcpEndpoints(options.origin);
  const lines = [
    `codex mcp add ffp_seo_worker --url ${queueUrl} --bearer-token-env-var ${CODEX_TOKEN_ENV_VAR}`,
  ];
  if (options.includePerformance) {
    lines.push(
      `codex mcp add ffp_seo_performance --url ${performanceUrl} --bearer-token-env-var ${CODEX_TOKEN_ENV_VAR}`,
    );
  }
  return lines.join("\n");
}

export function createCodexEnvSetupSnippet(options: {
  readonly platform: "windows" | "posix";
  readonly tokenValue?: string;
}): string {
  const value = options.tokenValue?.trim() || DEFAULT_TOKEN_PLACEHOLDER;
  if (options.platform === "windows") {
    return `setx ${CODEX_TOKEN_ENV_VAR} "${value}"`;
  }
  return `export ${CODEX_TOKEN_ENV_VAR}="${value}"`;
}

export function createAntigravityDirectMcpCommands(options: {
  readonly origin?: string;
  readonly tokenValue?: string;
  readonly includePerformance?: boolean;
} = {}): string {
  const { queueUrl, performanceUrl } = getDirectMcpEndpoints(options.origin);
  const token = options.tokenValue?.trim() || DEFAULT_TOKEN_PLACEHOLDER;
  const lines = [
    `agy mcp add --header "Authorization: Bearer ${token}" ffp-seo-worker ${queueUrl}`,
  ];
  if (options.includePerformance) {
    lines.push(
      `agy mcp add --header "Authorization: Bearer ${token}" ffp-seo-performance ${performanceUrl}`,
    );
  }
  return lines.join("\n");
}

export function createAntigravityMcpConfigJson(options: {
  readonly origin?: string;
  readonly tokenValue?: string;
  readonly includePerformance?: boolean;
} = {}): string {
  const { queueUrl, performanceUrl } = getDirectMcpEndpoints(options.origin);
  const token = options.tokenValue?.trim() || DEFAULT_TOKEN_PLACEHOLDER;
  const mcpServers: Record<string, unknown> = {
    "ffp-seo-worker": {
      serverUrl: queueUrl,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  };
  if (options.includePerformance) {
    mcpServers["ffp-seo-performance"] = {
      serverUrl: performanceUrl,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    };
  }
  return JSON.stringify({ mcpServers }, null, 2);
}

export function createAgentPrompt({ storeId, target, runId }: {
  readonly storeId: string;
  readonly target: number;
  readonly runId?: string;
}): string {
  if (!runId && (!Number.isSafeInteger(target) || target < 1)) return "";
  return [
    "Sử dụng kết nối MCP trực tiếp ffp_seo_worker (hoặc ffp-seo-worker).",
    runId
      ? `Tiếp tục phiên ${JSON.stringify(runId)} của store ${JSON.stringify(storeId)} bằng queue_claim_workspace (truyền storeId=${JSON.stringify(storeId)}, resumeRunId=${JSON.stringify(runId)}), chỉ xử lý phần còn thiếu; không tạo phiên mới.`
      : `Xử lý SEO cho ${target} sản phẩm trong Queue của store ${JSON.stringify(storeId)} bằng queue_claim_workspace (truyền storeId=${JSON.stringify(storeId)}, targetCount=${target}), chỉ tạo bản nháp chờ duyệt.`,
    "Xử lý từng sản phẩm một trong ngữ cảnh độc lập (ủy quyền mỗi sản phẩm cho một subagent sạch nếu có, hoặc xóa bỏ toàn bộ dữ liệu sản phẩm trước) và làm đúng theo nextAction của Server.",
    "Chỉ tính hoàn thành khi trạng thái đạt COMPLETED (REVIEW_READY). Không phê duyệt hoặc đồng bộ lên Shopify; không hỏi token trong chat.",
    "Nếu bị gián đoạn, báo ID phiên (runId) và số sản phẩm đã hoàn thành để tiếp tục sau.",
  ].join("\n\n");
}

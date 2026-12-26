import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CODEX_TOKEN_ENV_VAR,
  createAgentPrompt,
  createAntigravityDirectMcpCommands,
  createAntigravityMcpConfigJson,
  createCodexDirectMcpCommands,
  createCodexEnvSetupSnippet,
  DEFAULT_TOKEN_PLACEHOLDER,
} from "../ui/agent-prompt";

test("Vietnamese direct-MCP prompt targets store and count without requiring local SKILL.md or leaking tokens", () => {
  const prompt = createAgentPrompt({ storeId: "demo", target: 10 });
  assert.match(prompt, /10 sản phẩm/);
  assert.match(prompt, /"demo"/);
  assert.match(prompt, /ffp_seo_worker/);
  assert.match(prompt, /queue_claim_workspace/);
  assert.doesNotMatch(prompt, /\$ffp-seo/);
  assert.doesNotMatch(prompt, /ffp_worker_/);
  assert.match(prompt, /Không phê duyệt hoặc đồng bộ lên Shopify/);
  assert.match(createAgentPrompt({ storeId: "second", target: 50 }), /50 sản phẩm.*"second"/);
  for (const target of [0, -1, 1.5, NaN, Infinity]) {
    assert.equal(createAgentPrompt({ storeId: "demo", target }), "");
  }
});

test("resume prompt identifies the existing runId via queue_claim_workspace without requesting a fresh target", () => {
  const prompt = createAgentPrompt({ storeId: "demo", target: 50, runId: "saved-run" });
  assert.match(prompt, /Tiếp tục phiên "saved-run"/);
  assert.match(prompt, /resumeRunId="saved-run"/);
  assert.match(prompt, /chỉ xử lý phần còn thiếu/);
  assert.doesNotMatch(prompt, /50 sản phẩm/);
});

test("Codex and Antigravity direct setup helpers use standard Streamable HTTP without embedding plaintext tokens in codex config", () => {
  const codexCmd = createCodexDirectMcpCommands({ origin: "https://ffp.example.com", includePerformance: true });
  assert.match(codexCmd, /codex mcp add ffp_seo_worker --url https:\/\/ffp\.example\.com\/mcp\/seo-worker --bearer-token-env-var FFP_SEO_WORKER_TOKEN/);
  assert.match(codexCmd, /codex mcp add ffp_seo_performance --url https:\/\/ffp\.example\.com\/mcp\/seo-performance --bearer-token-env-var FFP_SEO_WORKER_TOKEN/);
  assert.doesNotMatch(codexCmd, /ffp_worker_[A-Za-z0-9]/);

  const envMasked = createCodexEnvSetupSnippet({ platform: "windows" });
  assert.ok(envMasked.includes(CODEX_TOKEN_ENV_VAR));
  assert.ok(envMasked.includes(DEFAULT_TOKEN_PLACEHOLDER));

  const agyCmd = createAntigravityDirectMcpCommands({ origin: "https://ffp.example.com" });
  assert.match(agyCmd, /agy mcp add --header "Authorization: Bearer /);
  assert.ok(agyCmd.includes(DEFAULT_TOKEN_PLACEHOLDER));

  const agyJson = JSON.parse(createAntigravityMcpConfigJson({ origin: "https://ffp.example.com", includePerformance: true })) as {
    mcpServers: Record<string, { serverUrl: string; headers: { Authorization: string } }>;
  };
  assert.equal(agyJson.mcpServers["ffp-seo-worker"]?.serverUrl, "https://ffp.example.com/mcp/seo-worker");
  assert.equal(agyJson.mcpServers["ffp-seo-performance"]?.serverUrl, "https://ffp.example.com/mcp/seo-performance");
  assert.ok(agyJson.mcpServers["ffp-seo-worker"]?.headers.Authorization.includes(DEFAULT_TOKEN_PLACEHOLDER));
});

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { CustomGptQueue } from "../custom-gpt-seo/queue";
import { createExternalSeoWorkflow } from "../custom-gpt-seo/workflow";
import { startGatewayServer } from "../server";

import { createTestEnqueue } from "./seo-v2-fixtures";

function object(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function enqueueProduct(queue: CustomGptQueue, provider: "custom_gpt" | "codex_mcp", sourceIdentity: string, batchSize = 5) {
  return queue.enqueue({
    ...createTestEnqueue({
      storeId: "capozen",
      sourceIdentity,
      productId: sourceIdentity,
      original: { sourceIdentity, handle: `${provider}-product` },
      input: { niche: "home", images: [{ id: "front", url: "https://cdn.shopify.com/front.png" }] },
    }),
    settings: {
      provider,
      batchSize,
      version: 1,
      language: "en-US",
      instructions: "Use grounded facts only.",
    },
  });
}

test("legacy /mcp/gpt-seo endpoint returns 410 WORKER_CLIENT_UPGRADE_REQUIRED after v2 hard cutover", async () => {
  const server = startGatewayServer({ port: 0, host: "127.0.0.1", authToken: "test-gateway-key" });
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp/gpt-seo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(response.status, 410);
    const body = object(await response.json());
    assert.equal(object(body.error).code, "WORKER_CLIENT_UPGRADE_REQUIRED");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("Auto SEO policy rejections are not saved and fence changed payloads by request ID", async () => {
  const db = new DatabaseSync(":memory:");
  const queue = new CustomGptQueue(db);
  const job = enqueueProduct(queue, "codex_mcp", "codex-conflict");
  const workflow = createExternalSeoWorkflow({
    queue,
    research: async () => ({ decor: ["decor product"] }),
    checkKeywords: async keywords => ({
      revision: 1,
      previousKeywords: [],
      autoSeoDecision: { approvedKeywords: [], discardedKeywords: keywords, conflictReasons: { "owned keyword": "unsupported" } },
      conflicts: keywords.map(keyword => ({
        keyword,
        matches: [{ url: "https://example.test/owned", primaryKeyword: "owned keyword" }],
      })),
      semanticMode: "local_with_gpt_review" as const,
    }),
  });
  const batch = await workflow.claim("capozen", "codex_mcp", "codex_mcp:default", "conflict-claim");
  const lease = { jobId: job.id, batchId: batch.id, leaseToken: batch.leaseToken };
  const analysis = {
    physicalProductIdentity: "decor product",
    visualEntities: "geometric detail",
    sceneContext: "plain background",
    identityCandidates: ["decor product"],
    excludedSceneEntities: [],
    confidence: 0.9,
    reviewRequired: false,
    typography: { visibleTexts: [], styleSummary: "no visible text" },
    shoppingContext: { targetAudience: [], suitableOccasions: [], useCases: [], buyerIntentKeywords: [] },
    evidence: [{ imageId: "front", observation: "Geometric detail" }],
  };
  await workflow.saveAnalysis("capozen", "codex_mcp", { ...lease, requestId: "conflict-analysis", analysis });
  await workflow.research("capozen", "codex_mcp", { ...lease, requestId: "conflict-research", seeds: ["decor"] });

  try {
    const conflict = await workflow.chooseKeywords("capozen", "codex_mcp", {
      ...lease,
      requestId: "conflict-keywords",
      keywords: ["owned keyword"],
      reason: "Candidate keyword",
    });
    assert.equal(object(conflict).saved, false);
    assert.equal(queue.get("capozen", job.id).checkpoints.keywords, undefined);
    await assert.rejects(workflow.chooseKeywords("capozen", "codex_mcp", {
      ...lease,
      requestId: "conflict-keywords",
      keywords: ["changed keyword"],
      reason: "Changed payload",
    }), /idempotency/i);
  } finally {
    db.close();
  }
});

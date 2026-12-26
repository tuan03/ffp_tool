import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";

import { PGlite } from "@electric-sql/pglite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

import type { GptSeoJob } from "../../src/modules/custom-gpt-seo";
import { FileSeoConflictCorpus, finalizeExternalSeo, resolveStoreProfile } from "../../src/modules/seo-content";
import { getQueueSchemaSql } from "../custom-gpt-seo/postgres-database";
import { type AutoSeoTagContext, autoSeoTagContextHash } from "../seo-worker/auto-seo-tags";
import { categoryMetafieldContextHash } from "../seo-worker/category-metafields";
import { handlePerformanceMcp, handleWorkerMcp } from "../seo-worker/mcp-handler";
import { SeoWorkerRepository } from "../seo-worker/repository";
import { createWorkerWorkflowEngine } from "../seo-worker/workflow-engine";

const GROUNDED_SUMMARY_45_WORDS =
  "This botanical floral bedding set showcases navy and cream blossoms in a balanced decorative composition designed for everyday bedroom styling, guest areas, and visual home accents while highlighting coordinated floral motifs across clear geometric borders and classic quilt-inspired panels across the cover.";

const GROUNDED_SUMMARY_45_WORDS_PRODUCT_2 =
  "This cream floral bedding set showcases soft ivory blossoms and warm neutral botanical branches in a balanced decorative composition designed for everyday bedroom styling, guest areas, and visual home accents while highlighting coordinated floral panels across classic quilt-inspired bedroom layers and borders.";

function createPgliteRepository(pg: PGlite): SeoWorkerRepository {
  return new SeoWorkerRepository({
    transaction: operation =>
      pg.transaction(tx =>
        operation({
          query: async (sql, values) => ({
            rows: (await tx.query<Record<string, unknown>>(sql, values ? [...values] : undefined)).rows,
          }),
        }),
      ),
  });
}

function parseEnvelope(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  assert.notEqual(result.isError, true, `Unexpected MCP tool error: ${JSON.stringify(result.content)}`);
  const textBlock = (result.content as readonly { type: string; text?: string }[]).find(block => block.type === "text");
  assert.ok(textBlock?.text, "Expected JSON text block in MCP response");
  return JSON.parse(textBlock.text) as Record<string, unknown>;
}

test("Direct Streamable HTTP MCP: zero custom headers, server instructions & prompts, lossless 7.2 MB image batching, epoch idempotency, and server restart recovery", async () => {
  const pg = await PGlite.create();
  const tempDir = mkdtempSync(path.join(tmpdir(), "ffp-direct-mcp-"));
  const corpus = new FileSeoConflictCorpus({ filePath: path.join(tempDir, "corpus.json"), maxRegisteredKeywordsPerProduct: 128 });
  await pg.exec(getQueueSchemaSql("public"));
  const repository = createPgliteRepository(pg);

  const storeId = "jeminise";
  const profile = resolveStoreProfile({ storeId, siteDomain: "jeminise.com" });
  assert.ok(profile);

  // Two large original lossless images (3.6 MB each => ~4.8 MB base64 each, exceeding 4.5 MB single-batch cap)
  const largeImage1 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(3_600_000)]);
  const largeImage2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(3_600_000)]);
  const smallImage = Buffer.from("small-png-bytes-product-2");
  const sha1 = createHash("sha256").update(largeImage1).digest("hex");
  const sha2 = createHash("sha256").update(largeImage2).digest("hex");

  const imageMap = new Map<string, Buffer>([
    ["https://cdn.shopify.com/p1-img1.png", largeImage1],
    ["https://cdn.shopify.com/p1-img2.png", largeImage2],
    ["https://cdn.shopify.com/p2-img1.png", smallImage],
  ]);

  const job1: GptSeoJob = {
    id: "direct-job-1",
    storeId,
    source: "auto_seo",
    sourceIdentity: "901",
    status: "PENDING",
    inputHash: "hash-901",
    createdAt: 1000,
    updatedAt: 1000,
    settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "en-US", instructions: "" },
    checkpoints: {},
    input: {
      niche: "Bedding",
      storeProfile: profile,
      images: [
        { id: "img-main-1", url: "https://cdn.shopify.com/p1-img1.png" },
        { id: "img-detail-2", url: "https://cdn.shopify.com/p1-img2.png" },
      ],
    },
    original: {
      updatedAt: "2026-12-01T00:00:00Z",
      handle: "navy-botanical-bedding",
      images: [
        { id: "gid://shopify/MediaImage/9011", url: "https://cdn.shopify.com/p1-img1.png" },
        { id: "gid://shopify/MediaImage/9012", url: "https://cdn.shopify.com/p1-img2.png" },
      ],
    },
    execution: {
      storeId,
      productId: "901",
      source: "auto_seo",
      sourceIdentity: "901",
      providerId: "codex_mcp",
      pipelineVersion: "seo-worker-v2",
      originalSnapshot: {
        updatedAt: "2026-12-01T00:00:00Z",
        handle: "navy-botanical-bedding",
        images: [
          { id: "gid://shopify/MediaImage/9011", url: "https://cdn.shopify.com/p1-img1.png" },
          { id: "gid://shopify/MediaImage/9012", url: "https://cdn.shopify.com/p1-img2.png" },
        ],
      },
    },
  };

  const job2: GptSeoJob = {
    id: "direct-job-2",
    storeId,
    source: "auto_seo",
    sourceIdentity: "902",
    status: "PENDING",
    inputHash: "hash-902",
    createdAt: 2000,
    updatedAt: 2000,
    settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "en-US", instructions: "" },
    checkpoints: {},
    input: {
      niche: "Bedding",
      storeProfile: profile,
      images: [{ id: "img-p2-1", url: "https://cdn.shopify.com/p2-img1.png" }],
    },
    original: {
      updatedAt: "2026-12-01T00:00:00Z",
      handle: "cream-floral-bedding",
      images: [{ id: "gid://shopify/MediaImage/9021", url: "https://cdn.shopify.com/p2-img1.png" }],
    },
    execution: {
      storeId,
      productId: "902",
      source: "auto_seo",
      sourceIdentity: "902",
      providerId: "codex_mcp",
      pipelineVersion: "seo-worker-v2",
      originalSnapshot: {
        updatedAt: "2026-12-01T00:00:00Z",
        handle: "cream-floral-bedding",
        images: [{ id: "gid://shopify/MediaImage/9021", url: "https://cdn.shopify.com/p2-img1.png" }],
      },
    },
  };

  const job3: GptSeoJob = {
    id: "direct-job-3",
    storeId,
    source: "auto_seo",
    sourceIdentity: "903",
    status: "PENDING",
    inputHash: "hash-903",
    createdAt: 3000,
    updatedAt: 3000,
    settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "en-US", instructions: "" },
    checkpoints: {},
    input: {
      niche: "Bedding",
      storeProfile: profile,
      images: [{ id: "img-p3-1", url: "https://cdn.shopify.com/p2-img1.png" }],
    },
    original: {
      updatedAt: "2026-12-01T00:00:00Z",
      handle: "sage-floral-bedding",
      images: [{ id: "gid://shopify/MediaImage/9031", url: "https://cdn.shopify.com/p2-img1.png" }],
    },
    execution: {
      storeId,
      productId: "903",
      source: "auto_seo",
      sourceIdentity: "903",
      providerId: "codex_mcp",
      pipelineVersion: "seo-worker-v2",
      originalSnapshot: {
        updatedAt: "2026-12-01T00:00:00Z",
        handle: "sage-floral-bedding",
        images: [{ id: "gid://shopify/MediaImage/9031", url: "https://cdn.shopify.com/p2-img1.png" }],
      },
    },
  };

  for (const job of [job1, job2, job3]) {
    await pg.query(
      "INSERT INTO gpt_jobs(id,store_id,dedup,status,payload,created_at,provider) VALUES ($1,$2,$3,'PENDING',$4,$5,'codex_mcp')",
      [job.id, job.storeId, `dedup-${job.id}`, JSON.stringify(job), job.createdAt],
    );
  }

  await repository.enableStore(storeId);
  const issued = await repository.issueToken({ storeId, workerId: "direct-laptop", createdBy: "operator" });

  const leafCategory = {
    id: "gid://shopify/TaxonomyCategory/hg-bedding-1",
    name: "Quilts & Comforters",
    fullName: "Home & Garden > Linens & Bedding > Bedding > Quilts & Comforters",
    isLeaf: true,
    isRoot: false,
    isArchived: false,
    level: 4,
  };
  const baseCategoryCtx = {
    version: 1 as const,
    storeId,
    categoryId: leafCategory.id,
    fields: [],
  };
  const categoryCtx = { ...baseCategoryCtx, sourceHash: categoryMetafieldContextHash(baseCategoryCtx) };

  const buildEngine = () =>
    createWorkerWorkflowEngine(repository, {
      checkSource: async () => undefined,
      downloadImage: async url => ({
        bytes: imageMap.get(url) ?? smallImage,
        contentType: "image/png",
        extension: "png",
      }),
      research: async seeds => Object.fromEntries(seeds.map(seed => [seed, [seed]])),
      checkKeywords: async keywords => ({
        revision: 1,
        previousKeywords: [],
        conflicts: keywords.map(keyword => ({ keyword, matches: [] })),
        semanticMode: "local_with_gpt_review" as const,
      }),
      taxonomyCategorySearch: async () => [leafCategory],
      taxonomyCategoryResolve: async (_s, categoryId) => (categoryId === leafCategory.id ? leafCategory : null),
      categoryMetafields: async () => categoryCtx,
      tagContext: async (_s, productId) => {
        const base: Omit<AutoSeoTagContext, "sourceHash"> = {
          version: 1,
          storeId,
          productId,
          originalTags: ["Bedding"],
          protectedTags: [],
          variantOptions: [{ name: "Size", values: ["Queen", "King"] }],
          collectionRules: [],
        };
        return { ...base, sourceHash: autoSeoTagContextHash(base) };
      },
      inlineFinalize: async (sId, jId) => {
        const row = (await pg.query<{ payload: string }>("SELECT payload FROM gpt_jobs WHERE store_id=$1 AND id=$2", [sId, jId])).rows[0];
        assert.ok(row);
        const current = JSON.parse(row.payload) as GptSeoJob;
        try {
          const finalized = await finalizeExternalSeo(
            current.input,
            current.checkpoints.analysis,
            current.checkpoints.keywords,
            current.checkpoints.submission,
            { execution: current.execution, corpus },
          );
          const result = {
            ...finalized,
            output: { ...finalized.output, productHandle: "navy-botanical-bedding" },
          };
          await pg.query("UPDATE gpt_jobs SET status='REVIEW_READY',payload=$2 WHERE id=$1", [
            jId,
            JSON.stringify({ ...current, status: "REVIEW_READY", result, error: undefined }),
          ]);
          await pg.query(
            "INSERT INTO gpt_deliveries(job_id,payload,delivered) VALUES ($1,$2,1) ON CONFLICT(job_id) DO UPDATE SET payload=excluded.payload,delivered=1",
            [jId, JSON.stringify(result)],
          );
          return { status: "REVIEW_READY" };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Validation failed";
          await pg.query("UPDATE gpt_jobs SET status='NEEDS_CHANGES',payload=$2 WHERE id=$1", [
            jId,
            JSON.stringify({ ...current, status: "NEEDS_CHANGES", error: message }),
          ]);
          return { status: "NEEDS_CHANGES", error: message };
        }
      },
    });

  const startHttpServer = async () => {
    const engine = buildEngine();
    const srv = http.createServer((req, res) => {
      if (req.url === "/mcp/seo-performance") {
        void handlePerformanceMcp(req, res, repository, () => undefined);
        return;
      }
      void handleWorkerMcp(req, res, repository, engine);
    });
    await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    assert.ok(addr && typeof addr !== "string");
    return {
      server: srv,
      workerUrl: new URL(`http://127.0.0.1:${addr.port}/mcp/seo-worker`),
      perfUrl: new URL(`http://127.0.0.1:${addr.port}/mcp/seo-performance`),
    };
  };

  let instance1 = await startHttpServer();
  let client1: Client | undefined;
  let client2: Client | undefined;
  let perfClient: Client | undefined;

  try {
    // 0. Retired Python STDIO Bridge User-Agent is explicitly rejected with HTTP 410 CLIENT_BRIDGE_RETIRED
    const retiredBridgeRes = await fetch(instance1.workerUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${issued.token}`,
        "Content-Type": "application/json",
        "User-Agent": "FFP-SEO-Worker/1.0.0",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(retiredBridgeRes.status, 410);
    const retiredBody = (await retiredBridgeRes.json()) as {
      error?: { code?: number; message?: string; data?: { code?: string } };
    };
    assert.equal(retiredBody.error?.message, "CLIENT_BRIDGE_RETIRED");
    assert.equal(retiredBody.error?.data?.code, "CLIENT_BRIDGE_RETIRED");

    // 1. Connect native StreamableHTTPClientTransport with ONLY Authorization: Bearer (zero custom FFP headers!)
    client1 = new Client({ name: "native-codex-test", version: "0.167.0" });
    const transport1 = new StreamableHTTPClientTransport(instance1.workerUrl, {
      requestInit: { headers: { Authorization: `Bearer ${issued.token}` } },
    });
    await client1.connect(transport1);

    const instructions = client1.getInstructions() ?? "";
    assert.match(instructions, /queue_claim_workspace/);
    assert.match(instructions, /Isolate context strictly per product/i);
    assert.match(instructions, /nextAction/);

    const prompts = await client1.listPrompts();
    assert.deepEqual(prompts.prompts.map(p => p.name).sort(), ["seo_process_queue", "seo_resume_run"]);
    const renderedStart = await client1.getPrompt({
      name: "seo_process_queue",
      arguments: { storeId: "jeminise", targetCount: "2" },
    });
    const promptText = renderedStart.messages[0]?.content.type === "text" ? renderedStart.messages[0].content.text : "";
    assert.match(promptText, /queue_claim_workspace/);
    assert.match(promptText, /"jeminise"/);

    perfClient = new Client({ name: "native-agy-perf", version: "1.5.22" });
    await perfClient.connect(new StreamableHTTPClientTransport(instance1.perfUrl, {
      requestInit: { headers: { Authorization: `Bearer ${issued.token}` } },
    }));
    const perfPrompts = await perfClient.listPrompts();
    assert.deepEqual(perfPrompts.prompts.map(p => p.name), ["seo_audit_store"]);
    await perfClient.close();
    perfClient = undefined;

    // 2. Claim Product 1: delivers 3.6 MB Image #1 losslessly and enters LOAD_REMAINING_IMAGES
    const claimCall1 = await client1.callTool({
      name: "queue_claim_workspace",
      arguments: { storeId, targetCount: 3 },
    });
    const claimEnv1 = parseEnvelope(claimCall1);
    assert.equal(claimEnv1.stage, "LOAD_REMAINING_IMAGES");
    const workToken1 = z.string().parse(claimEnv1.workToken);
    const jobId1 = z.string().parse(claimEnv1.jobId);
    const imgBlocks1 = (claimCall1.content as readonly { type: string; data?: string }[]).filter(b => b.type === "image");
    assert.equal(imgBlocks1.length, 1);
    const receivedBytes1 = Buffer.from(imgBlocks1[0]?.data ?? "", "base64");
    assert.equal(createHash("sha256").update(receivedBytes1).digest("hex"), sha1, "Image 1 bytes must remain 100% lossless");

    // 3. Stateless Natural-State Idempotency: retrying queue_claim_workspace from a brand-new stateless HTTP call
    //    with identical arguments returns the SAME active product (jobId1), NOT product 2!
    const rawRetryRes = await fetch(instance1.workerUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${issued.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "queue_claim_workspace", arguments: { storeId, targetCount: 3 } },
      }),
    });
    assert.equal(rawRetryRes.status, 200);
    const rawRetryJson = (await rawRetryRes.json()) as { result: { content: { type: string; text?: string }[] } };
    const retryEnvelope = JSON.parse(rawRetryJson.result.content.find(c => c.type === "text")?.text ?? "{}") as Record<string, unknown>;
    assert.equal(retryEnvelope.jobId, jobId1, "Retry during active lease must not claim product 2");

    // 4. Simulate Gateway Server Restart mid-product!
    await client1.close();
    client1 = undefined;
    instance1.server.closeAllConnections();
    await new Promise<void>(resolve => instance1.server.close(() => resolve()));

    const instance2 = await startHttpServer();
    instance1 = instance2;

    client2 = new Client({ name: "native-codex-reconnected", version: "0.167.0" });
    await client2.connect(new StreamableHTTPClientTransport(instance2.workerUrl, {
      requestInit: { headers: { Authorization: `Bearer ${issued.token}` } },
    }));

    // Read Image #2 after server restart -> 100% lossless SHA-256 and transitions to OBSERVE_AND_ANALYZE
    const readImg2 = await client2.callTool({
      name: "job_read_images",
      arguments: { workToken: workToken1 },
    });
    const readEnv2 = parseEnvelope(readImg2);
    assert.equal(readEnv2.stage, "OBSERVE_AND_ANALYZE");
    const imgBlocks2 = (readImg2.content as readonly { type: string; data?: string }[]).filter(b => b.type === "image");
    assert.equal(imgBlocks2.length, 1);
    const receivedBytes2 = Buffer.from(imgBlocks2[0]?.data ?? "", "base64");
    assert.equal(createHash("sha256").update(receivedBytes2).digest("hex"), sha2, "Image 2 bytes must remain 100% lossless");

    // Analyze & Research on Product 1
    const analyze1 = parseEnvelope(await client2.callTool({
      name: "job_analyze_and_research",
      arguments: {
        workToken: workToken1,
        analysis: {
          physicalProductIdentity: "Bedding Set",
          visualEntities: "botanical navy and cream floral motif across quilt cover and pillow shams",
          sceneContext: "bedroom display",
          identityCandidates: ["bedding set", "floral bedding set"],
          excludedSceneEntities: ["headboard", "nightstand"],
          confidence: 0.96,
          reviewRequired: false,
          typography: { visibleTexts: [], customizationSampleTexts: [], styleSummary: "no text" },
          shoppingContext: {
            targetAudience: ["homeowners"],
            suitableOccasions: ["housewarming"],
            useCases: ["bedroom decor"],
            buyerIntentKeywords: ["floral bedding set"],
          },
          evidence: [
            { imageId: "img-main-1", observation: "Main floral bedding set" },
            { imageId: "img-detail-2", observation: "Matching floral pillow shams" },
          ],
        },
        keywordSeeds: ["floral bedding set"],
        taxonomyQueries: ["quilts"],
      },
    }));
    assert.equal(analyze1.stage, "AUTHOR_AND_SUBMIT");

    // Submit Draft on Product 1 -> COMPLETED (REVIEW_READY)
    const submitArgs1 = {
      workToken: workToken1,
      keywords: { selected: ["floral bedding set"], reason: "Matches visual floral bedding set" },
      taxonomy: {
        taxonomyCategoryId: leafCategory.id,
        reason: "Leaf category for bedding sets",
        actionableMetafields: [],
      },
      searchIntentGroups: [
        {
          intent: "product",
          imageIds: ["img-main-1"],
          reason: "Shows complete bedding set and shams",
          tags: ["floral bedding set", "botanical bedding set"],
        },
        {
          intent: "theme",
          imageIds: ["img-main-1"],
          reason: "Navy and cream botanical floral artwork",
          tags: ["navy floral bedding", "botanical floral bedroom"],
        },
        {
          intent: "style",
          imageIds: ["img-detail-2"],
          reason: "Classic cottage floral arrangement",
          tags: ["cottage floral bedding", "farmhouse floral bedding"],
        },
        {
          intent: "use",
          imageIds: ["img-main-1"],
          reason: "Styled on master bed",
          tags: ["bedroom decor bedding", "guest room bedding set"],
        },
        {
          intent: "recipient",
          imageIds: ["img-main-1"],
          reason: "Botanical floral motif appealing to floral decor enthusiasts",
          tags: ["floral lover bedding"],
        },
      ],
      personalization: {
        hasVisibleCustomizationEvidence: false,
        reason: "Fixed printed artwork without buyer placeholder slots.",
      },
      draft: {
        productTitle: "Navy Botanical Floral Bedding Set with Blossom Panels",
        intro: "Navy and cream botanical blossoms frame classic floral panels across this bedding set.",
        bullets: [
          { label: "Floral Motif", text: "Botanical blossoms arranged across the main cover and panels." },
          { label: "Color Palette", text: "Balanced navy blue and cream tones suited for everyday styling." },
        ],
        closing: "A coordinated floral focal point for classic and contemporary bedrooms.",
        productSeoTitle: "Navy Botanical Floral Bedding Set - Blossom Bedding",
        productSeoDescription: "Explore this navy botanical floral bedding set featuring cream blossom panels and balanced tones for distinctive floral bedroom decor.",
        aeo_quick_summary: GROUNDED_SUMMARY_45_WORDS,
        aeo_faq: [
          { question: "What pattern appears on this bedding set?", answer: "It features navy and cream botanical floral blossoms across the main cover." },
          { question: "What colors dominate the floral artwork?", answer: "Navy blue and soft cream tones define the botanical palette." },
          { question: "How are the floral panels arranged?", answer: "Botanical blossoms are balanced evenly across the cover for bedroom styling." },
        ],
      },
      alts: {
        "img-main-1": "Navy and cream botanical floral bedding set displayed on a bed",
        "img-detail-2": "Close-up of botanical floral print on matching pillow shams",
      },
    };

    const identicalTitle = await client2.callTool({
      name: "job_submit_draft",
      arguments: { ...submitArgs1, draft: { ...submitArgs1.draft, productSeoTitle: submitArgs1.draft.productTitle } },
    });
    assert.equal(identicalTitle.isError, true);
    assert.match(JSON.stringify(identicalTitle.content), /SEO_TITLE_SAME_AS_PRODUCT_TITLE/);
    const submitEnv1 = parseEnvelope(await client2.callTool({
      name: "job_submit_draft",
      arguments: submitArgs1,
    }));
    assert.equal(submitEnv1.stage, "COMPLETED", JSON.stringify(submitEnv1.repairContext));
    assert.equal(submitEnv1.status, "REVIEW_READY");

    // 5. Post-commit Retry Idempotency: stateless turn-level retry of job_submit_draft AFTER lease cleared
    //    replays COMPLETED / REVIEW_READY instead of failing with STALE_LEASE!
    const postCommitReplayRes = await fetch(instance2.workerUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${issued.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 100,
        method: "tools/call",
        params: { name: "job_submit_draft", arguments: submitArgs1 },
      }),
    });
    assert.equal(postCommitReplayRes.status, 200);
    const replayBody = (await postCommitReplayRes.json()) as { result: { isError?: boolean; content: { type: string; text?: string }[] } };
    assert.notEqual(replayBody.result.isError, true);
    const replayEnv = JSON.parse(replayBody.result.content.find(c => c.type === "text")?.text ?? "{}") as Record<string, unknown>;
    assert.equal(replayEnv.stage, "COMPLETED");
    assert.equal(replayEnv.status, "REVIEW_READY");

    // 6. Next-Product Intentional Claim & Multi-Repair Attempt-Epoch Non-Stale Idempotency:
    //    calling queue_claim_workspace with IDENTICAL { storeId, targetCount: 3 } claims Product #2 (NOT stale Product #1)!
    const claimEnv2 = parseEnvelope(await client2.callTool({
      name: "queue_claim_workspace",
      arguments: { storeId, targetCount: 3 },
    }));
    const jobId2 = z.string().parse(claimEnv2.jobId);
    const workToken2 = z.string().parse(claimEnv2.workToken);
    assert.notEqual(jobId2, jobId1, "Must advance to Product #2 after Product #1 completed");
    assert.equal(claimEnv2.stage, "OBSERVE_AND_ANALYZE");

    const analyze2 = parseEnvelope(await client2.callTool({
      name: "job_analyze_and_research",
      arguments: {
        workToken: workToken2,
        analysis: {
          physicalProductIdentity: "Bedding Set",
          visualEntities: "cream floral motif across quilt cover",
          sceneContext: "bedroom display",
          identityCandidates: ["bedding set", "cream floral bedding set"],
          excludedSceneEntities: ["headboard"],
          confidence: 0.95,
          reviewRequired: false,
          typography: { visibleTexts: [], customizationSampleTexts: [], styleSummary: "no text" },
          shoppingContext: {
            targetAudience: ["homeowners"],
            suitableOccasions: ["housewarming"],
            useCases: ["bedroom decor"],
            buyerIntentKeywords: ["cream floral bedding set"],
          },
          evidence: [{ imageId: "img-p2-1", observation: "Cream floral bedding set" }],
        },
        keywordSeeds: ["cream floral bedding set"],
        taxonomyQueries: ["quilts"],
      },
    }));
    assert.equal(analyze2.stage, "AUTHOR_AND_SUBMIT");

    // Submit Product #2 with invalid too-short aeo_quick_summary -> REPAIR_FIELDS (repairCount = 0)
    const badSubmit2 = parseEnvelope(await client2.callTool({
      name: "job_submit_draft",
      arguments: {
        ...submitArgs1,
        workToken: workToken2,
        keywords: { selected: ["cream floral bedding set"], reason: "Matches cream floral bedding" },
        searchIntentGroups: [
          { intent: "product", imageIds: ["img-p2-1"], reason: "Cream floral bedding set", tags: ["cream floral bedding set", "ivory quilt set"] },
          { intent: "theme", imageIds: ["img-p2-1"], reason: "Cream blossom motif", tags: ["cream blossom bedding", "ivory botanical bedroom"] },
          { intent: "style", imageIds: ["img-p2-1"], reason: "Classic cottage layout", tags: ["soft cottage floral bedding", "neutral farmhouse bedding"] },
          { intent: "use", imageIds: ["img-p2-1"], reason: "Bedroom display", tags: ["master bedroom floral bedding", "guest bed floral cover"] },
          { intent: "recipient", imageIds: ["img-p2-1"], reason: "Floral decor fans", tags: ["botanical decor bedding"] },
        ],
        draft: {
          productTitle: "Cream Botanical Floral Bedding Set with Ivory Blossoms",
          intro: "Soft ivory blossoms and neutral botanical branches frame this cream floral bedding set.",
          bullets: [
            { label: "Botanical Print", text: "Ivory blossoms paired with warm neutral branches across the cover." },
            { label: "Neutral Palette", text: "Soft cream and warm neutral tones suited for everyday bedroom decor." },
          ],
          closing: "A serene botanical accent for classic and contemporary bedrooms.",
          productSeoTitle: "Cream Botanical Floral Bedding Set - Ivory Bedding",
          productSeoDescription: "Explore this cream botanical floral bedding set featuring soft ivory blossoms and warm neutral tones for serene floral bedroom decor.",
          aeo_quick_summary: "Too short summary.",
          aeo_faq: [
            { question: "What motif appears on this cream bedding set?", answer: "It features soft ivory blossoms and warm neutral botanical branches." },
            { question: "What colors dominate the palette?", answer: "Soft cream, ivory, and warm neutral tones define the artwork." },
            { question: "How are the botanical branches arranged?", answer: "Balanced floral panels spread evenly across the main bedding cover." },
          ],
        },
        alts: { "img-p2-1": "Cream botanical floral bedding set displayed on a bed" },
      },
    }));
    assert.equal(badSubmit2.stage, "REPAIR_FIELDS");

    // Patch #1 still fails validation -> increments repair_count to 1
    const patch1Args = {
      workToken: workToken2,
      patch: { draft: { aeo_quick_summary: "Still too short for the 40-word AEO summary rule." } },
    };
    const patch1Env = parseEnvelope(await client2.callTool({ name: "job_patch_draft", arguments: patch1Args }));
    assert.equal(patch1Env.stage, "REPAIR_FIELDS");

    // Retrying identical Patch #1 replays the immediate predecessor response WITHOUT burning repair #2!
    const patch1RetryEnv = parseEnvelope(await client2.callTool({ name: "job_patch_draft", arguments: patch1Args }));
    assert.equal(patch1RetryEnv.stage, "REPAIR_FIELDS");
    const repairCountAfterRetry = (
      await pg.query<{ repair_count: number }>(
        "SELECT repair_count FROM seo_worker_jobs WHERE job_id=$1",
        [jobId2],
      )
    ).rows[0]?.repair_count;
    assert.equal(repairCountAfterRetry, 1, "Idempotent retry of patch #1 must not increment repair_count to 2");

    // Patch #2 genuinely fixes the summary -> advances cleanly to COMPLETED / REVIEW_READY!
    const patch2Env = parseEnvelope(await client2.callTool({
      name: "job_patch_draft",
      arguments: {
        workToken: workToken2,
        patch: { draft: { aeo_quick_summary: GROUNDED_SUMMARY_45_WORDS_PRODUCT_2 } },
      },
    }));
    assert.equal(patch2Env.stage, "COMPLETED", JSON.stringify(patch2Env.repairContext));
    assert.equal(patch2Env.status, "REVIEW_READY");

    // Claim Product #3 to test GET SSE keep-alive + HTTP DELETE instant unsubmitted-lease release
    const claimEnv3 = parseEnvelope(await client2.callTool({
      name: "queue_claim_workspace",
      arguments: { storeId, targetCount: 3 },
    }));
    const jobId3 = z.string().parse(claimEnv3.jobId);
    assert.equal(jobId3, job3.id);

    // 7. Optional GET SSE Presence & HTTP DELETE Instant Session Release
    const abortSse = new AbortController();
    const sseRes = await fetch(instance2.workerUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${issued.token}`,
        Accept: "text/event-stream",
      },
      signal: abortSse.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
    abortSse.abort();

    const deleteRes = await fetch(instance2.workerUrl, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${issued.token}` },
    });
    assert.equal(deleteRes.status, 200);

    const statusRow1 = (await pg.query<{ status: string }>("SELECT status FROM gpt_jobs WHERE id=$1", [jobId1])).rows[0];
    const statusRow2 = (await pg.query<{ status: string }>("SELECT status FROM gpt_jobs WHERE id=$1", [jobId2])).rows[0];
    assert.equal(statusRow1?.status, "REVIEW_READY");
    assert.equal(statusRow2?.status, "REVIEW_READY");
    const activeLeases = await pg.query<{ lease_id: string | null }>(
      "SELECT lease_id FROM seo_worker_jobs WHERE job_id=$1",
      [jobId3],
    );
    assert.equal(activeLeases.rows[0]?.lease_id, null, "DELETE must release unsubmitted active lease immediately");
  } finally {
    if (client1) await client1.close();
    if (client2) await client2.close();
    if (perfClient) await perfClient.close();
    instance1.server.closeAllConnections();
    await new Promise<void>(resolve => instance1.server.close(() => resolve()));
    await pg.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Live native CLI registration & real Streamable HTTP handshake with installed codex and agy binaries", async t => {
  const codexProbe = spawnSync("codex", ["--version"], { encoding: "utf8" });
  const agyProbe = spawnSync("agy", ["--version"], { encoding: "utf8" });
  if (codexProbe.status !== 0 && agyProbe.status !== 0) {
    t.skip("Neither codex nor agy CLI is installed on this host");
    return;
  }

  const pg = await PGlite.create();
  await pg.exec(getQueueSchemaSql("public"));
  const repository = createPgliteRepository(pg);
  await repository.enableStore("jeminise");
  const issued = await repository.issueToken({ storeId: "jeminise", workerId: "live-cli-probe", createdBy: "test" });

  let observedHttpHandshakes = 0;
  const engine = createWorkerWorkflowEngine(repository, { checkSource: async () => undefined });
  const httpServer = http.createServer((req, res) => {
    observedHttpHandshakes += 1;
    void handleWorkerMcp(req, res, repository, engine);
  });
  await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const addr = httpServer.address();
  assert.ok(addr && typeof addr !== "string");
  const endpointUrl = `http://127.0.0.1:${addr.port}/mcp/seo-worker`;

  const tempHome = mkdtempSync(path.join(tmpdir(), "ffp-direct-cli-"));
  try {
    if (codexProbe.status === 0) {
      const codexHome = path.join(tempHome, "codex-home");
      mkdirSync(codexHome, { recursive: true });
      const addRes = spawnSync(
        "codex",
        [
          "mcp",
          "add",
          "ffp_seo_worker",
          "--url",
          endpointUrl,
          "--bearer-token-env-var",
          "FFP_SEO_WORKER_TOKEN",
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            CODEX_HOME: codexHome,
            FFP_SEO_WORKER_TOKEN: issued.token,
          },
        },
      );
      assert.equal(addRes.status, 0, `codex mcp add failed: ${addRes.stderr}`);
      const writtenToml = readFileSync(path.join(codexHome, "config.toml"), "utf8");
      assert.match(writtenToml, /url = "http:\/\/127\.0\.0\.1:\d+\/mcp\/seo-worker"/);
      assert.match(writtenToml, /bearer_token_env_var = "FFP_SEO_WORKER_TOKEN"/);
      assert.equal(writtenToml.includes(issued.token), false, "Codex config.toml must never store plaintext token");

      // Launch real `codex app-server` and verify its built-in Rust Streamable HTTP MCP client
      // connects live to our local FFP Gateway and discovers all 6 Queue tools!
      const appServer = spawn(
        "codex",
        ["app-server", "-c", 'sandbox_mode="read-only"', "-c", "plugins={}"],
        {
          cwd: tempHome,
          env: {
            ...process.env,
            CODEX_HOME: codexHome,
            FFP_SEO_WORKER_TOKEN: issued.token,
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      try {
        const rl = readline.createInterface({ input: appServer.stdout });
        const pending = new Map<number, (msg: Record<string, unknown>) => void>();
        rl.on("line", line => {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (typeof parsed.id === "number" && pending.has(parsed.id)) {
              const resolver = pending.get(parsed.id);
              pending.delete(parsed.id);
              resolver?.(parsed);
            }
          } catch {
            // ignore non-JSON log lines
          }
        });
        let seq = 0;
        const callCodex = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
          new Promise((resolve, reject) => {
            const id = ++seq;
            const timer = setTimeout(() => {
              pending.delete(id);
              reject(new Error(`Codex app-server RPC timeout on ${method}`));
            }, 15_000);
            pending.set(id, msg => {
              clearTimeout(timer);
              resolve(msg);
            });
            appServer.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
          });

        await callCodex("initialize", {
          clientInfo: { name: "ffp-direct-verify", version: "2.0.0" },
          capabilities: { experimentalApi: true },
        });
        appServer.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
        const started = await callCodex("thread/start", {
          cwd: tempHome,
          approvalPolicy: "never",
          sandbox: "read-only",
        });
        const threadId = z.object({ result: z.object({ thread: z.object({ id: z.string() }) }) }).parse(started).result.thread.id;

        let discoveredTools: string[] = [];
        for (let attempt = 0; attempt < 25; attempt += 1) {
          const statusMsg = await callCodex("mcpServerStatus/list", { threadId, limit: 20 });
          const rows = (statusMsg.result as { data?: { name?: string; runtimeStatus?: string; tools?: Record<string, unknown> }[] } | undefined)?.data ?? [];
          const target = rows.find(r => r.name === "ffp_seo_worker");
          if (target && (target.runtimeStatus === "connected" || target.runtimeStatus === undefined) && target.tools && Object.keys(target.tools).length > 0) {
            discoveredTools = Object.keys(target.tools).sort();
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 300));
        }

        assert.deepEqual(discoveredTools, [
          "job_analyze_and_research",
          "job_inspect_category",
          "job_patch_draft",
          "job_read_images",
          "job_submit_draft",
          "queue_claim_workspace",
        ]);
        assert.ok(observedHttpHandshakes >= 2, "Expected real HTTP requests from codex-cli to FFP Gateway");
        rl.close();
      } finally {
        appServer.stdin.end();
        appServer.kill();
        await Promise.race([
          new Promise<void>(resolve => appServer.once("close", () => resolve())),
          new Promise<void>(resolve => setTimeout(resolve, 2_000)),
        ]);
        appServer.stdout.destroy();
        appServer.stderr.destroy();
      }
    }

    if (agyProbe.status === 0) {
      const agyHome = path.join(tempHome, "agy-home");
      mkdirSync(agyHome, { recursive: true });
      const isolatedEnv = {
        ...process.env,
        USERPROFILE: agyHome,
        HOME: agyHome,
      };
      const agyAdd = spawnSync(
        "agy",
        [
          "mcp",
          "add",
          "--header",
          `Authorization: Bearer ${issued.token}`,
          "ffp-seo-worker",
          endpointUrl,
        ],
        { encoding: "utf8", env: isolatedEnv },
      );
      assert.equal(agyAdd.status, 0, `agy mcp add failed: ${agyAdd.stderr}`);
      const agyList = spawnSync("agy", ["mcp", "list"], { encoding: "utf8", env: isolatedEnv });
      assert.equal(agyList.status, 0, `agy mcp list failed: ${agyList.stderr}`);
      assert.match(agyList.stdout + agyList.stderr, /ffp-seo-worker/);
    }
  } finally {
    httpServer.closeAllConnections();
    await new Promise<void>(resolve => httpServer.close(() => resolve()));
    await pg.close();
    rmSync(tempHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

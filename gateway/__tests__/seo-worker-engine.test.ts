import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PGlite } from "@electric-sql/pglite";

import type { GptSeoJob } from "../../src/modules/custom-gpt-seo";
import { FileSeoConflictCorpus, finalizeExternalSeo, resolveStoreProfile } from "../../src/modules/seo-content";
import { getQueueSchemaSql } from "../custom-gpt-seo/postgres-database";
import { autoSeoTagContextHash } from "../seo-worker/auto-seo-tags";
import { buildAutomaticSeoReview } from "../seo-worker/auto-publish-review";
import { categoryMetafieldContextHash } from "../seo-worker/category-metafields";
import { assertSupportedMcpProtocol } from "../seo-worker/protocol-handshake";
import { SeoWorkerError } from "../seo-worker/protocol";
import { SeoWorkerRepository } from "../seo-worker/repository";
import { createWorkerWorkflowEngine } from "../seo-worker/workflow-engine";

const AEO_SUMMARY_45_WORDS =
  "This patchwork cat bedding set showcases folk floral blocks and warm terracotta, cream, and muted olive tones in a balanced decorative composition designed for everyday bedroom styling, guest areas, and visual home accents while highlighting tabby cat illustrations across clear geometric borders and classic quilt-inspired panels.";

test("Server-driven WorkflowEngine completes Auto SEO in 3 turns with inline finalization, surgical patch repair, and full Review parity", async () => {
  const pg = await PGlite.create();
  const tempDir = mkdtempSync(join(tmpdir(), "ffp-engine-test-"));
  const corpus = new FileSeoConflictCorpus({ filePath: join(tempDir, "corpus.json"), maxRegisteredKeywordsPerProduct: 128 });
  try {
    await pg.exec(getQueueSchemaSql("public"));
    const repository = new SeoWorkerRepository({
      transaction: operation =>
        pg.transaction(tx =>
          operation({
            query: async (sql, values) => ({ rows: (await tx.query<Record<string, unknown>>(sql, values)).rows }),
          }),
        ),
    });

    const profile = resolveStoreProfile({ storeId: "jeminise", siteDomain: "jeminise.com" });
    assert.ok(profile);
    const job: GptSeoJob = {
      id: "auto-job-1",
      storeId: "jeminise",
      source: "auto_seo",
      sourceIdentity: "555111",
      status: "PENDING",
      inputHash: "h1",
      createdAt: 1000,
      updatedAt: 1000,
      settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "en-US", instructions: "" },
      checkpoints: {},
      input: {
        niche: "Bedding",
        storeProfile: profile,
        images: [
          { id: "img-front", url: "https://cdn.shopify.com/front.jpg" },
          { id: "img-close", url: "https://cdn.shopify.com/close.jpg" },
        ],
      },
      original: {
        updatedAt: "2026-12-01T00:00:00Z",
        handle: "patchwork-cat-quilt",
        images: [
          { id: "gid://shopify/MediaImage/101", url: "https://cdn.shopify.com/front.jpg" },
          { id: "gid://shopify/MediaImage/102", url: "https://cdn.shopify.com/close.jpg" },
        ],
      },
      execution: {
        storeId: "jeminise",
        productId: "555111",
        source: "auto_seo",
        sourceIdentity: "555111",
        providerId: "codex_mcp",
        pipelineVersion: "seo-worker-v2",
        originalSnapshot: {
          updatedAt: "2026-12-01T00:00:00Z",
          handle: "patchwork-cat-quilt",
          images: [
            { id: "gid://shopify/MediaImage/101", url: "https://cdn.shopify.com/front.jpg" },
            { id: "gid://shopify/MediaImage/102", url: "https://cdn.shopify.com/close.jpg" },
          ],
        },
      },
    };
    await pg.query(
      "INSERT INTO gpt_jobs(id,store_id,dedup,status,payload,created_at,provider) VALUES ($1,$2,$3,'PENDING',$4,1000,'codex_mcp')",
      [job.id, job.storeId, "dedup-1", JSON.stringify(job)],
    );
    await repository.enableStore("jeminise");
    const issued = await repository.issueToken({ storeId: "jeminise", workerId: "worker-1", createdBy: "operator" });

    const leafCategory = {
      id: "gid://shopify/TaxonomyCategory/hg-15-1-11",
      name: "Quilts & Comforters",
      fullName: "Home & Garden > Linens & Bedding > Bedding > Quilts & Comforters",
      isLeaf: true,
    };
    const baseCategoryCtx = {
      version: 1 as const,
      storeId: "jeminise",
      categoryId: leafCategory.id,
      fields: [
        {
          id: "shopify.color-pattern",
          name: "Color",
          namespace: "shopify",
          key: "color-pattern",
          type: "list.metaobject_reference",
          active: true,
          currentValue: null,
          choices: [{ value: "gid://shopify/Metaobject/c1", label: "Warm Earth" }],
          validations: [{ name: "metaobject_definition_id", value: "gid://shopify/MetaobjectDefinition/d1" }],
        },
        {
          id: "shopify.inactive-fabric",
          name: "Fabric",
          namespace: "shopify",
          key: "inactive-fabric",
          type: "single_line_text_field",
          active: false,
          currentValue: null,
          choices: [],
          validations: [],
        },
      ],
    };
    const categoryCtx = { ...baseCategoryCtx, sourceHash: categoryMetafieldContextHash(baseCategoryCtx) };
    const baseTagCtx = {
      version: 1 as const,
      storeId: "jeminise",
      productId: "555111",
      originalTags: ["collection:cats", "seo:theme:legacy"],
      protectedTags: ["collection:cats"],
      variantOptions: [{ name: "Size", values: ["Queen", "King"] }],
      collectionRules: [{ id: "gid://shopify/Collection/1", conditions: ["collection:cats"] }],
    };
    const tagCtx = { ...baseTagCtx, sourceHash: autoSeoTagContextHash(baseTagCtx) };

    const engine = createWorkerWorkflowEngine(repository, {
      checkSource: async () => undefined,
      downloadImage: async () => ({
        bytes: Buffer.from("synthetic-image-pixels"),
        contentType: "image/jpeg",
        extension: "jpg",
      }),
      research: async seeds => Object.fromEntries(seeds.map(seed => [seed, [`${seed} bedding`, `${seed} blanket`]])),
      checkKeywords: async keywords => ({
        revision: 0,
        previousKeywords: [],
        conflicts: keywords.map(keyword => ({ keyword, matches: [] })),
        semanticMode: "local_with_gpt_review",
      }),
      taxonomyCategorySearch: async () => [leafCategory],
      taxonomyCategoryResolve: async (_store, id) => (id === leafCategory.id ? leafCategory : null),
      categoryMetafields: async () => categoryCtx,
      tagContext: async () => tagCtx,
      inlineFinalize: async (storeId, jobId) => {
        const row = (await pg.query<{ payload: string }>("SELECT payload FROM gpt_jobs WHERE store_id=$1 AND id=$2", [storeId, jobId])).rows[0];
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
            output: { ...finalized.output, productHandle: "patchwork-cat-quilt" },
          };
          await pg.query("UPDATE gpt_jobs SET status='REVIEW_READY',payload=$2 WHERE id=$1", [
            jobId,
            JSON.stringify({ ...current, status: "REVIEW_READY", result, error: undefined }),
          ]);
          await pg.query(
            "INSERT INTO gpt_deliveries(job_id,payload,delivered) VALUES ($1,$2,1) ON CONFLICT(job_id) DO UPDATE SET payload=excluded.payload,delivered=1",
            [jobId, JSON.stringify(result)],
          );
          return { status: "REVIEW_READY" };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Validation failed";
          await pg.query("UPDATE gpt_jobs SET status='NEEDS_CHANGES',payload=$2 WHERE id=$1", [
            jobId,
            JSON.stringify({ ...current, status: "NEEDS_CHANGES", error: message }),
          ]);
          return { status: "NEEDS_CHANGES", error: message };
        }
      },
    });

    // Turn 1: Claim workspace + all original images in one call
    const turn1 = await engine.claimWorkspace(issued.token, randomUUID(), { targetCount: 1 });
    assert.equal(turn1.envelope.stage, "OBSERVE_AND_ANALYZE");
    assert.equal(turn1.images?.length, 2);
    assert.equal(turn1.images?.[0]?.isMainImage, true);
    const workToken = turn1.envelope.workToken;
    assert.ok(workToken);

    // Turn 2: Analyze + Research + Preload actionable metafields
    const turn2 = await engine.analyzeAndResearch(issued.token, workToken, randomUUID(), {
      analysis: {
        physicalProductIdentity: "Bedding Set",
        visualEntities: "Tabby cats and folk floral patchwork squares",
        sceneContext: "Displayed across a wooden bed frame",
        identityCandidates: ["Bedding Set"],
        excludedSceneEntities: ["Wooden Bed Frame", "Lamp"],
        confidence: 0.94,
        reviewRequired: false,
        typography: {
          visibleTexts: ["MEOW CLUB"],
          customizationSampleTexts: [],
          styleSummary: "Small decorative badge text",
        },
        shoppingContext: {
          targetAudience: ["Cat owners"],
          suitableOccasions: ["Everyday home decor"],
          useCases: ["Bedroom bedding"],
          buyerIntentKeywords: ["patchwork cat bedding set"],
        },
        evidence: [
          { imageId: "img-front", observation: "Full patchwork cat bedding set on bed" },
          { imageId: "img-close", observation: "Close-up of floral cat patchwork print" },
        ],
      },
      keywordSeeds: ["patchwork cat bedding set"],
      taxonomyQueries: ["quilts"],
    });
    assert.equal(turn2.envelope.stage, "AUTHOR_AND_SUBMIT");
    const authoring = turn2.envelope.authoringContext as {
      excludedLiteralTexts: readonly string[];
      leafCategories: readonly { id: string; actionableMetafields: readonly { id: string }[] }[];
    };
    assert.ok(authoring.excludedLiteralTexts.some(item => item.toLowerCase().includes("meow club")));
    // Only the active metafield is sent to AI; inactive field was pre-resolved on Server!
    assert.deepEqual(
      authoring.leafCategories[0]?.actionableMetafields.map(field => field.id),
      ["shopify.color-pattern"],
    );

    // Turn 3a: Submit with too-short AEO summary -> immediately returns REPAIR_FIELDS synchronously without polling!
    const turn3Short = await engine.submitDraft(issued.token, workToken, randomUUID(), {
      keywords: { selected: ["patchwork cat bedding set"], reason: "Directly describes viewed motif and bedding set" },
      taxonomy: {
        taxonomyCategoryId: leafCategory.id,
        reason: "Bedding set",
        actionableMetafields: [
          {
            id: "shopify.color-pattern",
            decision: "set",
            values: ["gid://shopify/Metaobject/c1"],
            imageIds: ["img-front"],
            variantIds: [],
            reason: "Warm earth palette across patchwork blocks",
          },
        ],
      },
      personalization: {
        hasVisibleCustomizationEvidence: false,
        reason: "Fixed printed artwork without buyer placeholder slots",
      },
      searchIntentGroups: [
        {
          intent: "product",
          imageIds: ["img-front"],
          reason: "Patchwork cat bedding set shown in full bed view",
          tags: ["patchwork cat bedding set", "cat quilt set", "cat comforter set"],
        },
        {
          intent: "theme",
          imageIds: ["img-close"],
          reason: "Tabby cat and floral block artwork",
          tags: ["tabby cat bedding", "floral cat bedding"],
        },
        {
          intent: "style",
          imageIds: ["img-close"],
          reason: "Cottagecore patchwork block layout",
          tags: ["cottagecore cat bedding", "folk art cat duvet cover"],
        },
        {
          intent: "use",
          imageIds: ["img-front"],
          reason: "Displayed as decorative bedroom bedding layer",
          tags: ["cat bedroom bedding"],
        },
        {
          intent: "recipient",
          imageIds: ["img-front"],
          reason: "Cat illustration motif appealing to cat enthusiasts",
          tags: ["cat lover bedding"],
        },
      ],
      draft: {
        productTitle: "Patchwork Cat Bedding Set with Folk Floral Blocks",
        intro: "Warm folk floral blocks frame playful tabby cat illustrations across this bedding set.",
        bullets: [
          { label: "Patchwork Motif", text: "Tabby cat portraits paired with earthy floral squares." },
          { label: "Warm Palette", text: "Balanced terracotta, cream, and muted olive tones." },
        ],
        closing: "A charming visual accent for cat-inspired bedroom styling.",
        productSeoTitle: "Patchwork Cat Bedding Set - Folk Floral Bedding",
        productSeoDescription: "Explore this patchwork cat bedding set featuring folk floral blocks and warm earthy tones for distinctive cat-themed bedroom decor.",
        aeo_quick_summary: "Too short summary.",
        aeo_faq: [
          { question: "What motif appears on this bedding set?", answer: "It features tabby cat portraits set within folk floral patchwork blocks." },
          { question: "What colors dominate the artwork?", answer: "Warm earthy terracotta, cream, and muted green tones define the palette." },
          { question: "How are the floral blocks arranged around the cats?", answer: "Geometric patchwork panels alternate tabby cat portraits with folk floral motifs." },
        ],
      },
      alts: {
        "img-front": "Patchwork cat bedding set spread across a bed",
        "img-close": "Close-up of folk floral and tabby cat patchwork blocks on bedding",
      },
    });
    assert.equal(turn3Short.envelope.stage, "REPAIR_FIELDS");
    assert.equal(turn3Short.envelope.status, "NEEDS_CHANGES");
    assert.equal(turn3Short.envelope.repairContext?.fieldErrors[0]?.code, "INVALID_AEO_SUMMARY_WORDS");

    // Turn 3b: Surgical patch sending ONLY draft.aeo_quick_summary -> immediately settles REVIEW_READY!
    const turn3Patched = await engine.patchDraft(issued.token, workToken, randomUUID(), {
      patch: {
        draft: {
          aeo_quick_summary: AEO_SUMMARY_45_WORDS,
        },
      },
    });
    assert.equal(turn3Patched.envelope.stage, "COMPLETED", JSON.stringify(turn3Patched.envelope.repairContext));
    assert.equal(turn3Patched.envelope.status, "REVIEW_READY");
    assert.equal(turn3Patched.envelope.runProgress?.successful, 1);
    assert.equal(turn3Patched.envelope.runProgress?.state, "COMPLETED");

    // Verify telemetry and downstream Review/Publish contract parity
    const attemptRow = (await pg.query<{ mcp_calls: number; inline_finalized: boolean; result: string }>(
      "SELECT mcp_calls,inline_finalized,result FROM seo_worker_attempts WHERE job_id=$1",
      [job.id],
    )).rows[0];
    assert.equal(attemptRow?.inline_finalized, true);
    assert.equal(attemptRow?.result, "SUCCESS");
    assert.ok((attemptRow?.mcp_calls ?? 0) >= 4);

    const storedJobRow = (await pg.query<{ payload: string }>("SELECT payload FROM gpt_jobs WHERE id=$1", [job.id])).rows[0];
    assert.ok(storedJobRow);
    const storedJob = JSON.parse(storedJobRow.payload) as GptSeoJob;
    const autoReview = buildAutomaticSeoReview(storedJob, storedJob.result, Date.now());
    assert.equal(autoReview.reviewDecision, "approved");
    assert.equal(autoReview.category?.categoryMetafields.fields.length, 2);
    assert.equal(autoReview.tagging?.searchIntents.length, 9);
    assert.ok(autoReview.tagging?.tags.includes("collection:cats"));

    // Verify protocol handshake guard rejects legacy v1 / missing headers
    assert.throws(() => assertSupportedMcpProtocol({}), (err: unknown) => err instanceof SeoWorkerError && err.code === "CLIENT_UPGRADE_REQUIRED");
    assert.throws(() => assertSupportedMcpProtocol({ "x-ffp-mcp-protocol": "1" }), (err: unknown) => err instanceof SeoWorkerError && err.code === "CLIENT_UPGRADE_REQUIRED");
    assert.equal(assertSupportedMcpProtocol({ "x-ffp-mcp-protocol": "2" }), 2);
  } finally {
    await pg.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

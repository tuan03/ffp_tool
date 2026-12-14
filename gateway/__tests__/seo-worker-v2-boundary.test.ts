import { testSearchIntents } from "./search-intent-fixtures";
import assert from "node:assert/strict";
import test from "node:test";

import type { GptSeoEnqueue, GptSeoJob } from "../../src/modules/custom-gpt-seo";
import { resolveStoreProfile } from "../../src/modules/seo-content";
import { assertV2WorkerJob, normalizeSeoEnqueue, parseSeoGenerationInput } from "../custom-gpt-seo/input-contract";
import type { SeoWorkerRepository } from "../seo-worker/repository";
import { createWorkerWorkflow } from "../seo-worker/workflow";
import { PreaureumWalletContentError, SeoWorkerError } from "../seo-worker/protocol";

const storeProfile = {
  profileId: "jeminise-bedding",
  profileVersion: "2.0.0",
  storeId: "jeminise",
  storeName: "Jeminise",
  locale: "en-US",
  language: "English",
  niche: "Bedding",
  brandVoice: ["clear"],
  contentRules: ["Ground product facts in pixels"],
  prohibitedClaims: ["Unsupported material claims"],
  seoConstraints: { maxTitleCharacters: 70, maxDescriptionCharacters: 160, maxAltCharacters: 125 },
} as const;

const enqueue: GptSeoEnqueue = {
  input: { images: [{ id: "image-1", url: "https://cdn.shopify.com/image.webp" }], niche: "Bedding", storeProfile },
  execution: { storeId: "jeminise", productId: "gid://shopify/Product/123", source: "auto_seo",
    sourceIdentity: "gid://shopify/Product/123", providerId: "codex_mcp", pipelineVersion: "seo-worker-v2", originalSnapshot: { updatedAt: "v1" } },
};

const beddingCategory = { id: "gid://shopify/TaxonomyCategory/hg-15-1-11", name: "Bedding Sets",
  fullName: "Home & Garden > Linens & Bedding > Bedding > Bedding Sets", isLeaf: true };
const categoryProposal = { version: 1, categoryId: beddingCategory.id, sourceHash: "a".repeat(64), fields: [] };
const categoryContext = { ...categoryProposal, version: 1 as const, storeId: "jeminise" };
const autoTagContext = { version: 1 as const, storeId: "jeminise", productId: "123", sourceHash: "b".repeat(64),
  originalTags: [], protectedTags: [], variantOptions: [], collectionRules: [] };

test("V2 boundary accepts exactly images, niche and storeProfile and normalizes only the execution envelope", () => {
  const normalized = normalizeSeoEnqueue(enqueue);
  assert.deepEqual(Object.keys(normalized.input).sort(), ["images", "niche", "storeProfile"]);
  assert.equal(normalized.execution.productId, "123");
  assert.equal(normalized.execution.sourceIdentity, "123");
});

test("V2 boundary preserves the server-owned automatic publish policy", () => {
  const normalized = normalizeSeoEnqueue({
    ...enqueue,
    execution: { ...enqueue.execution, autoPublishAfterSeo: true },
  });
  assert.equal(normalized.execution.autoPublishAfterSeo, true);
});

test("V2 boundary accepts a runtime store alias resolved from its registered Shopify domain", () => {
  const runtimeStoreId = "preaureum_dev";
  const runtimeProfile = resolveStoreProfile({
    storeId: runtimeStoreId,
    siteDomain: "leatherbag-3anqqbf8.myshopify.com",
  });
  assert.ok(runtimeProfile);

  const normalized = normalizeSeoEnqueue({
    ...enqueue,
    input: {
      ...enqueue.input,
      niche: runtimeProfile.niche,
      storeProfile: runtimeProfile,
    },
    execution: { ...enqueue.execution, storeId: runtimeStoreId },
  });

  assert.equal(normalized.input.storeProfile.profileId, "preaureum-handbags");
  assert.equal(normalized.input.storeProfile.storeId, runtimeStoreId);
  assert.equal(normalized.execution.storeId, runtimeStoreId);
});

test("V2 boundary rejects legacy semantic fields and image alt text", () => {
  assert.throws(() => parseSeoGenerationInput({ ...enqueue.input, title: "legacy title" }), /unrecognized/i);
  assert.throws(() => parseSeoGenerationInput({ ...enqueue.input,
    images: [{ ...enqueue.input.images[0], alt: "legacy alt" }] }), /unrecognized/i);
});

test("worker rejects persisted V1 jobs instead of resuming their checkpoints as V2", () => {
  const original = enqueue.execution.originalSnapshot;
  const valid = { ...enqueue, id: "job", storeId: "jeminise", source: "auto_seo", sourceIdentity: "123", original,
    inputHash: "hash", settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "English", instructions: "legacy hidden" },
    status: "IN_PROGRESS", checkpoints: {}, createdAt: 1, updatedAt: 1 } as GptSeoJob;
  assert.doesNotThrow(() => assertV2WorkerJob(normalizePersisted(valid)));
  assert.throws(() => assertV2WorkerJob({ ...valid, execution: undefined } as unknown as GptSeoJob), /INPUT_CONTRACT_UNSUPPORTED|invalid_type/i);
  assert.throws(() => assertV2WorkerJob({ ...valid, input: { ...valid.input, title: "legacy" } } as GptSeoJob), /INPUT_CONTRACT_UNSUPPORTED/);
});

test("worker rejects low-confidence product identity even when reviewRequired is false", async () => {
  const original = enqueue.execution.originalSnapshot;
  const job = normalizePersisted({ ...enqueue, id: "job", storeId: "jeminise", source: "auto_seo", sourceIdentity: "123", original,
    inputHash: "hash", settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "English", instructions: "" },
    status: "IN_PROGRESS", checkpoints: {}, createdAt: 1, updatedAt: 1 } as GptSeoJob);
  const repository = {
    checkpointReceipt: async () => null,
    readJob: async () => job,
    saveCheckpoint: async () => ({ jobId: job.id, status: "IN_PROGRESS" }),
  } as unknown as SeoWorkerRepository;
  const workflow = createWorkerWorkflow(repository, { checkSource: async () => undefined });
  const lease = { jobId: job.id, runId: "run", sessionId: "session", leaseId: "lease", leaseVersion: 1, expiresAt: 10 };
  const analysis = { physicalProductIdentity: "bedding", visualEntities: "pattern", sceneContext: "bedroom",
    identityCandidates: ["bedding"], excludedSceneEntities: ["pillow"], confidence: 0.59, reviewRequired: false,
    typography: { visibleTexts: [], styleSummary: "none" },
    shoppingContext: { targetAudience: [], suitableOccasions: [], useCases: [], buyerIntentKeywords: [] },
    evidence: [{ imageId: "image-1", observation: "A patterned bed covering" }] };
  await assert.rejects(workflow.analysis("token", lease, "request", analysis), (error: unknown) => {
    assert.ok(error instanceof SeoWorkerError);
    assert.equal(error.code, "PRODUCT_IDENTITY_AMBIGUOUS");
    assert.deepEqual(error.reasons, ["LOW_IDENTITY_CONFIDENCE"]);
    return true;
  });
  await assert.rejects(workflow.analysis("token", lease, "review", { ...analysis, confidence: 0.95, reviewRequired: true }), (error: unknown) => {
    assert.ok(error instanceof SeoWorkerError);
    assert.deepEqual(error.reasons, ["IDENTITY_REVIEW_REQUIRED"]);
    return true;
  });
  for (const [requestId, patch, reasons] of [
    ["unknown", { physicalProductIdentity: "unknown" }, ["UNKNOWN_PRODUCT_IDENTITY"]],
    ["missing-candidates", { identityCandidates: undefined }, ["MISSING_IDENTITY_CANDIDATES"]],
    ["invalid-confidence", { confidence: NaN }, ["INVALID_IDENTITY_CONFIDENCE"]],
  ] as const) {
    await assert.rejects(workflow.analysis("token", lease, requestId, { ...analysis, confidence: 0.95, ...patch }), (error: unknown) => {
      assert.ok(error instanceof SeoWorkerError);
      assert.deepEqual(error.reasons, reasons);
      return true;
    });
  }
  await assert.doesNotReject(workflow.analysis("token", lease, "grounded", { ...analysis, confidence: 0.6 }));
});

function normalizePersisted(job: GptSeoJob): GptSeoJob {
  const normalized = normalizeSeoEnqueue(job);
  return { ...job, ...normalized, storeId: normalized.execution.storeId, source: normalized.execution.source,
    sourceIdentity: normalized.execution.sourceIdentity, sourceRevision: normalized.execution.sourceRevision,
    original: normalized.execution.originalSnapshot };
}

test("Preaureum worker keeps the wallet out of research, SEO drafts and crawler or Auto SEO search intents", async () => {
  const profile = resolveStoreProfile({ profileId: "preaureum-handbags", storeId: "preaureum_dev" });
  assert.ok(profile);
  for (const source of ["amazon", "auto_seo", "etsy"] as const) {
    const original = { ...(source === "etsy" ? { etsyCatalogOnly: true, preset: "preaureum_handbag_v1" } : {}), crawlerClassificationMode: "automatic", variants: [
      { options: { Size: "Medium", "Matching wallet": "No" }, selectedOptions: [{ name: "Matching wallet", value: "No" }] },
      { options: { Size: "Medium", "Matching wallet": "Yes" }, selectedOptions: [{ name: "Matching wallet", value: "Yes" }] },
    ] };
    const input = { ...enqueue.input, niche: "Personalized Handbags & Wallets",
      storeProfile: { ...profile, profileVersion: "2.2.0", niche: "Personalized Handbags & Wallets" } };
    const job = normalizePersisted({ ...enqueue, input,
      execution: { ...enqueue.execution, storeId: profile.storeId, source, originalSnapshot: original },
      id: "preaureum-job", storeId: profile.storeId, source, sourceIdentity: "123", original,
      inputHash: "hash", settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "English", instructions: "" },
      status: "IN_PROGRESS", checkpoints: { analysis: {}, research: {} }, createdAt: 1, updatedAt: 1 } as GptSeoJob);
    let saved: unknown;
    const repository = { checkpointReceipt: async () => null, readJob: async () => job,
      saveCheckpoint: async (_token: string, _lease: unknown, input: { payload: unknown }) => { saved = input.payload; return {}; },
    } as unknown as SeoWorkerRepository;
    const handbagCategory = { ...beddingCategory, name: "Satchel Bags",
      fullName: "Apparel & Accessories > Handbags, Wallets & Cases > Handbags > Satchel Bags" };
    const workflow = createWorkerWorkflow(repository, { checkSource: async () => undefined,
      classificationCatalog: async () => ({ collections: [{ id: "collection-1", title: "Floral", description: "" }], productTypes: ["Handbag"] }),
      categoryMetafields: async () => ({ ...categoryContext, storeId: profile.storeId }),
      taxonomyCategoryResolve: async () => handbagCategory,
      tagContext: async () => ({ ...autoTagContext, storeId: profile.storeId }),
    });
    const lease = { jobId: job.id, runId: "run", sessionId: "session", leaseId: "lease", leaseVersion: 1, expiresAt: 10 };
    const context = await workflow.context("token", lease);
    assert.equal(context.input.niche, "Personalized Handbags");
    if (source === "etsy") {
      assert.match(context.walletGalleryInstructions ?? "", /matchingWallet/);
      continue;
    }
    assert.equal(context.walletGalleryInstructions, undefined);
    assert.ok(context.walletPolicy?.allowedFaq);
    if (source === "amazon") {
      assert.deepEqual(context.classification?.searchIntentVariantOptions, [{ name: "Size", values: ["Medium"] }]);
    }
    const checkFields = (...fields: string[]) => (error: unknown) => {
      assert.ok(error instanceof PreaureumWalletContentError);
      assert.deepEqual(error.fields, fields);
      return true;
    };
    await workflow.analysis("token", lease, "analysis", {
      physicalProductIdentity: "Structured handbag with optional wallet", visualEntities: "Pink flowers", sceneContext: "Bag beside a wallet",
      typography: { visibleTexts: [], styleSummary: "none" }, identityCandidates: ["handbag"], excludedSceneEntities: [],
      shoppingContext: { targetAudience: [], suitableOccasions: [], useCases: [], buyerIntentKeywords: [] },
      reviewRequired: false, confidence: 0.95, evidence: [{ imageId: "image-1", observation: "A structured floral handbag" }],
    });
    assert.equal((saved as { physicalProductIdentity: string }).physicalProductIdentity, "Structured handbag");
    await assert.rejects(workflow.research("token", lease, "bad-seed", ["floral wallet"]), checkFields("seeds[0]"));
    await assert.rejects(workflow.keywords("token", lease, "bad-keyword", ["floral handbag and wallet"], "Visible artwork"),
      checkFields("keywords[0]"));
    const searchIntents = testSearchIntents("floral handbag", ["image-1"]);
    const classification = { status: "ready", collectionId: "collection-1", productType: "Handbag",
      taxonomyCategoryId: handbagCategory.id, categoryMetafields: categoryProposal, reason: "Floral handbag",
      seoTagProfile: { product: "Handbag", theme: "Flowers", audience: "", occasion: "", isPersonalized: false },
      evidence: { imageIds: ["image-1"], visualTheme: "Flowers", collectionTheme: "Floral", alternatives: [] }, searchIntents };
    const tagging = { version: 1, sourceHash: autoTagContext.sourceHash,
      personalization: { hasVisibleCustomizationEvidence: false, imageIds: ["image-1"], reason: "Fixed floral artwork" },
      searchIntents };
    const valid = {
      draft: { productTitle: "Floral Handbag", aeo_faq: [context.walletPolicy.allowedFaq] },
      alts: { "image-1": "Floral handbag shown beside a matching wallet" },
      ...(source === "amazon" ? { classification }
        : { tagging, category: { taxonomyCategoryId: handbagCategory.id, reason: "Floral handbag", categoryMetafields: categoryProposal } }),
    };
    const invalidIntents = [{ ...searchIntents[0], tag: "floral matching wallet" }, ...searchIntents.slice(1)];
    await assert.rejects(workflow.submit("token", lease, "bad-title-and-intent", {
      ...valid, draft: { productTitle: "Floral Handbag With Optional Wallet" },
      ...(source === "amazon" ? { classification: { ...classification, searchIntents: invalidIntents } }
        : { tagging: { ...tagging, searchIntents: invalidIntents } }),
    }), checkFields("draft.productTitle", source === "amazon" ? "classification.searchIntents[0]" : "tagging.searchIntents[0]"));
    await workflow.submit("token", lease, "valid", valid);
    assert.deepEqual((saved as { draft: unknown }).draft, valid.draft);
  }
});

test("Preaureum Amazon workflow enforces configured Leather Handbag fixedProductType", async () => {
  const profile = resolveStoreProfile({ profileId: "preaureum-handbags", storeId: "preaureum" });
  assert.ok(profile);
  const original = {
    crawlerClassificationMode: "automatic",
    crawlerConfiguredProductType: "Leather Handbag",
    preset: "preaureum_handbag_wallet_v1",
    variants: [
      { options: { Size: 'Medium (11.4" W x 7.9" H x 4.7" D)', "Would you like to purchase a matching Leather Long Wallet?": "No, thank you" } },
      { options: { Size: 'Medium (11.4" W x 7.9" H x 4.7" D)', "Would you like to purchase a matching Leather Long Wallet?": "Yes, I want to" } },
    ],
  };
  const input = { ...enqueue.input, niche: profile.niche, storeProfile: profile };
  const job = normalizePersisted({
    ...enqueue,
    input,
    execution: { ...enqueue.execution, storeId: "preaureum", source: "amazon", originalSnapshot: original },
    id: "preaureum-fixed-type-job",
    storeId: "preaureum",
    source: "amazon",
    sourceIdentity: "preaureum-123",
    original,
    inputHash: "hash",
    settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "English", instructions: "" },
    status: "IN_PROGRESS",
    checkpoints: { analysis: {}, research: {} },
    createdAt: 1,
    updatedAt: 1,
  } as GptSeoJob);
  let saved: unknown;
  const repository = {
    checkpointReceipt: async () => null,
    readJob: async () => job,
    saveCheckpoint: async (_token: string, _lease: unknown, payload: { payload: unknown }) => { saved = payload.payload; return {}; },
  } as unknown as SeoWorkerRepository;
  const handbagCategory = {
    ...beddingCategory,
    name: "Satchel Bags",
    fullName: "Apparel & Accessories > Handbags, Wallets & Cases > Handbags > Satchel Bags",
  };
  const workflow = createWorkerWorkflow(repository, {
    checkSource: async () => undefined,
    classificationCatalog: async () => ({ collections: [{ id: "collection-1", title: "Floral", description: "" }], productTypes: ["Leather Handbag"] }),
    categoryMetafields: async () => ({ ...categoryContext, storeId: "preaureum" }),
    taxonomyCategoryResolve: async () => handbagCategory,
  });
  const lease = { jobId: job.id, runId: "run", sessionId: "session", leaseId: "lease", leaseVersion: 1, expiresAt: 10 };
  const context = await workflow.context("token", lease);
  assert.equal(context.classification?.fixedProductType, "Leather Handbag");
  assert.ok(context.walletPolicy?.allowedFaq);

  const searchIntents = testSearchIntents("floral leather handbag", ["image-1"]);
  const baseClassification = {
    status: "ready",
    collectionId: "collection-1",
    productType: "Tote Bag",
    taxonomyCategoryId: handbagCategory.id,
    categoryMetafields: categoryProposal,
    reason: "Floral leather handbag",
    seoTagProfile: { product: "Leather Handbag", theme: "Flowers", audience: "", occasion: "", isPersonalized: false },
    evidence: { imageIds: ["image-1"], visualTheme: "Flowers", collectionTheme: "Floral", alternatives: [] },
    searchIntents,
  };
  await assert.rejects(
    workflow.submit("token", lease, "wrong-type", {
      draft: { productTitle: "Floral Handbag", aeo_faq: [context.walletPolicy.allowedFaq] },
      alts: { "image-1": "Floral handbag" },
      classification: baseClassification,
    }),
    /CLASSIFICATION_INVALID|PRODUCT_TYPE/i,
  );
  await workflow.submit("token", lease, "right-type", {
    draft: { productTitle: "Floral Handbag", aeo_faq: [context.walletPolicy.allowedFaq] },
    alts: { "image-1": "Floral handbag" },
    classification: { ...baseClassification, productType: "Leather Handbag" },
  });
  assert.equal((saved as { classification?: { productType?: string } }).classification?.productType, "Leather Handbag");
});

test("crawler classification is required in manual and automatic modes but never enabled for Auto SEO", async () => {
  for (const { source, classificationMode } of [
    { source: "amazon", classificationMode: "automatic" },
    { source: "amazon", classificationMode: "manual" },
    { source: "auto_seo", classificationMode: "automatic" },
  ] as const) {
    const original = { crawlerClassificationMode: classificationMode, crawlerConfiguredProductType: "Bedding", updatedAt: "v1", title: "UNTRUSTED_OLD_TITLE" };
    const job = normalizePersisted({ ...enqueue, execution: { ...enqueue.execution, source, originalSnapshot: original },
      id: "classification-job", storeId: "jeminise", source, sourceIdentity: "123", original,
      inputHash: "hash", settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "English", instructions: "" },
      status: "IN_PROGRESS", checkpoints: {}, createdAt: 1, updatedAt: 1 } as GptSeoJob);
    let saved: unknown;
    const repository = { checkpointReceipt: async () => null, readJob: async () => job,
      saveCheckpoint: async (_token: string, _lease: unknown, input: { payload: unknown }) => {
        saved = input.payload; return { jobId: job.id, status: "VALIDATING" };
      } } as unknown as SeoWorkerRepository;
    let catalogReads = 0;
    const workflow = createWorkerWorkflow(repository, { checkSource: async () => undefined,
      tagContext: async () => autoTagContext,
      categoryMetafields: async () => categoryContext,
      taxonomyCategoryResolve: async (_storeId, categoryId) => categoryId === beddingCategory.id ? beddingCategory : null,
      classificationCatalog: async storeId => {
      assert.equal(storeId, "jeminise"); catalogReads += 1;
      return { collections: [{ id: "gid://shopify/Collection/1", title: "Dragons", description: "" }], productTypes: ["Bedding"] };
    } });
    const lease = { jobId: job.id, runId: "run", sessionId: "session", leaseId: "lease", leaseVersion: 1, expiresAt: 10 };
    const context = await workflow.context("token", lease);
    assert.doesNotMatch(JSON.stringify(context), /UNTRUSTED_OLD_TITLE/);
    assert.equal(Boolean(context.classification), source === "amazon");
    const submission = { draft: { productTitle: "Dragon bedding" }, alts: {}, classification: {
      status: "ready", collectionId: "gid://shopify/Collection/1", productType: "bedding", taxonomyCategoryId: beddingCategory.id, categoryMetafields: categoryProposal, reason: "Viewed bed covering with dragons",
      searchIntents: testSearchIntents("dragon bedding", job.input.images.map(image => image.id)),
      seoTagProfile: { product: "Bedding", theme: "Dragon", audience: "Fantasy Fans", occasion: "Housewarming", isPersonalized: false },
      evidence: { imageIds: job.input.images.map(image => image.id), visualTheme: "Dragon", collectionTheme: "Dragons", alternatives: [] } } };
    const autoCategory = { taxonomyCategoryId: beddingCategory.id, reason: "Viewed bedding", categoryMetafields: categoryProposal };
    const autoTagging = { version: 1, sourceHash: autoTagContext.sourceHash,
      personalization: { hasVisibleCustomizationEvidence: false, imageIds: ["image-1"], reason: "Fixed dragon design" },
      searchIntents: submission.classification.searchIntents };
    await workflow.submit("token", lease, "submit", source === "auto_seo" ? { ...submission, category: autoCategory, tagging: autoTagging } : submission);
    assert.deepEqual(saved, source === "amazon" ? { ...submission, classification: { ...submission.classification, productType: "Bedding",
      categoryMetafields: categoryContext, derivedSeoTags: submission.classification.searchIntents.map(entry => entry.tag) } } : {
        draft: submission.draft, alts: submission.alts, category: { ...autoCategory,
          categoryName: beddingCategory.name, categoryFullName: beddingCategory.fullName, categoryMetafields: categoryContext },
        tagging: { ...autoTagContext, ...autoTagging, tags: autoTagging.searchIntents.map(entry => entry.tag) },
      });
    if (source === "auto_seo") assert.equal(catalogReads, 0);
    if (source === "amazon") {
      await assert.rejects(workflow.submit("token", lease, "wrong-fixed-type", { ...submission,
        classification: { ...submission.classification, productType: "Blanket" } }), /CLASSIFICATION_PRODUCT_TYPE_FIXED/);
    }
  }
});

test("automatic submission requires classification and preserves checkpoints until repaired", async () => {
  const original = { crawlerClassificationMode: "automatic" };
  const job = normalizePersisted({ ...enqueue, execution: { ...enqueue.execution, source: "amazon", originalSnapshot: original },
    id: "classification-offline", storeId: "jeminise", source: "amazon", sourceIdentity: "123", original,
    inputHash: "hash", settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "English", instructions: "" },
    status: "IN_PROGRESS", checkpoints: {}, createdAt: 1, updatedAt: 1 } as GptSeoJob);
  let saved: unknown;
  const repository = { checkpointReceipt: async () => null, readJob: async () => job,
    saveCheckpoint: async (_token: string, _lease: unknown, input: { payload: unknown }) => { saved = input.payload; return {}; },
  } as unknown as SeoWorkerRepository;
  let offline = false;
  const workflow = createWorkerWorkflow(repository, { checkSource: async () => undefined,
    categoryMetafields: async () => categoryContext,
    taxonomyCategoryResolve: async (_storeId, categoryId) => categoryId === beddingCategory.id ? beddingCategory : null,
    classificationCatalog: async () => {
      if (offline) throw new Error("Unavailable");
      return { collections: [{ id: "collection-1", title: "Dragon", description: "" }], productTypes: ["Bedding"] };
    } });
  const lease = { jobId: job.id, runId: "run", sessionId: "session", leaseId: "lease", leaseVersion: 1, expiresAt: 10 };
  const draft = { draft: { productTitle: "Preserved SEO" }, alts: {} };
  await assert.rejects(workflow.submit("token", lease, "missing", draft), /CLASSIFICATION_REQUIRED/);
  await assert.rejects(workflow.submit("token", lease, "invalid", { ...draft, classification: { status: "ready", taxonomyCategoryId: beddingCategory.id } }), /CLASSIFICATION_INVALID/);
  const classification = { status: "ready", collectionId: "collection-1", productType: "Bedding", taxonomyCategoryId: beddingCategory.id, categoryMetafields: categoryProposal, reason: "Viewed dragon bedding",
    searchIntents: testSearchIntents("dragon bedding", job.input.images.map(image => image.id)),
      seoTagProfile: { product: "Bedding", theme: "Dragon", audience: "Fantasy Fans", occasion: "Housewarming", isPersonalized: false },
    evidence: { imageIds: job.input.images.map(image => image.id), visualTheme: "Dragon", collectionTheme: "Dragon", alternatives: [] } };
  await assert.rejects(workflow.submit("token", lease, "missing-evidence", { ...draft, classification: { ...classification, evidence: undefined } }), /CLASSIFICATION_EVIDENCE_REQUIRED/);
  await assert.rejects(workflow.submit("token", lease, "no-type", { ...draft, classification: { ...classification, productType: undefined } }), /CLASSIFICATION_PRODUCT_TYPE_REQUIRED/);
  await assert.rejects(workflow.submit("token", lease, "uncertain", { ...draft, classification: { ...classification, status: "needs_review" } }), /CLASSIFICATION_UNRESOLVED/);
  await assert.rejects(workflow.submit("token", lease, "wrong-store", { ...draft, classification: { ...classification, collectionId: "other" } }), /CLASSIFICATION_COLLECTION_INVALID/);
  offline = true;
  assert.equal((await workflow.context("token", lease)).classification?.catalog, null);
  await assert.rejects(workflow.submit("token", lease, "offline", { ...draft, classification }), /CLASSIFICATION_CATALOG_UNAVAILABLE/);
  assert.equal(saved, undefined);
  offline = false;
  await workflow.submit("token", lease, "repaired", { ...draft, classification });
  assert.deepEqual(saved, { ...draft, classification: { ...classification,
    categoryMetafields: categoryContext, derivedSeoTags: classification.searchIntents.map(entry => entry.tag) } });
});

test("Jeminise classification always requires a live leaf category and preserves the fixed product type", async () => {
  const original = { crawlerClassificationMode: "manual", crawlerConfiguredProductType: "Bedding" };
  const job = normalizePersisted({ ...enqueue, execution: { ...enqueue.execution, source: "amazon", originalSnapshot: original },
    id: "jeminise-category", storeId: "jeminise", source: "amazon", sourceIdentity: "123", original,
    inputHash: "hash", settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "English", instructions: "" },
    status: "IN_PROGRESS", checkpoints: {}, createdAt: 1, updatedAt: 1 } as GptSeoJob);
  const saved: unknown[] = [];
  const repository = { checkpointReceipt: async () => null, readJob: async () => job,
    saveCheckpoint: async (_token: string, _lease: unknown, input: { payload: unknown }) => { saved.push(input.payload); return {}; },
  } as unknown as SeoWorkerRepository;
  const category = { id: "gid://shopify/TaxonomyCategory/hg-15-1-11", name: "Bedding Sets",
    fullName: "Home & Garden > Linens & Bedding > Bedding > Bedding Sets", isLeaf: true };
  let unavailable = false;
  const workflow = createWorkerWorkflow(repository, { checkSource: async () => undefined,
    categoryMetafields: async () => categoryContext,
    classificationCatalog: async () => ({ collections: [{ id: "cats", title: "Cats", description: "Cat bedding" }], productTypes: ["Bedding"] }),
    taxonomyCategorySearch: async () => [category],
    taxonomyCategoryResolve: async (_storeId, categoryId) => {
      if (unavailable) throw new Error("Shopify unavailable");
      return categoryId === category.id ? category : categoryId === "parent" ? { ...category, id: "parent", isLeaf: false } : null;
    },
  });
  const lease = { jobId: job.id, runId: "run", sessionId: "session", leaseId: "lease", leaseVersion: 1, expiresAt: 10 };
  const context = await workflow.context("token", lease);
  assert.equal(context.classification?.taxonomyCategoryRequired, true);
  assert.equal(context.classification?.fixedProductType, "Bedding");
  assert.deepEqual((await workflow.taxonomyCategories("token", lease, "bedding sets")).categories, [category]);
  const classification = { status: "ready", collectionId: "cats", productType: "Bedding", categoryMetafields: categoryProposal, reason: "Viewed cat bedding",
    seoTagProfile: { product: "Bedding", theme: "Cat", audience: "", occasion: "", isPersonalized: false },
    searchIntents: testSearchIntents("cat bedding", ["image-1"]),
    evidence: { imageIds: ["image-1"], visualTheme: "Cats", collectionTheme: "Cats", alternatives: [] } };
  const draft = { draft: { productTitle: "Cat bedding" }, alts: {} };
  for (const taxonomyCategoryId of [undefined, "invented", "parent"]) {
    await assert.rejects(workflow.submit("token", lease, `invalid-${taxonomyCategoryId}`, {
      ...draft, classification: { ...classification, taxonomyCategoryId },
    }), /CLASSIFICATION_TAXONOMY_INVALID/);
  }
  assert.equal(saved.length, 0);
  unavailable = true;
  await assert.rejects(workflow.submit("token", lease, "offline", {
    ...draft, classification: { ...classification, taxonomyCategoryId: category.id },
  }), /CLASSIFICATION_TAXONOMY_UNAVAILABLE/);
  unavailable = false;
  await workflow.submit("token", lease, "repaired", { ...draft, classification: { ...classification, taxonomyCategoryId: category.id } });
  assert.deepEqual(saved, [{ ...draft, classification: { ...classification, categoryMetafields: categoryContext, taxonomyCategoryId: category.id, derivedSeoTags: classification.searchIntents.map(entry => entry.tag) } }]);
});

test("collection blocker labels come only from the authenticated store, including after a catalog lookup fails", async () => {
  const repository = { identify: async () => ({ storeId: "current-store" }) } as unknown as SeoWorkerRepository;
  const calls: string[] = [];
  const workflow = createWorkerWorkflow(repository, { checkSource: async () => {}, classificationCatalog: async storeId => {
    calls.push(storeId);
    if (calls.length > 1) throw new Error("offline");
    return { collections: [{ id: "local", title: "In this store", description: "", assignment: { mode: "tags", tags: ["Sports"] } }], productTypes: [] };
  } });
  assert.deepEqual(await workflow.classificationCollectionDetails("token", ["other-store", "local"]), {
    titles: ["In this store"], rules: ["In this store — Yêu cầu tag “Sports”."],
  });
  assert.deepEqual(await workflow.classificationCollectionDetails("token", ["local"]), { titles: [], rules: [] });
  assert.deepEqual(calls, ["current-store", "current-store"]);
});

test("non-Jeminise manual classification searches and validates Shopify taxonomy", async () => {
  const original = { crawlerClassificationMode: "manual" };
  const job = normalizePersisted({ ...enqueue, input: { ...enqueue.input, storeProfile: { ...enqueue.input.storeProfile, storeId: "capozen" } },
    execution: { ...enqueue.execution, storeId: "capozen", source: "amazon", originalSnapshot: original },
    id: "taxonomy-job", storeId: "capozen", source: "amazon", sourceIdentity: "123", original,
    inputHash: "hash", settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "English", instructions: "" },
    status: "IN_PROGRESS", checkpoints: {}, createdAt: 1, updatedAt: 1 } as GptSeoJob);
  let saved: unknown;
  const repository = { checkpointReceipt: async () => null, readJob: async () => job,
    saveCheckpoint: async (_token: string, _lease: unknown, input: { payload: unknown }) => { saved = input.payload; return {}; },
  } as unknown as SeoWorkerRepository;
  const category = { id: "gid://shopify/TaxonomyCategory/hg-3-2", name: "Rugs", fullName: "Home & Garden > Decor > Rugs", isLeaf: true };
  const workflow = createWorkerWorkflow(repository, { checkSource: async () => undefined,
    categoryMetafields: async () => ({ ...categoryContext, storeId: "capozen", categoryId: category.id }),
    classificationCatalog: async () => ({ collections: [{ id: "collection-1", title: "Ocean", description: "Ocean designs" }], productTypes: ["Rug"] }),
    taxonomyCategorySearch: async (storeId, query) => { assert.equal(storeId, "capozen"); assert.equal(query, "area rug"); return [category]; },
    taxonomyCategoryResolve: async (storeId, categoryId) => { assert.equal(storeId, "capozen"); return categoryId === category.id ? category : null; },
  });
  const lease = { jobId: job.id, runId: "run", sessionId: "session", leaseId: "lease", leaseVersion: 1, expiresAt: 10 };
  assert.deepEqual(await workflow.taxonomyCategories("token", lease, "area rug"), { query: "area rug", categories: [category] });
  const classification = { status: "ready", collectionId: "collection-1", productType: "Rug", taxonomyCategoryId: category.id, categoryMetafields: { ...categoryProposal, categoryId: category.id },
    searchIntents: testSearchIntents("ocean rug", job.input.images.map(image => image.id)),
    reason: "Viewed ocean rug", seoTagProfile: { product: "Area Rug", theme: "Ocean", audience: "Coastal Decor Fans", occasion: "Housewarming", isPersonalized: false },
    evidence: { imageIds: job.input.images.map(image => image.id), visualTheme: "Ocean", collectionTheme: "Ocean designs", alternatives: [] } };
  await workflow.submit("token", lease, "submit-taxonomy", { draft: { productTitle: "Ocean rug" }, alts: {}, classification });
  assert.deepEqual((saved as { classification: { derivedSeoTags: string[] } }).classification.derivedSeoTags,
    classification.searchIntents.map(entry => entry.tag));
  await assert.rejects(workflow.submit("token", lease, "bad-taxonomy", { draft: {}, alts: {}, classification: { ...classification,
    taxonomyCategoryId: "gid://shopify/TaxonomyCategory/invented" } }), /CLASSIFICATION_TAXONOMY_INVALID/);
});

test("default crawler size labels are a separate context, validated durable checkpoint and retryable repair", async () => {
  for (const profile of ["default", "preaurem", "jeminise"]) {
    const original = { crawlerProfileSlug: profile, crawlerSizeOptionsVersion: 1, title: "UNTRUSTED_TITLE",
      variants: [{ id: "stable-id", options: { Size: "1.5x1.5 ft (!!!)", Color: "PRIVATE_COLOR" } }] };
    const job = normalizePersisted({ ...enqueue, execution: { ...enqueue.execution, source: "amazon", originalSnapshot: original },
      id: "size-job", storeId: "jeminise", source: "amazon", sourceIdentity: "123", original,
      inputHash: "hash", settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "English", instructions: "" },
      status: "IN_PROGRESS", checkpoints: {}, createdAt: 1, updatedAt: 1 } as GptSeoJob);
    let saved: unknown;
    let replay: unknown = null;
    const repository = { checkpointReceipt: async () => replay, readJob: async () => job,
      saveCheckpoint: async (_token: string, _lease: unknown, input: { payload: unknown }) => { saved = input.payload; return { status: "VALIDATING" }; },
    } as unknown as SeoWorkerRepository;
    const workflow = createWorkerWorkflow(repository, { checkSource: async () => undefined });
    const lease = { jobId: job.id, runId: "run", sessionId: "session", leaseId: "lease", leaseVersion: 1, expiresAt: 10 };
    const context = await workflow.context("token", lease);
    assert.doesNotMatch(JSON.stringify(context), /UNTRUSTED_TITLE|PRIVATE_COLOR/);
    assert.deepEqual(Object.keys(context.input).sort(), ["images", "niche", "storeProfile"]);
    const draft = { draft: { productTitle: "Preserved SEO" }, alts: {} };
    if (profile !== "default") {
      assert.equal(context.sizeOptions, undefined);
      await workflow.submit("token", lease, "submit", { ...draft, sizeOptions: { version: 1, groups: [] } });
      assert.deepEqual(saved, draft);
      continue;
    }
    assert.ok(context.sizeOptions);
    await assert.rejects(workflow.submit("token", lease, "missing", draft), /SIZE_OPTIONS_REQUIRED/);
    assert.equal(saved, undefined);
    const group = context.sizeOptions.groups[0];
    const sizeOptions = { version: 1, groups: [{ groupId: group.groupId, label: group.label, reason: "Remove decoration",
      choices: [{ choiceId: group.choices[0].choiceId, label: "1.5x1.5 ft" }] }] };
    await workflow.submit("token", lease, "complete", { ...draft, sizeOptions });
    function readSaved(): unknown { return saved; }
    const stored = readSaved();
    assert.ok(stored && typeof stored === "object" && "sizeOptions" in stored && "draft" in stored);
    assert.deepEqual(stored.draft, draft.draft);
    assert.ok(stored.sizeOptions && typeof stored.sizeOptions === "object" && "sourceHash" in stored.sizeOptions);
    replay = { status: "VALIDATING", replay: true };
    assert.deepEqual(await workflow.submit("token", lease, "complete", { ...draft, sizeOptions }), replay);
  }
});

test("Chillgen Amazon workflow enforces configured DES fixedProductType and skips size re-normalization", async () => {
  const profile = resolveStoreProfile({ profileId: "capozen-rugs", storeId: "chillgen-real" });
  assert.ok(profile);
  const original = {
    crawlerClassificationMode: "automatic",
    crawlerProfileSlug: "chillgen",
    crawlerConfiguredProductType: "Runner Rug",
    preset: "chillgen_kitchen_runner_v1",
    variants: [
      { options: { "Choose Your Size": 'XS - 20"x31"' } },
      { options: { "Choose Your Size": "Rug Set 1 (XS + M)" } },
    ],
  };
  const input = { ...enqueue.input, niche: profile.niche, storeProfile: profile };
  const job = normalizePersisted({
    ...enqueue,
    input,
    execution: { ...enqueue.execution, storeId: "chillgen-real", source: "amazon", originalSnapshot: original },
    id: "chillgen-fixed-type-job",
    storeId: "chillgen-real",
    source: "amazon",
    sourceIdentity: "chillgen-123",
    original,
    inputHash: "hash",
    settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "English", instructions: "" },
    status: "IN_PROGRESS",
    checkpoints: { analysis: {}, research: {} },
    createdAt: 1,
    updatedAt: 1,
  } as GptSeoJob);
  const repository = {
    checkpointReceipt: async () => null,
    readJob: async () => job,
    saveCheckpoint: async () => ({}),
  } as unknown as SeoWorkerRepository;
  const workflow = createWorkerWorkflow(repository, {
    checkSource: async () => undefined,
    classificationCatalog: async () => ({
      collections: [{ id: "collection-1", title: "Kitchen Rugs", description: "" }],
      productTypes: ["Area Rug", "Runner Rug", "Doormat"],
    }),
    categoryMetafields: async () => ({ ...categoryContext, storeId: "chillgen-real" }),
    taxonomyCategoryResolve: async () => beddingCategory,
  });
  const lease = { jobId: job.id, runId: "run", sessionId: "session", leaseId: "lease", leaseVersion: 1, expiresAt: 10 };
  const context = await workflow.context("token", lease);
  assert.equal(context.classification?.fixedProductType, "Runner Rug");
  assert.equal(context.sizeOptions, undefined);
});

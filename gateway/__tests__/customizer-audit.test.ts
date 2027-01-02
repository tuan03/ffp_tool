import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { GptSeoJob } from "../../src/modules/custom-gpt-seo";
import { checkExternalSeoDraft, resolveStoreProfile } from "../../src/modules/seo-content";
import { normalizeSeoEnqueue } from "../custom-gpt-seo/input-contract";
import { applyCustomizerAudit, buildCustomizerControlDigest, compileCustomizerGraph, getCustomizerAuditContext, resolveCustomizerObservation, validateCustomizerAuditSubmission } from "../seo-worker/customizer-audit";
import { SeoWorkerError } from "../seo-worker/protocol";
import { createWorkerMcpServer, customizerAssessmentSchema } from "../seo-worker/mcp-server";
import { encodeWorkToken } from "../seo-worker/protocol-handshake";
import type { SeoWorkerRepository } from "../seo-worker/repository";
import { createWorkerWorkflow } from "../seo-worker/workflow";
import { createWorkerWorkflowEngine } from "../seo-worker/workflow-engine";

const source = { hasCustomization: true, textInputs: [{ id: "name", label: "Name" }] };
const current = { hasCustomization: true, textInputs: [{ id: "generic", label: "Customize Your Item" }] };

function job(firstImageId = "first"): GptSeoJob {
  const profile = resolveStoreProfile({ storeId: "jeminise", siteDomain: "jeminise.com" });
  assert.ok(profile);
  const original = { crawlerCustomizerAuditVersion: 2, customization: current, customizationAuditSource: source };
  const normalized = normalizeSeoEnqueue({
    input: { images: [{ id: firstImageId, url: "https://cdn.shopify.com/first.jpg" },
      { id: "second", url: "https://cdn.shopify.com/second.jpg" }], niche: "Blanket", storeProfile: profile },
    execution: { storeId: "jeminise", source: "amazon", sourceIdentity: "amazon:item", providerId: "codex_mcp",
      pipelineVersion: "seo-worker-v2", originalSnapshot: original },
  });
  return { ...normalized, id: "job", storeId: "jeminise", source: "amazon", sourceIdentity: "amazon:item",
    original, inputHash: "hash", settings: { provider: "codex_mcp", batchSize: 1, version: 1,
      language: "English", instructions: "" }, status: "IN_PROGRESS", checkpoints: {}, createdAt: 1, updatedAt: 1 };
}

test("customizer audit exposes current and source JSON with a stable first-image contract", () => {
  const context = getCustomizerAuditContext(job());
  assert.ok(context);
  assert.equal(context.firstImageId, "first");
  assert.deepEqual(context.imageIds, ["first"]);
  assert.equal(context.hasCurrentJson, true);
  assert.equal(context.hasSourceJson, true);
  assert.deepEqual(context.current, current);
  assert.deepEqual(context.source, source);
  assert.equal(context.rendererSchema.schemaVersion, 1);
  assert.equal(context.rendererSchema.controlTypes.text, "TextInputComponent");
});

test("customizer instructions require a binary judgment from the main image", () => {
  const context = getCustomizerAuditContext(job());
  assert.ok(context);
  assert.match(context.instructions, /Empty fontGroups or placements alone are not an error/);
  assert.match(context.instructions, /firstImageId/);
  assert.match(context.instructions, /either static or custom/);
});

test("customizer audit restores only the exact source snapshot and verifies custom", () => {
  const target = job();
  const context = getCustomizerAuditContext(target);
  assert.ok(context);
  const validated = validateCustomizerAuditSubmission(target, { version: 2, sourceHash: context.sourceHash,
    outcome: "mismatched", action: "restore_source", confidence: 0.96, reason: "Source control matches the editable name evidence",
    hasVisibleCustomizationEvidence: true,
    imageEvidence: [{ imageId: "first", observation: "The primary design shows a dedicated editable-name area" }],
    sourceEvidence: ["source.textInputs[name]"] });
  assert.deepEqual(validated?.normalizedCustomization, source);
  assert.equal(validated?.auditStatus, "verified_custom");
  assert.equal(validated?.verdict, "custom");
  assert.deepEqual(applyCustomizerAudit({ customization: current }, validated), {
    customization: source,
    customizerAuditStatus: "verified_custom",
  });
});

test("customizer audit removes false-positive JSON and verifies a static design", () => {
  const target = job();
  const context = getCustomizerAuditContext(target);
  assert.ok(context);
  const validated = validateCustomizerAuditSubmission(target, { version: 2, sourceHash: context.sourceHash,
    outcome: "static", action: "remove_customizer", confidence: 0.8,
    hasVisibleCustomizationEvidence: false,
    reason: "The main image shows fixed artwork without editable slots",
    imageEvidence: [{ imageId: "first", observation: "The design is a complete static composition" }],
    sourceEvidence: ["current control is unrelated generic input"] });
  assert.equal(validated?.auditStatus, "verified_static");
  assert.equal(validated?.verdict, "static");
  assert.equal(validated?.normalizedCustomization, null);
});

test("a verified Amazon designed offer keeps the purchased form when the main image looks static", () => {
  const target = job();
  const form = { ...source, pricing: { designSelection: { version: 1,
    fixedChoices: [{ componentId: "style", optionId: "full", amount: 19.99 }], choiceGroupIds: [] } } };
  const designedJob = { ...target, execution: { ...target.execution, originalSnapshot: {
    crawlerCustomizerAuditVersion: 2, customization: form, customizationAuditSource: form,
  } } };
  const context = getCustomizerAuditContext(designedJob);
  assert.ok(context);
  assert.match(context.instructions, /designed offer/i);
  const validated = validateCustomizerAuditSubmission(designedJob, {
    version: 2, sourceHash: context.sourceHash, outcome: "static", action: "remove_customizer",
    confidence: 0.95, hasVisibleCustomizationEvidence: false, reason: "The main image shows the finished design.",
    imageEvidence: [{ imageId: "first", observation: "The lettering is printed on the rug." }],
    sourceEvidence: ["The main image is a finished example."],
  });
  assert.deepEqual(validated?.normalizedCustomization, form);
  assert.equal(validated?.action, "keep_current");
  assert.equal(applyCustomizerAudit({ customization: form }, validated).customizerAuditStatus, "verified_custom");
});

test("customizer audit verifies static artwork when crawler correctly returned no JSON", () => {
  const target = job();
  const noCustomizerJob = {
    ...target,
    execution: {
      ...target.execution,
      originalSnapshot: {
        crawlerCustomizerAuditVersion: 2,
        customization: null,
        customizationAuditSource: null,
      },
    },
  };
  const context = getCustomizerAuditContext(noCustomizerJob);
  assert.ok(context);
  const validated = validateCustomizerAuditSubmission(noCustomizerJob, {
    version: 2,
    sourceHash: context.sourceHash,
    outcome: "static",
    action: "remove_customizer",
    confidence: 0.98,
    hasVisibleCustomizationEvidence: false,
    reason: "All product images show a complete fixed design without editable targets",
    imageEvidence: [{ imageId: "first", observation: "No name, text, number, upload, or selectable item slot is present" }],
    sourceEvidence: ["current and source customizer JSON are both absent"],
  });
  assert.equal(validated?.auditStatus, "verified_static");
  assert.equal(validated?.normalizedCustomization, null);
});

test("customizer audit accepts a complete Codex-built name and number customizer", () => {
  const target = job();
  const context = getCustomizerAuditContext(target);
  assert.ok(context);
  const validated = validateCustomizerAuditSubmission(target, { version: 2, sourceHash: context.sourceHash,
    outcome: "mismatched", action: "rebuild_customizer", confidence: 0.96,
    hasVisibleCustomizationEvidence: true,
    reason: "The design contains separate editable name and player-number slots",
    imageEvidence: [{ imageId: "first", observation: "A sample name and number occupy two distinct variable slots" }],
    sourceEvidence: ["current contains only an unrelated generic notes field"],
    targetCustomization: {
      schemaVersion: 1,
      hasCustomization: true,
      surfaces: [],
      optionGroups: [],
      textInputs: [
        { id: "name", type: "TextInputComponent", label: "Name", required: true,
          minLength: 1, maxLength: 50, maxLines: 1, placeholder: "", instructions: "" },
        { id: "player-number", type: "TextInputComponent", label: "Player Number", required: true,
          minLength: 1, maxLength: 3, maxLines: 1, placeholder: "", instructions: "", inputMode: "numeric" },
      ],
      imageInputs: [],
      fontGroups: [],
      colorGroups: [],
      placements: [],
      conditionalRules: [],
      regexChoices: {},
      controlOrder: [
        { type: "text", id: "name" },
        { type: "text", id: "player-number" },
      ],
      componentParent: {},
      componentTypes: { name: "TextInputComponent", "player-number": "TextInputComponent" },
      assets: [],
    } });
  assert.equal(validated?.auditStatus, "verified_custom");
  assert.deepEqual(validated?.normalizedCustomization?.controlOrder, [
    { type: "text", id: "name" },
    { type: "text", id: "player-number" },
  ]);
  assert.deepEqual(validated?.normalizedCustomization?.textInputs?.map(input => ({
    id: input.id, label: input.label, inputMode: input.inputMode,
  })), [
    { id: "name", label: "Name", inputMode: undefined },
    { id: "player-number", label: "Player Number", inputMode: "numeric" },
  ]);
});

test("customizer audit rejects broken references and foreign product assets in a Codex target", () => {
  const target = job();
  const context = getCustomizerAuditContext(target);
  assert.ok(context);
  const proposal = {
    version: 2, sourceHash: context.sourceHash, outcome: "mismatched", action: "rebuild_customizer",
    confidence: 0.96, reason: "The current control does not match the editable name slot",
    hasVisibleCustomizationEvidence: true,
    imageEvidence: [{ imageId: "first", observation: "The design contains one editable name slot" }],
    sourceEvidence: ["current contains a different generic input"],
  };
  assert.throws(() => validateCustomizerAuditSubmission(target, { ...proposal, targetCustomization: {
    schemaVersion: 1, hasCustomization: true, surfaces: [], optionGroups: [], textInputs: [], imageInputs: [],
    fontGroups: [], colorGroups: [], placements: [], conditionalRules: [], regexChoices: {},
    controlOrder: [{ type: "text", id: "missing" }], componentParent: {}, componentTypes: {}, assets: [],
  } }), (error: unknown) => error instanceof SeoWorkerError && error.code === "CUSTOMIZER_AUDIT_INVALID");
  assert.throws(() => validateCustomizerAuditSubmission(target, { ...proposal, targetCustomization: {
    schemaVersion: 1, hasCustomization: true,
    product: { productImageUrl: "https://foreign.example/image.png", previewSize: 400 },
    surfaces: [], optionGroups: [], textInputs: [{ id: "name", type: "TextInputComponent", label: "Name",
      required: true, minLength: 1, maxLength: 50, maxLines: 1, placeholder: "", instructions: "" }],
    imageInputs: [], fontGroups: [], colorGroups: [], placements: [], conditionalRules: [], regexChoices: {},
    controlOrder: [{ type: "text", id: "name" }], componentParent: {},
    componentTypes: { name: "TextInputComponent" }, assets: [],
  } }), (error: unknown) => error instanceof SeoWorkerError && error.code === "CUSTOMIZER_AUDIT_UNSAFE");
});

test("customizer audit records error when required item choices cannot be reconstructed", () => {
  const target = job();
  const context = getCustomizerAuditContext(target);
  assert.ok(context);
  const validated = validateCustomizerAuditSubmission(target, { version: 2, sourceHash: context.sourceHash,
    outcome: "error", action: "mark_error", confidence: 0.95,
    hasVisibleCustomizationEvidence: true,
    reason: "The image requires an item choice but no authoritative choice list exists",
    imageEvidence: [{ imageId: "first", observation: "The design shows a selectable character slot" }],
    sourceEvidence: ["current and source do not contain the available character choices"] });
  assert.equal(validated?.auditStatus, "error");
  assert.equal(validated?.verdict, "custom");
  assert.equal(validated?.normalizedCustomization, null);
});

test("customizer audit rejects uncertainty and unsafe destructive decisions", () => {
  const target = job();
  const context = getCustomizerAuditContext(target);
  assert.ok(context);
  for (const proposal of [
    { outcome: "uncertain", action: "keep_current", confidence: 1, sourceEvidence: ["generic"] },
    { outcome: "static", action: "remove_customizer", confidence: 1, sourceEvidence: ["generic"],
      hasVisibleCustomizationEvidence: false,
      imageEvidence: [{ imageId: "second", observation: "This is not the main image" }] },
    { outcome: "missing", action: "restore_source", confidence: 1, sourceEvidence: [] },
  ]) {
    assert.throws(() => validateCustomizerAuditSubmission(target, { version: 2, sourceHash: context.sourceHash,
      reason: "Unsafe proposal", imageEvidence: [{ imageId: "first", observation: "Insufficient evidence" }], ...proposal }),
    (error: unknown) => error instanceof SeoWorkerError && ["CUSTOMIZER_AUDIT_INVALID", "CUSTOMIZER_AUDIT_UNSAFE"].includes(error.code));
  }
});

test("customizer audit makes the visual conclusion override preserved JSON", () => {
  const target = job();
  const context = getCustomizerAuditContext(target);
  assert.ok(context);
  const common = {
    version: 2 as const,
    sourceHash: context.sourceHash,
    confidence: 0.99,
    reason: "The complete gallery has no visible editable target",
    imageEvidence: [{ imageId: "first", observation: "Fixed artwork with no editable slot" }],
    sourceEvidence: ["preserved source JSON contains a generic text control"],
  };
  assert.throws(() => validateCustomizerAuditSubmission(target, {
    ...common,
    outcome: "mismatched",
    action: "restore_source",
    hasVisibleCustomizationEvidence: false,
  }), (error: unknown) => error instanceof SeoWorkerError && error.code === "CUSTOMIZER_AUDIT_UNSAFE");
  assert.throws(() => validateCustomizerAuditSubmission(target, {
    ...common,
    outcome: "static",
    action: "remove_customizer",
    hasVisibleCustomizationEvidence: true,
  }), (error: unknown) => error instanceof SeoWorkerError && error.code === "CUSTOMIZER_AUDIT_UNSAFE");
});

test("legacy and auto SEO jobs do not receive crawler customizer audit", () => {
  const target = job();
  assert.equal(getCustomizerAuditContext({ ...target, execution: { ...target.execution, source: "auto_seo" } }), undefined);
  assert.equal(getCustomizerAuditContext({ ...target, execution: { ...target.execution, originalSnapshot: {} } }), undefined);
});

test("a main-image observation resolves a matching saved form and identifies missing source data", () => {
  const target = job();
  const context = getCustomizerAuditContext(target);
  assert.ok(context);
  const observation = { sourceHash: context.sourceHash, imageId: "first", observation: "Editable name panel",
    decision: "keep_current" };
  assert.deepEqual(resolveCustomizerObservation(target, observation).normalizedCustomization, current);
  assert.throws(() => resolveCustomizerObservation(target, { ...observation, imageId: "second" }), /CUSTOMIZER_AUDIT_INVALID/);
  const missing = { ...target, execution: { ...target.execution,
    originalSnapshot: { crawlerCustomizerAuditVersion: 2, customization: null, customizationAuditSource: null } } };
  assert.throws(() => resolveCustomizerObservation(missing, {
    ...observation, sourceHash: getCustomizerAuditContext(missing)?.sourceHash,
  }), /CUSTOMIZER_FORM_MISSING/);
});

test("the saved audit drives SEO and AEO grounding even when the main image only shows the name field", () => {
  const target = job();
  const profile = { ...target.input.storeProfile, profileId: "doormats", storeId: "chillgen-real",
    storeName: "Chillgen", niche: "Doormat", catalogPolicies: [], productDescriptionPolicy: undefined };
  const input = { ...target.input, niche: "Doormat", storeProfile: profile };
  const analysis = { physicalProductIdentity: "rectangular doormat", visualEntities: "Great Dane portrait and name field",
    sceneContext: "A single doormat", confidence: 0.9, reviewRequired: false,
    typography: { visibleTexts: [], customizationSampleTexts: [], styleSummary: "Decorative type" },
    shoppingContext: { targetAudience: [], suitableOccasions: [], useCases: [], buyerIntentKeywords: [] },
    evidence: input.images.map(image => ({ imageId: image.id, observation: "A dog motif" })) };
  const draft = { productTitle: "Personalized Great Dane Doormat", aeo_faq: [{ question: "What can I change?", answer: "Add your name." }] };
  assert.deepEqual(checkExternalSeoDraft(input, draft, analysis, false).personalization, [
    "draft.productTitle makes an unsupported personalization claim",
    "draft.aeo_faq[0].answer makes an unsupported personalization claim",
  ]);
  assert.deepEqual(checkExternalSeoDraft(input, draft, analysis, true).personalization, []);
});

test("the Preaureum preflight locates disallowed description wording without blocking the product term in the title", () => {
  const profile = resolveStoreProfile({ storeId: "preaureum_real", profileId: "preaureum-handbags" });
  assert.ok(profile);
  const input = { ...job().input, storeProfile: profile };
  const draft = { productTitle: "Red Cardinal Leather Handbag", intro: "A cardinal against a snowy barn.",
    bullets: [{ label: "Care", text: "The pocket uses a zipper." }], closing: "A leather handbag with a black handle." };
  const issues = checkExternalSeoDraft(input, draft, undefined, false).description;
  for (const [path, term] of [["bullets[0].label", "Care"], ["bullets[0].text", "pocket"],
    ["bullets[0].text", "zipper"], ["closing", "leather"], ["closing", "handbag"], ["closing", "handle"]]) {
    assert.ok(issues.some(issue => issue.startsWith(`draft.${path} `) && issue.includes(JSON.stringify(term))));
  }
  assert.equal(issues.length, 6);
});

test("direct MCP cannot stop a crawler draft for keyword reuse", async () => {
  const repository = {
    resolveWorkToken: async () => ({ lease: {}, job: job() }),
    release: async () => assert.fail("Must not release the product"),
  } as unknown as SeoWorkerRepository;
  const engine = createWorkerWorkflowEngine(repository, { checkSource: async () => undefined });
  await assert.rejects(engine.patchDraft("token", "work", "request", { blocker: { code: "KEYWORD_CONFLICT" } }),
    (error: unknown) => error instanceof SeoWorkerError && error.code === "KEYWORD_REUSE_ALLOWED");
});

test("MCP returns only policy rejections and keeps research intact on keyword conflicts", async () => {
  const base = job();
  const target = { ...base, source: "auto_seo", execution: { ...base.execution, source: "auto_seo" },
    checkpoints: { analysis: { physicalProductIdentity: "Blanket" }, research: { suggestions: { seed: ["floral blanket", "garden throw"] }, source: "google_suggest" } } };
  const lease = { jobId: target.id, runId: "run", sessionId: "session", leaseId: "lease", leaseVersion: 1, expiresAt: 10 };
  let didSave = false;
  const repository = {
    resolveWorkToken: async () => ({ lease, job: target, repairCount: 0 }),
    checkpointReceipt: async () => null,
    readJob: async () => target,
    saveCombinedCheckpoints: async () => { didSave = true; return { jobId: target.id, status: "VALIDATING", repairCount: 0 }; },
    metrics: { record: async () => undefined },
  } as unknown as SeoWorkerRepository;
  const engine = createWorkerWorkflowEngine(repository, {
    checkSource: async () => undefined,
    checkKeywords: async () => ({
      revision: 0, previousKeywords: [], semanticMode: "local_with_gpt_review",
      autoSeoDecision: { approvedKeywords: ["garden throw"], discardedKeywords: ["floral blanket"],
        conflictReasons: { "floral blanket": "unsupported" } },
      conflicts: [{ keyword: "garden throw", matches: [{ url: "https://example.test/other-product",
        title: "Private product title", primaryKeyword: "garden throw" }] }, { keyword: "floral blanket", matches: [] }],
    }),
  });
  const server = createWorkerMcpServer(repository, engine, "token");
  const client = new Client({ name: "keyword-feedback-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name: "job_submit_draft", arguments: {
      workToken: encodeWorkToken(lease),
      keywords: { selected: ["floral blanket", "garden throw"], reason: "Visible garden design" },
      taxonomy: { taxonomyCategoryId: "gid://shopify/TaxonomyCategory/hg-1", reason: "Blanket", actionableMetafields: [] },
      searchIntentGroups: [{ intent: "product", imageIds: ["first"], reason: "Visible blanket", tags: ["floral blanket"] }],
      draft: {
        productTitle: "Floral Garden Blanket",
        intro: "Floral blanket intro.",
        bullets: [
          { label: "Motif", text: "Floral pattern." },
          { label: "Palette", text: "Balanced garden colors." },
        ],
        closing: "Cozy accent.",
        productSeoTitle: "Floral Garden Blanket",
        productSeoDescription: "Floral garden blanket description.",
        aeo_quick_summary: "Summary text.",
        aeo_faq: [
          { question: "Q1?", answer: "A1." },
          { question: "Q2?", answer: "A2." },
          { question: "Q3?", answer: "A3." },
        ],
      },
      alts: { first: "Floral blanket", second: "Floral detail" },
    } });
    assert.equal(result.isError, true);
    const response = JSON.stringify(result.content);
    assert.match(response, /rejectedKeywords.*floral blanket/);
    assert.doesNotMatch(response, /garden throw|Private product title|other-product/);
    assert.equal(didSave, false);
  } finally { await client.close(); await server.close(); }
});

test("SEO submission requires and checkpoints the customizer audit for versioned crawler jobs", async () => {
  const mainImageId = "image-a123abcd";
  const target = job(mainImageId);
  let combinedResearch: unknown;
  const lease = { jobId: target.id, runId: "run", sessionId: "session", leaseId: "lease",
    leaseVersion: 1, expiresAt: 10 };
  const repository = {
    metrics: { record: async () => undefined },
    checkpointReceipt: async () => null,
    readJob: async () => ({
      ...target,
      checkpoints: combinedResearch ? { ...target.checkpoints, research: combinedResearch } : target.checkpoints,
    }),
    resolveWorkToken: async () => ({
      lease,
      job: {
        ...target,
        checkpoints: combinedResearch ? { ...target.checkpoints, research: combinedResearch } : target.checkpoints,
      },
      repairCount: 0,
    }),
    viewedImageIds: async () => new Set([mainImageId, "second"]),
    saveCombinedCheckpoints: async (_token: string, _lease: unknown, input: { stages: { research?: unknown } }) => {
      if (input.stages.research) combinedResearch = input.stages.research;
      return { jobId: target.id, status: "IN_PROGRESS", repairCount: 0 };
    },
    saveCheckpoint: async () => ({ status: "VALIDATING" }),
  } as unknown as SeoWorkerRepository;
  const workflow = createWorkerWorkflow(repository, { checkSource: async () => undefined });
  const context = await workflow.context("token", lease);
  assert.ok(context.customizerAudit);
  const draft = { draft: { productTitle: "Floral blanket", intro: "A floral design.", closing: "Choose your name.",
    bullets: [{ label: "Motif", text: "Flowers" }, { label: "Detail", text: "Name panel" }],
    productSeoTitle: "Custom Floral Name Blanket", productSeoDescription: "A blanket with a floral name panel.",
    aeo_quick_summary: "A floral blanket.", aeo_faq: ["Design?", "Motif?", "Detail?"].map(question => ({ question, answer: "Floral." })) }, alts: {} };
  await assert.rejects(workflow.submit("token", lease, "missing", draft),
    (error: unknown) => error instanceof SeoWorkerError && error.code === "CUSTOMIZER_AUDIT_REQUIRED");

  const engine = createWorkerWorkflowEngine(repository, {
    checkSource: async () => undefined,
    research: async () => ({ "floral blanket": ["floral blanket amazon", "floral blanket near me", "floral blanket"] }),
    checkKeywords: async () => ({ revision: 1, previousKeywords: [], conflicts: [{ keyword: "floral blanket",
      matches: [{ url: "https://example.test/other-product", primaryKeyword: "floral blanket" }] }], semanticMode: "local_with_gpt_review" as const }),
    classificationCatalog: async () => ({ collections: [{ id: "gid://shopify/Collection/1", title: "Blankets", description: "" }], productTypes: ["Blanket"] }),
    taxonomyCategorySearch: async () => [{ id: "gid://shopify/TaxonomyCategory/hg-1", name: "Blankets", fullName: "Home & Garden > Blankets", isLeaf: true, isRoot: false, isArchived: false, level: 2 }],
    categoryMetafields: async (_storeId, categoryId) => ({
      version: 1 as const,
      storeId: "jeminise",
      categoryId,
      sourceHash: "a".repeat(64),
      fields: [],
    }),
  });
  const server = createWorkerMcpServer(repository, engine, "token");
  const client = new Client({ name: "customizer-audit-test", version: "2.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const tools = await client.listTools();
    assert.ok(tools.tools.some(tool => tool.name === "job_analyze_and_research"));
    const analyze = (mainId: string, omitAssessment = false) => client.callTool({
      name: "job_analyze_and_research",
      arguments: {
        workToken: "wk_lease_v1",
        analysis: {
          physicalProductIdentity: "Floral blanket",
          visualEntities: "floral motif and name panel",
          sceneContext: "studio backdrop",
          identityCandidates: ["floral blanket"],
          excludedSceneEntities: [],
          confidence: 0.95,
          reviewRequired: false,
          typography: { visibleTexts: [], customizationSampleTexts: ["Emma"], styleSummary: "script name panel" },
          shoppingContext: { targetAudience: ["families"], suitableOccasions: ["birthday"], useCases: ["home"], buyerIntentKeywords: ["floral blanket"] },
          evidence: [{ imageId: mainImageId, observation: "Floral blanket with script name slot" }, { imageId: "second", observation: "Detail shot" }],
        },
        keywordSeeds: ["floral blanket"],
        taxonomyQueries: ["blanket"],
        customizerAssessment: omitAssessment ? undefined : {
          mainImageId: mainId,
          hasVisibleCustomizationEvidence: true,
          imageObservation: "Visible name panel",
          confidence: 0.95,
          reason: "The current name control matches the editable design slot",
          sourceEvidence: ["current text input matches the design"],
          decision: { action: "keep_current" as const },
        },
      },
    });
    const missing = await analyze(mainImageId, true);
    assert.equal(missing.isError, true);
    assert.match(JSON.stringify(missing.content), /CUSTOMIZER_AUDIT_REQUIRED/);
    assert.equal(typeof combinedResearch, "undefined");
    for (const badId of ["", "second"]) {
      assert.equal((await analyze(badId)).isError, true);
      assert.equal(combinedResearch, undefined);
    }
    const response = await analyze(mainImageId);
    assert.notEqual(response.isError, true, JSON.stringify(response.content));
    const body = JSON.stringify(response.content);
    assert.match(body, /alreadyUsed/);
    assert.doesNotMatch(body, /floral blanket amazon|near me|other-product|non-conflicting/);
  } finally { await client.close(); await server.close(); }
  const compiledAudit = (combinedResearch as { engineMeta?: { customizerAudit?: { normalizedCustomization: unknown; auditStatus: unknown } } })?.engineMeta?.customizerAudit;
  assert.ok(compiledAudit);
  assert.deepEqual(compiledAudit.normalizedCustomization, current);
  assert.equal(compiledAudit.auditStatus, "verified_custom");
});

test("SEO submission rejects productSeoTitle identical to productTitle so Shopify does not clear seo.title", async () => {
  const mainImageId = "image-a123abcd";
  const target = job(mainImageId);
  const repository = {
    checkpointReceipt: async () => null,
    readJob: async () => target,
    saveCheckpoint: async () => ({ status: "VALIDATING" }),
  } as unknown as SeoWorkerRepository;
  const workflow = createWorkerWorkflow(repository, { checkSource: async () => undefined });
  const lease = { jobId: target.id, runId: "run", sessionId: "session", leaseId: "lease", leaseVersion: 1, expiresAt: 10 };
  const context = await workflow.context("token", lease);
  assert.ok(context.customizerAudit);
  const sameTitleSubmission = {
    draft: {
      productTitle: "Rose Cross and Butterfly Handbag",
      productSeoTitle: "  rose cross and butterfly handbag ",
      intro: "A floral cross design.",
      closing: "Explore this artwork.",
      bullets: [{ label: "Motif", text: "Roses and cross" }],
      productSeoDescription: "Discover a handbag with roses, cross and butterflies.",
      aeo_quick_summary: "A handbag featuring roses and cross.",
      aeo_faq: ["Design?", "Motif?", "Detail?"].map(question => ({ question, answer: "Roses and cross." })),
    },
    alts: {},
    customizerAudit: {
      version: 2 as const,
      sourceHash: context.customizerAudit.sourceHash,
      outcome: "valid" as const,
      action: "keep_current" as const,
      confidence: 0.95,
      hasVisibleCustomizationEvidence: true,
      reason: "Name field matches design",
      sourceEvidence: ["current text input matches the design"],
      imageEvidence: [{ imageId: mainImageId, observation: "Visible name panel" }],
    },
  };
  await assert.rejects(
    workflow.submit("token", lease, "same-seo-title", sameTitleSubmission),
    (error: unknown) => error instanceof SeoWorkerError && error.code === "SEO_TITLE_SAME_AS_PRODUCT_TITLE",
  );
});

test("Jeminise leaves sold format eligibility to the active catalog, including outdoor profiles", async () => {
  const mainImageId = "image-a123abcd";
  const target = job(mainImageId);
  const repository = {
    checkpointReceipt: async () => null,
    readJob: async () => target,
    saveCheckpoint: async () => ({ status: "VALIDATING" }),
  } as unknown as SeoWorkerRepository;
  const workflow = createWorkerWorkflow(repository, { checkSource: async () => undefined });
  const lease = { jobId: target.id, runId: "run", sessionId: "session", leaseId: "lease", leaseVersion: 1, expiresAt: 10 };

  const context = await workflow.context("token", lease);
  assert.doesNotMatch(context.input.storeProfile.contentRules.join(" "), /outdoor picnic blanket|three-style/i);

  const picnicAnalysis = {
    physicalProductIdentity: "Waterproof foldable camping picnic blanket with carry bag",
    visualEntities: "Family sitting on a green mat on grass with camper graphic and zippered carry bag",
    sceneContext: "Outdoor grassy lawn",
    identityCandidates: ["picnic blanket", "camping mat"],
    excludedSceneEntities: ["trees", "picnic basket"],
    confidence: 0.95,
    reviewRequired: false,
    evidence: [
      { imageId: mainImageId, observation: "Family seated on a waterproof camping mat on grass." },
      { imageId: "second", observation: "Waterproof 3-layer diagram and zippered carry bag." },
    ],
    typography: { visibleTexts: [], styleSummary: "bold print" },
    shoppingContext: { targetAudience: ["campers"], suitableOccasions: [], useCases: ["picnic"], buyerIntentKeywords: ["camping mat"] },
  };
  await assert.doesNotReject(workflow.analysis("token", lease, "picnic-analysis", picnicAnalysis));
  await assert.rejects(
    workflow.analysis("token", lease, "ambiguous-analysis", { ...picnicAnalysis, reviewRequired: true }),
    (error: unknown) => error instanceof SeoWorkerError && error.code === "PRODUCT_IDENTITY_AMBIGUOUS",
  );

  const outdoorDraft = checkExternalSeoDraft(
    target.input,
    {
      productTitle: "Couple Camping Teardrop Camper Mint Gingham Outdoor Throw Blanket",
      productSeoTitle: "Camping Teardrop Camper Mint Gingham Picnic Blanket",
    },
    undefined,
    false,
  );
  assert.equal(outdoorDraft.description.length, 0);

  const okIndoorDraft = checkExternalSeoDraft(
    target.input,
    {
      productTitle: "Couple Camping Teardrop Camper Mint Gingham Blanket",
      productSeoTitle: "Mint Gingham Camper Couple Throw Blanket",
    },
    undefined,
    false,
  );
  assert.equal(okIndoorDraft.description.length, 0);
});

test("a custom profile exposes priced designs to AI even when those are the only captured inputs", () => {
  const target = job();
  const raw = { pricingGroups: [{ id: "art", label: "Design", options: [{ id: "a", label: "Stars", cost: 2 }] }] };
  const saved = { ...target, execution: { ...target.execution, originalSnapshot: {
    crawlerCustomizerAuditVersion: 2, crawlerUseProductProfiles: true, customization: null, customizationAuditSource: raw,
  } } };
  assert.equal(buildCustomizerControlDigest(saved)?.sourceControls[0]?.id, "art");
  const checked = compileCustomizerGraph(saved, {
    decision: { action: "restore_source" }, confidence: 1, imageObservation: "Stars", reason: "Buyer chooses artwork",
    sourceEvidence: ["Design"], hasVisibleCustomizationEvidence: true,
  }, { profileKey: "new_type" });
  assert.equal(checked?.normalizedCustomization?.optionGroups?.[0]?.options[0].price?.amount, 0);
});

test("a missing assessment or option role can be corrected before the profile is blocked", () => {
  const target = job();
  const profile = { profileKey: "preaureum_notebook_set_v1" };
  const capture = (label: string, labels: string[]) => ({ ...target, execution: { ...target.execution, originalSnapshot: {
    crawlerCustomizerAuditVersion: 2, crawlerUseProductProfiles: true, customization: source,
    customizationAuditSource: { ...source, pricingGroups: [{ id: "offer", label,
      options: labels.map((value, index) => ({ id: String(index), label: value, cost: index })) }] },
  } } });
  const saved = capture("Notebook", ["Printed Spiral Notebook", "Leather Notebook", "Leather Full Gift Set"]);
  assert.equal(buildCustomizerControlDigest(saved)?.unresolvedOptions, undefined);
  const assessment = customizerAssessmentSchema.parse({ decision: "keep_current", confidence: 0.99,
    hasVisibleCustomizationEvidence: true, imageObservation: "Name", reason: "Editable name", sourceEvidence: ["Name"] });
  assert.equal(assessment.decision.action, "keep_current");
  assert.deepEqual(compileCustomizerGraph(saved, assessment, profile)?.normalizedCustomization?.textInputs, source.textInputs);
  const ambiguous = capture("Pick yours", ["A", "B"]);
  assert.throws(() => compileCustomizerGraph(ambiguous, undefined, profile), /CUSTOMIZER_AUDIT_REQUIRED/);
  assert.throws(() => compileCustomizerGraph(ambiguous, assessment, profile), /CUSTOMIZER_OPTION_ROLES_REQUIRED/);
  assert.throws(() => compileCustomizerGraph(ambiguous, { ...assessment, optionRoles: [] }, profile), /PROFILE_PERSONALIZATION_CONFLICT/);
  assert.ok(compileCustomizerGraph(ambiguous, { ...assessment, optionRoles: [{ id: "offer", role: "store_option" }] }, profile));
});

test("a saved profile restores priced design choices without overwriting a synthesized input", () => {
  const target = job();
  const raw = { ...source, fingerprint: "source-fingerprint", pricingGroups: [{ id: "art", label: "Choose yours", options: [
    { id: "a", label: "Botanical (+$5)", cost: 5 }, { id: "b", label: "Floral", cost: 1 }] }] };
  const saved = { ...target, execution: { ...target.execution, originalSnapshot: {
    crawlerCustomizerAuditVersion: 2, crawlerUseProductProfiles: true, customization: source, customizationAuditSource: raw,
  } } };
  const profile = { profileKey: "future_profile", optionOrder: ["Size"] };
  assert.equal(buildCustomizerControlDigest(saved)?.unresolvedOptions?.[0].id, "art");
  for (const decision of [{ action: "keep_current" }, { action: "restore_source" },
    { action: "compile_controls", baseFrom: "source", keepControlIds: ["name"],
      synthesizedTextInputs: [{ id: "initials", label: "Initials", required: false }] }] as const) {
    const assessment = { decision, confidence: 1, imageObservation: "Printed name", reason: "Name is editable",
      optionRoles: [{ id: "art", role: "personalization" as const }],
      sourceEvidence: ["Name field"], hasVisibleCustomizationEvidence: true };
    const checked = compileCustomizerGraph(saved, assessment, profile)?.normalizedCustomization;
    assert.deepEqual(checked?.optionGroups?.[0]?.options.map(o => o.label), ["Botanical", "Floral"]);
    if (decision.action === "compile_controls") assert.ok(checked?.textInputs?.some(t => t.id === "initials"));
    assert.throws(() => compileCustomizerGraph(saved, { ...assessment, confidence: 0.7 }, profile),
      /PROFILE_PERSONALIZATION_CONFLICT/);
  }
});

test("a cover retains name controls without restoring Shopify size or the paid strap", () => {
  const target = job();
  const raw = { ...source, optionGroups: [{ id: "size", label: "Size", options: [{ id: "M", label: "M" }] }],
    pricing: { paidOptionGroups: [{ id: "strap", label: "Add Leather Strap?" }] } };
  const cover = { ...target, execution: { ...target.execution, originalSnapshot: {
    crawlerCustomizerAuditVersion: 2, customization: current, customizationAuditSource: raw, coverCustomization: source,
  } } };
  for (const decision of [{ action: "restore_source" }, { action: "keep_current" },
    { action: "compile_controls", baseFrom: "source", keepControlIds: ["size", "name"] }] as const) {
    const audit = compileCustomizerGraph(cover, {
      decision, confidence: 1, imageObservation: "An editable name on the cover", reason: "Name input is visible",
      sourceEvidence: ["Name input"], hasVisibleCustomizationEvidence: true,
    }, true);
    assert.equal(audit?.normalizedCustomization?.textInputs?.[0]?.id, "name");
    assert.equal(audit?.normalizedCustomization?.optionGroups?.length ?? 0, 0);
    assert.equal(audit?.normalizedCustomization?.pricing?.paidOptionGroups?.length ?? 0, 0);
  }
});

test("retry restores a color omitted from a saved form even if AI only keeps the name", () => {
  const target = job();
  const color = { id: "shade", label: "Choose Cover Colour", required: true, defaultOptionId: "b",
    options: [{ id: "b", label: "Black", cost: 0.99 }, { id: "w", label: "White", price: { amount: 1 } }] };
  const form = { ...source, pricing: { paidOptionGroups: [color] }, controlOrder: [{ type: "text", id: "name" }],
    componentTypes: { shade: "OptionChooserComponent", name: "TextInputComponent" } };
  const retry = { ...target, execution: { ...target.execution, originalSnapshot: {
    crawlerCustomizerAuditVersion: 2, customization: source, customizationAuditSource: form,
  } } };
  for (const profile of ["notebook", false] as const) {
    for (const decision of [{ action: "restore_source" }, { action: "keep_current" },
      { action: "compile_controls", baseFrom: "current", keepControlIds: ["name"] }] as const) {
      const checked = compileCustomizerGraph(retry, {
        decision, confidence: 1, imageObservation: "Name", reason: "Editable name",
        sourceEvidence: ["Name"], hasVisibleCustomizationEvidence: true,
      }, profile)?.normalizedCustomization;
      assert.deepEqual(checked?.textInputs?.map(row => row.id), ["name"]);
      assert.deepEqual(checked?.optionGroups?.map(group => group.id), ["shade"]);
      assert.ok(checked?.optionGroups?.[0]?.options.every(o => !o.cost && o.price?.amount === 0));
      assert.equal(checked?.pricing?.paidOptionGroups?.length ?? 0, 0);
    }
  }
  assert.equal(color.options[0]?.cost, 0.99);
});

test("a true color chooser survives a static main image without restoring discarded text inputs", () => {
  const target = job();
  const color = { id: "cover", label: "Choose Color", required: true,
    options: [{ id: "red", label: "Red" }, { id: "blue", label: "Blue" }] };
  const strap = { id: "strap", label: "Strap Color", required: false, options: [{ id: "black", label: "Black" }] };
  const rule = { ownerComponentId: "panel", dependentId: "strap",
    matcher: { matcherType: "ChoiceMatcher", componentIdentifier: "cover", choiceIds: ["red"] } };
  const form = { ...source, optionGroups: [color, strap], conditionalRules: [rule],
    componentTypes: { panel: "ContainerComponent", cover: "OptionChooserComponent", strap: "OptionChooserComponent" },
    componentParent: { cover: "panel", strap: "panel" } };
  const audit = compileCustomizerGraph({ ...target, execution: { ...target.execution, originalSnapshot: {
    crawlerCustomizerAuditVersion: 2, customization: form, customizationAuditSource: form,
  } } }, {
    decision: { action: "remove_customizer" }, confidence: 1, imageObservation: "Artwork only",
    reason: "No editable name", sourceEvidence: ["Static artwork"], hasVisibleCustomizationEvidence: false,
  }, "notebook");
  assert.equal(audit?.auditStatus, "verified_custom");
  assert.deepEqual(audit?.normalizedCustomization?.optionGroups?.map(g => g.id), ["cover", "strap"]);
  assert.deepEqual(audit?.normalizedCustomization?.conditionalRules, [rule]);
  assert.deepEqual(audit?.normalizedCustomization?.componentParent, form.componentParent);
  assert.equal(audit?.normalizedCustomization?.textInputs?.length ?? 0, 0);
});

test("a compiled form preserves a color-controlled name field, including its original parent and optional default", () => {
  const target = job();
  const shade = { id: "shade", label: "Notebook Color", type: "OptionChooserComponent", required: false,
    defaultOptionId: "", options: [{ id: "b", label: "Black", price: { amount: 0 } }] };
  const rule = { dependentId: "name", ownerComponentId: "panel",
    matcher: { matcherType: "ChoiceMatcher", componentIdentifier: "shade", choiceIds: ["b"] } };
  const form = { ...source, optionGroups: [shade], conditionalRules: [rule],
    componentTypes: { panel: "ContainerComponent", shade: "OptionChooserComponent", name: "TextInputComponent" },
    componentParent: { shade: "panel", name: "panel" }, controlOrder: [{ type: "option", id: "shade" }, { type: "text", id: "name" }] };
  const saved = { ...target, execution: { ...target.execution, originalSnapshot: {
    crawlerCustomizerAuditVersion: 2, customization: form, customizationAuditSource: form,
  } } };
  for (const keepControlIds of [["name"], ["shade", "name"]]) {
    const checked = compileCustomizerGraph(saved, {
      decision: { action: "compile_controls", baseFrom: "current", keepControlIds }, confidence: 1,
      imageObservation: "Name", reason: "Editable name", sourceEvidence: ["Name"], hasVisibleCustomizationEvidence: true,
    })?.normalizedCustomization;
    assert.deepEqual(checked?.conditionalRules, [rule]);
    assert.deepEqual(checked?.componentParent, form.componentParent);
    assert.deepEqual(checked?.controlOrder, form.controlOrder);
    assert.equal(checked?.optionGroups?.[0]?.defaultOptionId, "");
  }
});

test("an engraved Bible retains the source personalization when the agent sees only the sample artwork", () => {
  const target = job();
  const form = { ...source, textInputs: [...source.textInputs, { id: "back", label: "Back message", required: true }],
    pricing: { paidOptionGroups: [{ id: "side", label: "Select Engraving Side",
      options: [{ id: "both", label: "Front & Back", cost: 20 }] }] } };
  const bible = { ...target, execution: { ...target.execution, originalSnapshot: {
    crawlerCustomizerAuditVersion: 2, customization: source, customizationAuditSource: form,
  } } };
  for (const action of ["keep_current", "restore_source", "remove_customizer"] as const) {
    const checked = compileCustomizerGraph(bible, { decision: { action }, confidence: 1,
      hasVisibleCustomizationEvidence: action !== "remove_customizer", imageObservation: "Finished artwork",
      reason: "Engraving on cover", sourceEvidence: ["Name"] }, "niv");
    assert.equal(checked?.auditStatus, "verified_custom");
    assert.deepEqual(checked?.normalizedCustomization?.textInputs?.map(input => input.id), ["name", "back"]);
    assert.equal(checked?.normalizedCustomization?.textInputs?.[1].required, false);
    assert.equal(checked?.normalizedCustomization?.pricing, undefined);
  }
});

test("notebook form preserves independent colors, names and rules while removing seller notes and storefront options", () => {
  const target = job();
  const groups = [
    { id: "journal", label: "Choose Journal Color", options: [{ id: "blue", label: "Haze Blue" }] },
    { id: "design", label: "Choose Design Color", options: [{ id: "white", label: "White" }] },
    { id: "side", label: "Select Print Side", options: [{ id: "one", label: "One-sided Print" }] },
  ];
  const validRule = { ownerComponentId: "journal", dependentId: "design", matcher: { choiceIds: ["blue"] } };
  const form = { ...source, optionGroups: groups, textInputs: [
    { id: "name", label: "Enter Name / Family Name / Text", required: true, maxLength: 50 },
    { id: "note", label: "Message to seller (optional)" }, { id: "gift", label: "Message to print" }],
    controlOrder: ["name", "note", "side", "design", "journal", "gift"].map(id => ({ id, type: "text" })),
    conditionalRules: [validRule, { dependentId: "note", matcher: { choiceIds: ["blue"] } }],
    componentParent: { note: "panel", name: "panel" }, componentTypes: { name: "TextInputComponent", note: "TextInputComponent" },
    pricing: { paidOptionGroups: [{ id: "set", label: "Select Book Set Option" }] },
  };
  const notebook = { ...target, execution: { ...target.execution, originalSnapshot: {
    crawlerCustomizerAuditVersion: 2, customization: form, customizationAuditSource: form,
  } } };
  for (const decision of [{ action: "restore_source" }, { action: "keep_current" },
    { action: "compile_controls", baseFrom: "source", keepControlIds: ["name", "note"] }] as const) {
    const checked = compileCustomizerGraph(notebook, {
      decision, confidence: 1, imageObservation: "Printed name", reason: "Name is editable",
      sourceEvidence: ["Name field"], hasVisibleCustomizationEvidence: true,
    }, "notebook")?.normalizedCustomization;
    assert.deepEqual(checked?.textInputs?.map(row => row.id), ["name", "gift"]);
    assert.deepEqual(checked?.optionGroups, groups.slice(0, 2));
    assert.deepEqual(checked?.conditionalRules, [validRule]);
    assert.deepEqual(checked?.componentParent, { name: "panel" });
    assert.doesNotMatch(JSON.stringify(checked), /"note"|Message to seller|Select Print Side|Select Book Set Option/);
    assert.equal(form.textInputs.length, 3);
  }
});

test("an assessed size branch restores hidden controls without seller extras or source prices", () => {
  const target = job();
  const profile = { profileKey: "chillgen_doormat_v1" };
  const size = { id: "size", label: "Choose Product Size", options: [
    { id: "xs", label: "XS", outOfStock: true }, { id: "s", label: "Small" }, { id: "l", label: "Large" },
  ] };
  const rule = (dependentId: string, choiceIds: string[]) => ({ dependentId,
    matcher: { matcherType: "ChoiceMatcher", componentIdentifier: "size", choiceIds } });
  const form = { pricingGroups: [size], optionGroups: [{ id: "initial", label: "Initial", required: true,
    options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }],
    textInputs: [{ id: "family", label: "Family Name", required: true, maxLength: 20, ancestors: ["panel"] },
      { id: "contact", label: "Contact us", required: false, ancestors: ["contact-panel"], placementId: "seller" }],
    placements: [{ id: "seller", surfaceId: "contact-panel" }], surfaces: [{ id: "contact-panel" }],
    fontGroups: [{ id: "seller-font", groupId: "contact-panel" }],
    conditionalRules: [rule("initial", ["s", "l"]), rule("panel", ["s", "l"])] };
  const saved = { ...target, execution: { ...target.execution, originalSnapshot: {
    crawlerCustomizerAuditVersion: 2, crawlerUseProductProfiles: true, customization: { textInputs: [] },
    customizationAuditSource: form,
  } } };
  const assessment = { decision: { action: "keep_current" as const }, confidence: 0.99,
    hasVisibleCustomizationEvidence: true, imageObservation: "Initial and family", reason: "Same fields for both sizes",
    sourceEvidence: ["family", "initial"] };
  assert.ok(buildCustomizerControlDigest(saved)?.sizeBranches?.length);
  const checked = compileCustomizerGraph(saved, assessment, profile)?.normalizedCustomization;
  assert.deepEqual(checked?.textInputs, [form.textInputs[0]]);
  assert.deepEqual(checked?.fontGroups, []);
  assert.deepEqual(checked?.placements, []);
  assert.deepEqual(checked?.surfaces, []);
  assert.deepEqual(checked?.optionGroups?.map(group => group.id), ["initial"]);
  assert.deepEqual(checked?.conditionalRules, []);
  assert.equal(checked?.pricingGroups, undefined);
  assert.throws(() => compileCustomizerGraph(saved, { ...assessment, confidence: 0.6 }, profile));
  form.conditionalRules[1] = rule("panel", ["l"]);
  assert.throws(() => compileCustomizerGraph(saved, assessment, profile), /PROFILE_PERSONALIZATION_CONFLICT/);
});

test("profile audit removes physical blanket options and only the optional reverse photo branch", () => {
  const target = job();
  const group = (id: string, label: string, choices: string[]) => ({ id, label, required: true,
    options: choices.map((value, index) => ({ id: id + index, label: value, cost: index * 5 })) });
  const back = { ...group("back", "Choose a Back Design", ["None", "Same as Front", "Your Photo"]), required: false };
  const upload = { id: "reverse", label: "Upload for back", required: true, ancestors: ["panel"], placementId: "panel" };
  const originalForm = {
    pricing: { paidOptionGroups: [group("dim", "Item Dimensions L x W", ["30 x 40 Inches", "50 x 60 Inches"]),
      group("weight", "Choose Your Blanket Thickness", ["230gsm", "350gsm"]), back] },
    textInputs: [{ id: "name", label: "Text", required: true, maxLength: 30 }],
    optionGroups: [group("bg", "Choose a Background Color", ["Blue", "Red"])],
    imageInputs: [upload, { id: "front", label: "Front photo", required: true }],
    placements: [{ id: "panel" }], controlOrder: [{ id: "reverse" }, { id: "name" }],
    componentParent: { reverse: "panel" },
    conditionalRules: [{ dependentId: "panel", matcher: {
      componentIdentifier: "back", matcherType: "ChoiceMatcher", choiceIds: ["back2"] } }],
  };
  const saved = { ...target, execution: { ...target.execution, originalSnapshot: {
    crawlerCustomizerAuditVersion: 2, crawlerUseProductProfiles: true, customizationAuditSource: originalForm,
    customization: { ...originalForm, pricing: undefined, conditionalRules: [] },
  } } };
  const decision = { decision: { action: "keep_current" as const }, confidence: 0.98, sourceEvidence: ["Text and color"],
    reason: "Editable front", imageObservation: "Name", hasVisibleCustomizationEvidence: true,
    optionRoles: [{ id: "dim", role: "store_option" as const }] };
  const profile = { profileKey: "throw-blanket", optionOrder: ["Material", "Size"] };
  const branch = buildCustomizerControlDigest(saved)?.optionBranches?.find(b => b.selectorId === "back");
  assert.deepEqual(branch?.choices, ["Your Photo"]);
  assert.equal(branch?.controls[0].id, "reverse");
  const checked = compileCustomizerGraph(saved, decision, profile)?.normalizedCustomization;
  assert.deepEqual(checked?.textInputs, originalForm.textInputs);
  assert.deepEqual(checked?.optionGroups?.map(g => g.id), ["bg"]);
  assert.deepEqual(checked?.imageInputs, [originalForm.imageInputs[1]]);
  assert.deepEqual(checked?.placements, []);
  assert.deepEqual(checked?.conditionalRules, []);
  assert.deepEqual(checked?.controlOrder, [{ id: "name" }]);
  assert.equal(checked?.pricing, undefined);
  originalForm.conditionalRules[0].matcher.choiceIds.push("back0");
  assert.throws(() => compileCustomizerGraph(saved, decision, profile), /PROFILE_PERSONALIZATION_CONFLICT/);
});

test("a partial AI response requests missing roles including unfamiliar free choices on the same lease", () => {
  const target = job();
  const unknown = (id: string) => ({ id, label: "Choose " + id, options: [{ id: id + "1", label: "Alpha" }] });
  const form = { ...source, pricingGroups: [unknown("finish")], optionGroups: [unknown("handling")] };
  const saved = { ...target, execution: { ...target.execution, originalSnapshot: {
    crawlerCustomizerAuditVersion: 2, crawlerUseProductProfiles: true, customizationAuditSource: form, customization: form,
  } } };
  const assessment = { decision: { action: "keep_current" as const }, confidence: 1, sourceEvidence: ["Name"],
    reason: "Editable", imageObservation: "Name", hasVisibleCustomizationEvidence: true,
    optionRoles: [{ id: "finish", role: "store_option" as const }] };
  const profile = { profileKey: "future" };
  assert.deepEqual(buildCustomizerControlDigest(saved)?.unresolvedOptions?.map(o => o.id), ["finish", "handling"]);
  assert.throws(() => compileCustomizerGraph(saved, assessment, profile), /CUSTOMIZER_OPTION_ROLES_REQUIRED/);
  const checked = compileCustomizerGraph(saved, { ...assessment,
    optionRoles: [...assessment.optionRoles, { id: "handling", role: "service" }] }, profile);
  assert.deepEqual(checked?.normalizedCustomization?.optionGroups, []);
});

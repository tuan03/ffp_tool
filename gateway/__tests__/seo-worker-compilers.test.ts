import assert from "node:assert/strict";
import test from "node:test";

import type { GptSeoJob } from "../../src/modules/custom-gpt-seo";
import { resolveStoreProfile } from "../../src/modules/seo-content";
import { autoSeoTagReviewSchema } from "../../src/shared/product-search-tags";
import { shopifyCategoryReviewSchema } from "../../src/shared/shopify-category-review";
import { normalizeSeoEnqueue } from "../custom-gpt-seo/input-contract";
import { autoSeoTagContextHash, expandSearchIntentGroups, validateAutoSeoTags } from "../seo-worker/auto-seo-tags";
import { categoryMetafieldContextHash, mergePreResolvedCategoryMetafields, preResolveCategoryMetafields, validateCategoryMetafieldProposal } from "../seo-worker/category-metafields";
import type { CategoryMetafieldContext } from "../seo-worker/category-metafields";
import { applyCustomizerAudit, buildCustomizerControlDigest, compileCustomizerGraph } from "../seo-worker/customizer-audit";
import { filterEligibleCollections } from "../seo-worker/product-classification";
import type { ClassificationCatalog } from "../seo-worker/product-classification";
import { compileBootstrapPrompt, compileStageInstructions } from "../seo-worker/prompt-compiler";
import { SeoWorkerError } from "../seo-worker/protocol";
import { applySizeOptionNormalization, normalizeSizeOptionsDeterministically } from "../seo-worker/size-option-normalization";

function createCrawlerJob(originalOverrides: Record<string, unknown> = {}): GptSeoJob {
  const profile = resolveStoreProfile({ storeId: "jeminise", siteDomain: "jeminise.com" });
  assert.ok(profile);
  const original = {
    id: "prod-1",
    sourceKey: "amazon:B001",
    asin: "B001",
    crawlerCustomizerAuditVersion: 2,
    crawlerSizeOptionsVersion: 1,
    crawlerProfileSlug: "default",
    crawlerClassificationMode: "automatic",
    variants: [
      { options: { "Size (Recommended)": "Medium: 4x6ft (Popular) - Fits 7x10ft room" } },
      { options: { "Size (Recommended)": "Large: 5x8ft (1-2 kids)" } },
      { options: { "Size (Recommended)": "XL (120 × 180 cm)" } },
    ],
    ...originalOverrides,
  };
  const normalized = normalizeSeoEnqueue({
    input: {
      images: [
        { id: "img-main", url: "https://cdn.shopify.com/main.jpg" },
        { id: "img-detail", url: "https://cdn.shopify.com/detail.jpg" },
      ],
      niche: "Blanket",
      storeProfile: profile,
    },
    execution: {
      storeId: "jeminise",
      source: "amazon",
      sourceIdentity: "amazon:B001",
      providerId: "codex_mcp",
      pipelineVersion: "seo-worker-v2",
      originalSnapshot: original,
    },
  });
  return {
    ...normalized,
    id: "job-compiler-1",
    storeId: "jeminise",
    source: "amazon",
    sourceIdentity: "amazon:B001",
    original,
    inputHash: "hash",
    settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "en-US", instructions: "" },
    status: "IN_PROGRESS",
    checkpoints: {},
    createdAt: 1,
    updatedAt: 1,
  };
}

test("DeterministicSizeOptionNormalizer cleans marketing and room-fit notes while preserving size facts and collision safety", () => {
  const job = createCrawlerJob();
  const normalized = normalizeSizeOptionsDeterministically(job);
  assert.ok(normalized);
  assert.equal(normalized.groups.length, 1);
  assert.equal(normalized.groups[0]?.label, "Size");
  assert.deepEqual(
    normalized.groups[0]?.choices.map(choice => ({ original: choice.originalLabel, cleaned: choice.label })),
    [
      { original: "Medium: 4x6ft (Popular) - Fits 7x10ft room", cleaned: "Medium: 4x6ft" },
      { original: "Large: 5x8ft (1-2 kids)", cleaned: "Large: 5x8ft" },
      { original: "XL (120 × 180 cm)", cleaned: "XL (120 × 180 cm)" },
    ],
  );
  assert.deepEqual(normalized.warnings, []);

  const applied = applySizeOptionNormalization(job.execution.originalSnapshot as Record<string, unknown>, normalized);
  assert.deepEqual(
    (applied.variants as readonly { options: Record<string, string> }[]).map(variant => variant.options),
    [
      { Size: "Medium: 4x6ft" },
      { Size: "Large: 5x8ft" },
      { Size: "XL (120 × 180 cm)" },
    ],
  );

  const collisionJob = createCrawlerJob({
    variants: [
      { options: { Size: "4x6ft (Popular)" } },
      { options: { Size: "4x6ft (Best Seller)" } },
    ],
  });
  const collisionNormalized = normalizeSizeOptionsDeterministically(collisionJob);
  assert.ok(collisionNormalized);
  assert.deepEqual(
    collisionNormalized.groups[0]?.choices.map(choice => choice.label),
    ["4x6ft (Popular)", "4x6ft (Best Seller)"],
  );
  assert.ok(collisionNormalized.warnings.some(warning => warning.startsWith("SIZE_OPTIONS_COLLISION:")));
});

test("CustomizerGraphCompiler requires AI visual verdict on firstImageId and compiles valid schemaVersion 1 graphs without raw JSON authoring", () => {
  const current = {
    schemaVersion: 1,
    hasCustomization: true,
    product: { productImageUrl: "https://cdn.shopify.com/main.jpg", previewSize: 400 },
    source: { marketplaceId: "ATVPDKIKX0DER", asin: "B001" },
    surfaces: [{ id: "surf-1", label: "Front" }],
    placements: [{ id: "place-1", surfaceId: "surf-1" }],
    optionGroups: [
      {
        id: "opt-theme",
        type: "OptionChooserComponent",
        label: "Accent",
        required: true,
        defaultOptionId: "opt-gold",
        options: [
          { id: "opt-gold", label: "Gold" },
          { id: "opt-silver", label: "Silver" },
        ],
      },
    ],
    textInputs: [{ id: "generic-note", type: "TextInputComponent", label: "Customize Your Item", required: false }],
    imageInputs: [],
    fontGroups: [],
    colorGroups: [],
    conditionalRules: [],
    regexChoices: {},
    controlOrder: [
      { type: "option", id: "opt-theme" },
      { type: "text", id: "generic-note" },
    ],
    componentParent: { "opt-theme": "root", "generic-note": "root" },
    componentTypes: {
      root: "PageContainerComponent",
      "opt-theme": "OptionChooserComponent",
      "generic-note": "TextInputComponent",
    },
    assets: [{ id: "asset-1", url: "https://cdn.shopify.com/main.jpg" }],
  };
  const source = {
    ...current,
    textInputs: [{ id: "source-name", type: "TextInputComponent", label: "Custom Name", required: true }],
    controlOrder: [
      { type: "option", id: "opt-theme" },
      { type: "text", id: "source-name" },
    ],
    componentParent: { "opt-theme": "root", "source-name": "root" },
    componentTypes: {
      root: "PageContainerComponent",
      "opt-theme": "OptionChooserComponent",
      "source-name": "TextInputComponent",
    },
  };
  const job = createCrawlerJob({ customization: current, customizationAuditSource: source });
  const digest = buildCustomizerControlDigest(job);
  assert.ok(digest);
  assert.equal(digest.firstImageId, "img-main");
  assert.equal(digest.currentControls.length, 2);
  assert.equal(JSON.stringify(digest).includes("PageContainerComponent"), false);

  const compiled = compileCustomizerGraph(job, {
    hasVisibleCustomizationEvidence: true,
    imageObservation: "Jersey mockup displays both a custom player name and jersey number on the back.",
    reason: "Two distinct variable slots (name and player number) are visible alongside the accent choice.",
    confidence: 0.96,
    sourceEvidence: ["current generic-note does not separate player number", "opt-theme accent matches"],
    decision: {
      action: "compile_controls",
      baseFrom: "current",
      keepControlIds: ["opt-theme"],
      synthesizedTextInputs: [
        { id: "player-name", label: "Player Name", required: true, maxLength: 24, inputMode: "text" },
        { id: "player-number", label: "Player Number", required: true, maxLength: 3, inputMode: "numeric" },
      ],
    },
  });
  assert.ok(compiled);
  assert.equal(compiled.auditStatus, "verified_custom");
  assert.equal(compiled.action, "rebuild_customizer");
  assert.deepEqual(compiled.imageEvidence, [
    { imageId: "img-main", observation: "Jersey mockup displays both a custom player name and jersey number on the back." },
  ]);
  assert.deepEqual(compiled.normalizedCustomization?.controlOrder, [
    { type: "option", id: "opt-theme" },
    { type: "text", id: "player-name" },
    { type: "text", id: "player-number" },
  ]);
  assert.deepEqual(compiled.normalizedCustomization?.product, current.product);
  assert.equal(applyCustomizerAudit({ customization: current }, compiled).customizerAuditStatus, "verified_custom");

  // Even when hasPurchasedDesignForm is true, AI visual inspection is still executed and recorded, and mark_error is honored.
  const purchasedForm = {
    ...source,
    pricing: {
      designSelection: {
        version: 1,
        fixedChoices: [{ componentId: "opt-theme", optionId: "opt-gold", amount: 15 }],
        choiceGroupIds: [],
      },
    },
  };
  const purchasedJob = createCrawlerJob({ customization: purchasedForm, customizationAuditSource: purchasedForm });
  const purchasedDigest = buildCustomizerControlDigest(purchasedJob);
  assert.equal(purchasedDigest?.hasPurchasedDesignForm, true);
  const erroredPurchased = compileCustomizerGraph(purchasedJob, {
    hasVisibleCustomizationEvidence: true,
    imageObservation: "Main image shows a 6-pet breed chooser not present in the form.",
    reason: "Required breed illustration selector is missing from both snapshots.",
    confidence: 0.95,
    sourceEvidence: ["No breed option group in current or source"],
    decision: { action: "mark_error" },
  });
  assert.equal(erroredPurchased?.auditStatus, "error");
  assert.equal(erroredPurchased?.normalizedCustomization, null);
});

test("SearchIntentGroupExpander preserves 100% per-tag reason and imageIds for AutoSeoTagsReview UI", () => {
  const baseContext = {
    version: 1 as const,
    storeId: "jeminise",
    productId: "123",
    originalTags: ["collection:cats", "seo:theme:old"],
    protectedTags: ["collection:cats"],
    variantOptions: [{ name: "Format", values: ["Quilt", "Comforter", "Duvet Cover"] }],
    collectionRules: [{ id: "gid://shopify/Collection/1", conditions: ["collection:cats"] }],
  };
  const context = { ...baseContext, sourceHash: autoSeoTagContextHash(baseContext) };
  const expanded = expandSearchIntentGroups([
    {
      intent: "product",
      imageIds: ["img-main"],
      reason: "Patchwork tabby cat motif printed on offered bedding formats",
      tags: ["cat quilt", "tabby cat comforter", "cat duvet cover"],
    },
    {
      intent: "theme",
      imageIds: ["img-main", "img-detail"],
      reason: "Folk floral patchwork blocks framing the cat illustrations",
      tags: ["cat patchwork bedding", "floral cat bedding"],
    },
    {
      intent: "style",
      imageIds: ["img-detail"],
      reason: "Cottagecore quilt-block layout and warm earthy palette",
      tags: ["cottagecore cat quilt", "folk art cat bedding"],
    },
    {
      intent: "use",
      imageIds: ["img-main"],
      reason: "Full bed spread presentation suitable for bedroom decor",
      tags: ["cat bedroom bedding"],
    },
    {
      intent: "recipient",
      imageIds: ["img-main"],
      reason: "Prominent domestic cat portrait artwork appealing to cat lovers",
      tags: ["cat lover bedding"],
    },
  ]);

  assert.equal(expanded.length, 9);
  assert.ok(expanded.every(entry => entry.reason.length > 10 && entry.imageIds.length >= 1));

  const validated = validateAutoSeoTags(
    {
      version: 1,
      sourceHash: context.sourceHash,
      personalization: {
        hasVisibleCustomizationEvidence: false,
        imageIds: ["img-main"],
        reason: "Artwork contains no variable name, date or number placeholder.",
      },
      searchIntents: expanded,
    },
    context,
    ["img-main", "img-detail"],
  );
  const parsedForReviewUi = autoSeoTagReviewSchema.parse(validated);
  assert.equal(parsedForReviewUi.searchIntents.length, 9);
  assert.ok(parsedForReviewUi.tags.includes("collection:cats"));
  assert.ok(parsedForReviewUi.tags.includes("cat quilt"));
});

test("CategoryAndCollectionPreFilter pre-resolves non-actionable metafields and filters conflicting collections", () => {
  const rawFields: CategoryMetafieldContext["fields"] = [
    {
      id: "shopify.color-pattern",
      name: "Color",
      namespace: "shopify",
      key: "color-pattern",
      type: "list.metaobject_reference",
      active: true,
      currentValue: null,
      choices: [{ value: "gid://shopify/Metaobject/1", label: "Blue" }],
      validations: [{ name: "metaobject_definition_id", value: "gid://shopify/MetaobjectDefinition/1" }],
    },
    {
      id: "shopify.fabric",
      name: "Fabric",
      namespace: "shopify",
      key: "fabric",
      type: "list.metaobject_reference",
      active: false,
      currentValue: null,
      choices: [],
      validations: [],
    },
    {
      id: "shopify.bedding-size",
      name: "Bedding size",
      namespace: "shopify",
      key: "bedding-size",
      type: "list.metaobject_reference",
      active: true,
      currentValue: '["gid://shopify/Metaobject/9"]',
      choices: [],
      validations: [{ name: "metaobject_definition_id", value: "gid://shopify/MetaobjectDefinition/2" }],
    },
    {
      id: "shopify.rich-spec",
      name: "Rich spec",
      namespace: "shopify",
      key: "rich-spec",
      type: "rich_text_field",
      active: true,
      currentValue: null,
      choices: [],
      validations: [],
    },
  ];
  const baseCtx = {
    version: 1 as const,
    storeId: "jeminise",
    categoryId: "gid://shopify/TaxonomyCategory/hg-1",
    fields: rawFields,
  };
  const fullContext: CategoryMetafieldContext = { ...baseCtx, sourceHash: categoryMetafieldContextHash(baseCtx) };

  const pre = preResolveCategoryMetafields(fullContext);
  assert.deepEqual(pre.actionableFields.map(field => field.id), ["shopify.color-pattern"]);
  assert.equal(pre.preResolvedFields.length, 3);
  assert.equal(pre.preResolvedFields.find(field => field.id === "shopify.fabric")?.decision, "missing");
  assert.equal(pre.preResolvedFields.find(field => field.id === "shopify.bedding-size")?.decision, "keep");
  assert.equal(pre.preResolvedFields.find(field => field.id === "shopify.rich-spec")?.decision, "missing");

  const mergedProposal = mergePreResolvedCategoryMetafields(fullContext, pre.preResolvedFields, [
    {
      id: "shopify.color-pattern",
      decision: "set",
      values: ["gid://shopify/Metaobject/1"],
      imageIds: ["img-main"],
      variantIds: [],
      reason: "Dominant blue background visible in main product photo.",
    },
  ]);
  const validated = validateCategoryMetafieldProposal(mergedProposal, fullContext, {
    imageIds: ["img-main", "img-detail"],
    variantIds: [],
  });
  const parsedCategoryReview = shopifyCategoryReviewSchema.parse({
    taxonomyCategoryId: fullContext.categoryId,
    categoryName: "Bedding Sets",
    reason: "Quilted bedding set",
    categoryMetafields: validated,
  });
  assert.equal(parsedCategoryReview.categoryMetafields.fields.length, 4);

  const catalog: ClassificationCatalog = {
    productTypes: ["Leather Handbag", "Area Rug"],
    collections: [
      {
        id: "gid://shopify/Collection/1",
        title: "Floral Handbags",
        description: "A".repeat(600),
        assignment: { mode: "conditions", match: "all", productTypes: ["Leather Handbag"], tags: [], hasOtherConditions: false },
      },
      {
        id: "gid://shopify/Collection/2",
        title: "Area Rugs Only",
        description: "Rugs",
        assignment: { mode: "conditions", match: "all", productTypes: ["Area Rug"], tags: [], hasOtherConditions: false },
      },
      {
        id: "gid://shopify/Collection/3",
        title: "Broken Vendor Rule",
        description: "Unsupported",
        assignment: { mode: "unsupported", reason: "Unsupported rule" },
      },
    ],
  };
  const filtered = filterEligibleCollections(catalog, "Leather Handbag");
  assert.deepEqual(filtered.eligibleCollections.map(collection => collection.id), ["gid://shopify/Collection/1"]);
  assert.ok((filtered.eligibleCollections[0]?.description.length ?? 0) <= 240);
  assert.equal(filtered.excludedSummary.typeMismatchCount, 1);
  assert.equal(filtered.excludedSummary.unsupportedRuleCount, 1);
});

test("PromptCompiler emits stage-scoped instructions without cross-stage bloat", () => {
  const bootstrap = compileBootstrapPrompt("seo_cli");
  assert.match(bootstrap, /job_begin/);
  assert.doesNotMatch(bootstrap, /worker_register/);

  const stage1 = compileStageInstructions({
    stage: "OBSERVE_AND_ANALYZE",
    source: "auto_seo",
    hasCustomizerAudit: false,
    hasWalletPolicy: false,
    remainingImagesCount: 0,
  });
  assert.match(stage1, /job_analyze_and_research/);
  assert.match(stage1, /sceneContext/);
  assert.match(stage1, /excludedSceneEntities/);
  assert.doesNotMatch(stage1, /aeo_quick_summary/);

  const stage2 = compileStageInstructions({
    stage: "AUTHOR_AND_SUBMIT",
    source: "amazon",
    hasCustomizerAudit: true,
    hasWalletPolicy: true,
    personalizationVerdict: "verified_custom",
    fixedProductType: "Leather Handbag",
  });
  assert.match(stage2, /job_submit_draft/);
  assert.match(stage2, /walletPolicy/);
  assert.match(stage2, /Leather Handbag/);
  assert.match(stage2, /distinct from productTitle/);
  for (const field of ["shopify.color-pattern", "shopify.age-group", "shopify.target-gender"]) {
    assert.ok(stage2.includes(field));
  }
});

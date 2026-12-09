import assert from "node:assert/strict";
import test from "node:test";

import { HeuristicContentGenerator } from "../internal/content-generation/heuristic-content-generator";
import { createInitialContext, evolveContext } from "../internal/pipeline-context";
import { executeB5ContentGeneration } from "../internal/stages/b5-content-generation";
import { PREAUREUM_HANDBAG_PROFILE } from "../internal/store-profiles";
import type { ConflictResult, ProductUnderstanding, ShoppingContext } from "../internal/domain-types";
import type { SeoContentInput } from "../types";
import { TEST_STORE_PROFILE } from "./test-profile";

test("B5 fits both retail titles from a queued handbag draft and uses the final product name in JSON-LD", async () => {
  const storeProfile = { ...PREAUREUM_HANDBAG_PROFILE, profileVersion: "2.4.0" };
  const context = evolveContext(createInitialContext({ niche: storeProfile.niche, images: [], storeProfile }), {
    productUnderstanding: { physicalProductIdentity: "structured top-handle handbag with a meadow illustration",
      visualEntities: "Two hares sit in a meadow of red poppies.", typography: { visibleTexts: [], styleSummary: "" },
      sceneContext: "", confidence: 0.95 },
    conflictResult: { approvedKeywords: ["poppy handbag"], discardedKeywords: [], conflictReasons: {} },
  });
  const { contentResult } = await executeB5ContentGeneration(context, { generator: { generate: async () => ({
    productTitle: "Meadow Hares Handbag", productSeoTitle: "Meadow Hares Handbag | Poppy Handbag",
    intro: "Hares sit among red poppies.", closing: "Explore the meadow design.",
    bullets: [], guidance: [], productSeoDescription: "Discover a meadow of bright red poppies.",
  }) } });
  assert.equal(contentResult?.productTitle, "Meadow Hares Handbag");
  assert.equal(contentResult.productSeoTitle, "Poppy Handbag – Meadow Hares");
  assert.match(contentResult.aeo_json_ld ?? "", /"name": "Meadow Hares Handbag"/);
});

test("B5 preserves the evidenced season, motif and product type in both final titles", async () => {
  const initial = createInitialContext({ niche: "Handbag", images: [], storeProfile: TEST_STORE_PROFILE });
  for (const motif of ["Santa Claus", "Snowman"]) {
    const context = evolveContext(initial, {
      productUnderstanding: {
        physicalProductIdentity: "crossbody bag", visualEntities: `${motif} with red Christmas ornaments`,
        typography: { visibleTexts: [], styleSummary: "" }, sceneContext: "", confidence: 0.99,
      },
      shoppingContext: { targetAudience: [], suitableOccasions: ["Christmas"], useCases: [], buyerIntentKeywords: [] },
      conflictResult: { approvedKeywords: ["crossbody bag"], discardedKeywords: [], conflictReasons: {} },
    });
    const longTitle = `Crossbody Bag for Women with a Colorful Festive Design for Everyday Outfits and Parties - ${motif} Christmas`;
    for (const title of [longTitle, "Crossbody Bag", "Christmas Crossbody Bag", "Floral Christmas Crossbody Bag"]) {
      const { contentResult } = await executeB5ContentGeneration(context, {
        generator: { generate: async () => ({
          productTitle: title, productSeoTitle: title, intro: "Seasonal artwork.", closing: "Explore the design.",
          guidance: [], bullets: [], productSeoDescription: "Discover the design details.",
        }) },
      });
      assert.ok(contentResult);
      for (const fitted of [contentResult.productTitle, contentResult.productSeoTitle]) {
        assert.match(fitted, new RegExp(motif, "i"));
        assert.match(fitted, /Christmas/i);
        assert.match(fitted, /crossbody bag/i);
      }
      assert.ok(contentResult.productTitle.length <= 80);
      assert.ok(contentResult.productSeoTitle.length <= 70);
    }
  }
});

test("B5 integration produces bounded, formatted content without generating a writable handle", async () => {
  const source: SeoContentInput = { niche: "Apparel", images: [{ id: "hero", url: "https://cdn.example.test/hero.webp" }], storeProfile: TEST_STORE_PROFILE };
  const productUnderstanding: ProductUnderstanding = { typography: { visibleTexts: ["WILLIAM 64"], styleSummary: "vintage gothic lettering" }, visualEntities: "black cat and moon illustration", sceneContext: "unknown", physicalProductIdentity: "t-shirt", identityCandidates: ["t-shirt"], excludedSceneEntities: [], confidence: 0.98, reviewRequired: false };
  const shoppingContext: ShoppingContext = { targetAudience: ["cat owners", "gothic fashion fans"], suitableOccasions: ["halloween party"], useCases: ["casual street wear"], buyerIntentKeywords: ["halloween cat shirt", "spooky cat tee"] };
  const conflictResult: ConflictResult = { approvedKeywords: ["vintage black cat halloween t-shirt", "retro spooky cat shirt", "gothic halloween apparel"], discardedKeywords: ["cheap cat shirts", "amazon halloween tee"], conflictReasons: { "cheap cat shirts": "surface_unsafe", "amazon halloween tee": "surface_unsafe" }, relevanceScores: { "vintage black cat halloween t-shirt": 0.98, "retro spooky cat shirt": 0.91, "gothic halloween apparel": 0.86 }, corpusRevision: 42 };
  const initialContext = createInitialContext(source);
  const contextAfterB5 = await executeB5ContentGeneration(evolveContext(initialContext, { productUnderstanding, shoppingContext, conflictResult }), { generator: new HeuristicContentGenerator() });
  const content = contextAfterB5.contentResult;
  assert.ok(content);
  assert.ok(content.productSeoTitle.length <= 70);
  assert.ok(content.productSeoDescription.length <= 160);
  assert.ok(content.productDescription.includes("<ul>"));
  assert.doesNotMatch(`${content.productTitle} ${content.productDescription}`, /WILLIAM 64/i);
  assert.equal(content.productHandle, undefined);
  assert.equal(contextAfterB5.contentGenerationMetadata?.corpusRevision, 42);
  assert.ok(!contextAfterB5.contentGenerationMetadata?.targetedKeywords.includes("cheap cat shirts"));
});

test("B5 uses confirmed collection occasions and rejects Christmas inferred only from shopping context", async () => {
  const initial = createInitialContext({ niche: "Handbag", images: [], storeProfile: TEST_STORE_PROFILE });
  for (const verified of [true, false]) {
    const motif = verified ? "Snowman" : "Black";
    const context = evolveContext(initial, {
      productUnderstanding: {
        physicalProductIdentity: "crossbody bag", visualEntities: motif,
        typography: { visibleTexts: [], styleSummary: "" }, sceneContext: "Christmas tree", confidence: 0.99,
      },
      shoppingContext: { targetAudience: [], suitableOccasions: ["Christmas"], useCases: [], buyerIntentKeywords: [] },
      conflictResult: {
        approvedKeywords: ["crossbody bag"], discardedKeywords: [], conflictReasons: {},
        supportedOccasions: verified ? ["Christmas"] : [],
      },
    });
    const draftTitle = verified ? "Snowman Crossbody Bag" : "Christmas Crossbody Bag";
    const { contentResult } = await executeB5ContentGeneration(context, {
      generator: { generate: async () => ({
        productTitle: draftTitle, productSeoTitle: draftTitle, intro: "Design details.", closing: "Explore the design.",
        guidance: [], bullets: [], productSeoDescription: "Discover the artwork.",
      }) },
    });
    assert.ok(contentResult);
    for (const title of [contentResult.productTitle, contentResult.productSeoTitle]) {
      assert.match(title, new RegExp(motif, "i"));
      assert.match(title, /crossbody bag/i);
      assert.equal(/Christmas/i.test(title), verified);
    }
    if (!verified) {
      await assert.rejects(executeB5ContentGeneration(context, {
        generator: { generate: async () => ({
          productTitle: "Black Crossbody Bag", productSeoTitle: "Black Crossbody Bag",
          intro: "A Christmas motif for the holidays.", closing: "Discover this design.", guidance: [], bullets: [],
          productSeoDescription: "Discover this Christmas design.",
        }) },
      }), /unsupported occasion/i);
    }
  }
});

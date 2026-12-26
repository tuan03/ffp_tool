import assert from "node:assert/strict";
import test from "node:test";

import { checkClaimGrounding } from "../internal/content-generation/claim-guard";
import type { ContentFactSheet } from "../internal/content-generation/content-generation-types";
import { GeminiSeoContentGenerator } from "../internal/content-generation/gemini-content-generator";
import { HeuristicContentGenerator } from "../internal/content-generation/heuristic-content-generator";
import { formatProductDescriptionHtml } from "../internal/content-generation/html-description-formatter";
import { createInitialContext, evolveContext } from "../internal/pipeline-context";
import { executeB5ContentGeneration } from "../internal/stages/b5-content-generation";
import { JEMINISE_BEDDING_PROFILE } from "../internal/store-profiles";
import { projectStoreContentProfile } from "../internal/store-profiles/types";

const KEYWORDS = {
  primary: "Viking Bedding",
  secondary: ["Norse Bedding"],
  supportingKeywords: [],
  framingConcepts: [],
  targetedKeywords: [],
} as const;

const CONSTRAINTS = {
  maxSeoTitleLength: 70,
  maxSeoDescriptionLength: 160,
  maxHandleLength: 80,
  maxBullets: 5,
  preserveExistingHandle: false,
} as const;

function createFacts(confidence: number, productType = "Bedding"): ContentFactSheet {
  return {
    originalTitle: "bedding set - Viking warrior with raven shield",
    originalDescription: "Viking warrior with raven shield. Bold runic lettering. VALHALLA",
    niche: productType,
    physicalProductIdentity: "bedding set",
    typographyVisibleTexts: ["VALHALLA"],
    typographyStyleSummary: "bold runic lettering",
    visualEntities: "Viking warrior with raven shield",
    targetAudience: ["Viking history enthusiasts"],
    occasions: ["housewarming"],
    useCases: ["bedroom decor"],
    personalizationSupported: false,
    storeProfile: projectStoreContentProfile(
      JEMINISE_BEDDING_PROFILE,
      "bedding set",
      productType,
      confidence,
    ),
  };
}

test("a saved Jeminise catalog policy cannot authorize other formats or materials", () => {
  const stale = {
    ...JEMINISE_BEDDING_PROFILE,
    profileVersion: "2.2.0",
    catalogPolicies: [{
      policyId: "jeminise-three-bedding-offerings-v2",
      applicableNiches: ["bedding"],
      productIdentityTerms: ["bedding"],
      minimumIdentityConfidence: 0.8,
      offerings: [{ name: "Quilt", shortDescription: "plush", detailedFeatures: "woven" }],
      allowedClaims: ["material:microfiber", "print:dye-sublimation", "care:machine wash"],
      requiredContentRules: ["Sell all three styles"],
    }],
  };
  const projected = projectStoreContentProfile(stale, "bedding set", "Bedding", 0.98);
  assert.equal("bedding" in projected, false);
  assert.equal("seoDescriptionGuidelines" in projected, false);
});

test("Jeminise heuristic description stays focused on visible design", async () => {
  const generator = new HeuristicContentGenerator();
  const draft = await generator.generate({ facts: createFacts(0.92), keywords: KEYWORDS, constraints: CONSTRAINTS });

  assert.equal(draft.productTitle.includes("Comforter, Quilt, Duvet Cover"), false);
  assert.equal(draft.styleOptions, undefined);
  assert.doesNotMatch(JSON.stringify([draft.productSeoDescription, draft.aeo_quick_summary, draft.aeo_faq]),
    /Comforter|Duvet Cover|microfiber|zippered|sublimation/i);

  const html = formatProductDescriptionHtml(draft, {
    includeStyleOptions: false,
    includeGuidance: false,
  });
  assert.doesNotMatch(html, /Comforter|Quilt|Duvet Cover|Blanket/i);
  assert.doesNotMatch(html, /microfiber|machine wash|size|dimension/i);
  assert.match(html, /Design/i);
  assert.match(html, /raven shield/i);
});

test("finalizing Duvet Cover preserves its own description and metadata without other formats", async () => {
  const context = evolveContext(createInitialContext({
    niche: "Bedding",
    storeProfile: JEMINISE_BEDDING_PROFILE,
    images: [{ id: "front", url: "https://example.com/bedding.jpg" }],
  }), {
    productUnderstanding: {
      physicalProductIdentity: "duvet cover set",
      visualEntities: "Viking warrior and raven artwork",
      sceneContext: "bedroom mockup",
      confidence: 0.95,
      reviewRequired: false,
      identityCandidates: ["duvet cover set"],
      excludedSceneEntities: ["bed frame"],
      typography: { visibleTexts: [], styleSummary: "No visible text" },
    },
    shoppingContext: {
      targetAudience: ["Viking art enthusiasts"],
      suitableOccasions: [],
      useCases: ["bedroom decor"],
      buyerIntentKeywords: ["Viking duvet cover"],
    },
    conflictResult: {
      approvedKeywords: ["Viking duvet cover"],
      discardedKeywords: [],
      conflictReasons: {},
      corpusRevision: 1,
    },
  });
  const generated = await executeB5ContentGeneration(context, {
    generator: {
      async generate() {
        return {
          productTitle: "Viking Warrior Duvet Cover Set",
          intro: "A Viking warrior and raven composition creates a dramatic visual focal point.",
          bullets: [
            { label: "Design", text: "A central warrior figure is framed by raven imagery." },
            { label: "Visual Appeal", text: "Dark tones emphasize the detailed composition." },
          ],
          guidance: [],
          closing: "A distinctive design for Viking-art enthusiasts.",
          productSeoTitle: "Viking Warrior Duvet Cover Set",
          productSeoDescription: "Viking warrior duvet cover with dramatic raven artwork for a distinctive bedroom focal point.",
        };
      },
    },
  });

  assert.match(generated.contentResult?.productDescription ?? "", /^<p>A Viking warrior/);
  assert.equal(generated.contentResult?.productSeoDescription,
    "Viking warrior duvet cover with dramatic raven artwork for a distinctive bedroom focal point.");
  assert.doesNotMatch(JSON.stringify(generated.contentResult), /3 Bedding Styles|Comforter|Quilt/i);
});

test("Gemini never receives or generates the retired catalog offering", async () => {
  let capturedPrompt = "";
  const generator = new GeminiSeoContentGenerator({
    async generateStructuredText(options) {
      capturedPrompt = options.prompt;
      return {
        rawText: JSON.stringify({
          productTitle: "Viking Warrior Raven Artwork",
          intro: "A grounded Viking warrior bedding design.",
          bullets: [
            { label: "Design", text: "Viking warrior and raven artwork." },
            { label: "Detail", text: "Runes frame the central figure." },
          ],
          guidance: [],
          closing: "A design-led bedroom centerpiece.",
          productSeoTitle: "Viking Warrior Raven Artwork",
          productSeoDescription: "Viking warrior artwork with a raven shield and bold runic lettering.",
          aeo_quick_summary: "Viking warrior artwork with a raven shield.",
          aeo_faq: [
            { question: "What is the theme?", answer: "Norse mythology." },
            { question: "What bird is shown?", answer: "A raven." },
            { question: "What does it say?", answer: "Valhalla." },
            { question: "What is shown?", answer: "Visible Viking warrior and raven artwork." },
          ],
        }),
      };
    },
    async generateProductImageAnalysis() {
      throw new Error("Not used by content generation test");
    },
  });

  const draft = await generator.generate({ facts: createFacts(0.92), keywords: KEYWORDS, constraints: CONSTRAINTS });
  assert.doesNotMatch(capturedPrompt, /STORE_PRODUCT_OFFERING|plush all-season warmth|three-style/i);
  assert.doesNotMatch(JSON.stringify(draft), /Comforter|Duvet Cover|microfiber|zippered/i);
  assert.doesNotMatch(capturedPrompt, /variantLabel|variantSummary|Variant \/ Style/);
  assert.equal(draft.styleOptions, undefined);
});

test("Jeminise store identity alone cannot support a machine washable claim", () => {
  const violations = checkClaimGrounding({
    productTitle: "Viking Bedding Set",
    intro: "A machine washable bedding set.",
    bullets: [{ label: "Fabric", text: "Ultra-soft brushed microfiber." }],
    guidance: ["Machine wash cold on gentle cycle."],
    closing: "A grounded bedding design.",
    productSeoTitle: "Viking Bedding Set",
    productSeoDescription: "Viking bedding in Comforter, Quilt, or Duvet Cover offerings.",
  }, createFacts(0.92));
  assert.ok(violations.length > 0);
});

test("only the selected profile can ground a technical claim, even when an image mentions it", () => {
  const facts = { ...createFacts(0.96), visualEntities: "Label reading machine washable" };
  const draft = {
    productTitle: "Raven Duvet Cover Set", productSeoTitle: "Viking Raven Duvet Cover Set",
    intro: "This set is machine washable.", productSeoDescription: "A raven motif.",
    bullets: [], closing: "Browse this design.", guidance: [],
  };
  assert.ok(checkClaimGrounding(draft, { ...facts, profileSpecifications: "" }).length);
  assert.deepEqual(checkClaimGrounding(draft, { ...facts, profileSpecifications: "Care: machine washable" }), []);
});

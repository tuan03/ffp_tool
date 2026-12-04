import assert from "node:assert/strict";
import { test } from "node:test";
import { validateExternalSeoAnalysis, finalizeExternalSeo, bindExternalSeoProduct } from "../external-seo";
import { FileSeoConflictCorpus } from "../internal/conflict-control/file-seo-conflict-corpus";
import { PREAUREUM_HANDBAG_PROFILE } from "../internal/store-profiles";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { TEST_STORE_PROFILE } from "./test-profile";

const input = { niche: "rugs", storeProfile: TEST_STORE_PROFILE, images: [{ id: "front", url: "https://example.com/front.jpg" }] };
const execution = { storeId: "test", productId: "1", source: "auto_seo" as const, sourceIdentity: "product-1", providerId: "codex_mcp", pipelineVersion: "seo-b1-b6-v2", originalSnapshot: {} };

test("external analysis requires evidence for every supplied image", () => {
  assert.throws(() => validateExternalSeoAnalysis(input, { physicalProductIdentity: "rug", evidence: [] }), /image|evidence/i);
});

test("external analysis excludes every literal artwork text from SEO facts", () => {
  const analysis = validateExternalSeoAnalysis(input, {
    physicalProductIdentity: "bedding",
    visualEntities: "dark baseball batter artwork",
    sceneContext: "bedroom mockup",
    identityCandidates: ["bedding", "blanket"],
    excludedSceneEntities: ["bed frame"],
    confidence: 0.92,
    reviewRequired: false,
    typography: {
      visibleTexts: ["WILLIAM", "33", "BASEBALL"],
      customizationSampleTexts: ["WILLIAM", "33"],
      styleSummary: "outlined varsity lettering",
    },
    shoppingContext: { targetAudience: ["baseball fans"], suitableOccasions: [], useCases: ["bedroom decor"], buyerIntentKeywords: [] },
    evidence: [{ imageId: "front", observation: "The mockup shows WILLIAM and 33 as editable name and player-number examples." }],
  });

  assert.deepEqual(analysis.understanding.typography.visibleTexts, []);
  assert.deepEqual(analysis.understanding.typography.excludedLiteralTexts, ["WILLIAM", "33", "BASEBALL"]);
  assert.deepEqual(analysis.understanding.typography.customizationSampleTexts, ["WILLIAM", "33"]);
  assert.deepEqual(analysis.understanding.identityCandidates, ["bedding", "blanket"]);
  assert.deepEqual(analysis.understanding.excludedSceneEntities, ["bed frame"]);
  assert.equal(analysis.understanding.confidence, 0.92);
  assert.equal(analysis.understanding.reviewRequired, false);
});

test("external analysis combines vertical single-letter OCR into one excluded name", () => {
  const analysis = validateExternalSeoAnalysis(input, {
    physicalProductIdentity: "structured handbag",
    visualEntities: "gold floral portrait artwork",
    sceneContext: "product mockup",
    typography: {
      visibleTexts: ["GOD", "A", "M", "E", "L", "I", "A", "PA"],
      customizationSampleTexts: ["Amelia"],
      styleSummary: "vertical serif name lettering",
    },
    shoppingContext: {
      targetAudience: ["artwork gift shoppers"],
      suitableOccasions: ["birthday"],
      useCases: ["personalized gift"],
      buyerIntentKeywords: ["portrait artwork gift"],
    },
    evidence: [{ imageId: "front", observation: "The artwork shows a vertical AMELIA name." }],
  });

  assert.deepEqual(
    analysis.understanding.typography.excludedLiteralTexts,
    ["GOD", "AMELIA", "PA"],
  );
});

test("external SEO keeps a visual occasion while excluding names and literal slogans", () => {
  const payload = {
    physicalProductIdentity: "handbag",
    visualEntities: "Santa beside a decorated evergreen on the handbag",
    sceneContext: "studio",
    typography: {
      visibleTexts: ["CHRISTMAS", "Merry Christmas to All"],
      customizationSampleTexts: ["AMELIA"],
      styleSummary: "gold serif",
    },
    shoppingContext: { targetAudience: [], suitableOccasions: ["Christmas"], useCases: [], buyerIntentKeywords: [] },
    evidence: [{ imageId: "front", observation: "Santa and an evergreen are printed on the bag." }],
  };
  const excluded = (analysis: typeof payload) =>
    validateExternalSeoAnalysis(input, analysis).understanding.typography.excludedLiteralTexts;
  assert.deepEqual(excluded(payload), ["Merry Christmas to All", "AMELIA"]);
  assert.deepEqual(excluded({ ...payload, visualEntities: "CHRISTMAS lettering", sceneContext: "Santa prop" }),
    ["CHRISTMAS", "Merry Christmas to All", "AMELIA"]);
  assert.ok(excluded({
    ...payload, typography: { ...payload.typography, customizationSampleTexts: ["Christmas"] },
  })?.includes("CHRISTMAS"));
});

test("external SEO finalizes without any network and preserves old product keywords", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "external-seo-"));
  const corpus = new FileSeoConflictCorpus({ filePath: path.join(directory, "corpus.json"), maxRegisteredKeywordsPerProduct: 1024 });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected paid or network provider call"); });
  try {
    await corpus.upsertProduct({ identity: { storeId: "test", productId: "1", handle: "cotton-rug" }, approvedKeywords: ["cotton floor rug"] });
    const analysis = { physicalProductIdentity: "rug", visualEntities: "geometric pattern", sceneContext: "Product on a plain background", typography: { visibleTexts: [], styleSummary: "No visible text" }, shoppingContext: { targetAudience: ["homeowners"], suitableOccasions: [], useCases: ["floor decor"], buyerIntentKeywords: ["geometric rug"] }, evidence: [{ imageId: "front", observation: "Geometric pattern on the rug" }] };
    const submission = { draft: { productTitle: "Geometric cotton rug", intro: "A cotton rug with a geometric design.", bullets: [{ label: "Material", text: "Cotton" }, { label: "Design", text: "Geometric pattern" }], closing: "Explore this geometric rug for your home.", productSeoTitle: "Geometric cotton rug", productSeoDescription: "Discover a cotton rug with a geometric pattern for your home.", aeo_quick_summary: "This cotton rug features a visible geometric pattern designed for floor decor in the home. Its grounded design details make it suitable for homeowners seeking a straightforward geometric accent without unsupported material, performance, care, or durability claims. The cotton material and visible pattern are the only verified product characteristics included.", aeo_faq: [{ question: "What is this product?", answer: "It is a cotton rug with a geometric design." }, { question: "Where can this rug be used?", answer: "The supplied product information presents it as floor decor for the home." }, { question: "What design is visible?", answer: "The product image shows a geometric pattern on the rug." }] }, alts: { front: "Cotton rug with a geometric pattern" } };
    const result = await finalizeExternalSeo(input, analysis, { keywords: ["geometric cotton rug"], reason: "Matches the source material and visible pattern." }, submission, { execution, corpus });
    assert.equal(result.metadata.engine, "custom_gpt");
    assert.equal(result.output.images[0]?.alt, submission.alts.front);
    assert.equal(result.output.aeo_faq?.length, 3);
    assert.match(result.output.aeo_json_ld ?? "", /FAQPage/);
    assert.ok((await corpus.getSnapshot()).products[0]?.keywords.some(keyword => keyword.keyword === "cotton floor rug"));
    const shared = await finalizeExternalSeo(input, analysis, { keywords: ["geometric cotton rug"], reason: "same" }, submission, {
      execution: { ...execution, productId: "2", sourceIdentity: "product-2" }, corpus,
    });
    assert.ok(shared.output.keywordDecisions?.some(decision => decision.keyword === "geometric cotton rug"
      && decision.current === "keep" && decision.conflictingProductKey));
    await assert.rejects(finalizeExternalSeo(input, analysis, { keywords: ["Christmas geometric rug"], reason: "Unsupported occasion" }, submission, {
      execution: { ...execution, productId: "3", sourceIdentity: "product-3" }, corpus,
    }), /conflict|unsupported/i);
    const seasonal = {
      ...analysis,
      visualEntities: "The rug artwork depicts Santa by a decorated evergreen.",
      typography: { visibleTexts: ["CHRISTMAS", "Merry Christmas to All"], customizationSampleTexts: ["AMELIA"], styleSummary: "gold serif" },
    };
    const seasonalSubmission = { ...submission, draft: {
      ...submission.draft,
      productTitle: "Christmas geometric rug",
      aeo_faq: [{ question: "What is the theme?", answer: "It depicts Santa in a Christmas scene." },
        ...submission.draft.aeo_faq.slice(1)],
    } };
    const seasonalResult = await finalizeExternalSeo(input, seasonal, {
      keywords: ["Christmas geometric rug"], reason: "Santa is depicted on the product artwork.",
    }, seasonalSubmission, { execution: { ...execution, productId: "9", sourceIdentity: "product-9" }, corpus });
    assert.match(seasonalResult.output.productTitle, /Christmas/);
    assert.match(seasonalResult.output.aeo_json_ld ?? "", /Christmas scene/);
    await assert.rejects(finalizeExternalSeo(input, analysis, { keywords: ["geometric cotton rug"], reason: "same" }, submission, {
      execution: { ...execution, source: "amazon", productId: "4", sourceIdentity: "product-4" }, corpus,
    }), /conflict/i);
    await assert.rejects(finalizeExternalSeo(input, analysis, { keywords: ["geometric cotton rug"], reason: "same" }, { ...submission, draft: { ...submission.draft, intro: "Guaranteed waterproof rug" } }, { execution, corpus }), /grounding|claim/i);
    const personalizationAnalysis = {
      ...analysis,
      typography: { visibleTexts: ["WILLIAM", "33", "BASEBALL"], customizationSampleTexts: ["WILLIAM", "33"], styleSummary: "outlined varsity lettering" },
    };
    await assert.rejects(
      finalizeExternalSeo(input, personalizationAnalysis, { keywords: ["geometric cotton rug"], reason: "same" }, {
        ...submission,
        draft: {
          ...submission.draft,
          productTitle: "Baseball geometric rug",
          intro: "A William-inspired baseball design.",
        },
      }, { execution, corpus }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /content\.draft\.productTitle contains "BASEBALL"/);
        assert.match(error.message, /content\.draft\.intro contains "WILLIAM"/);
        assert.match(error.message, /content\.draft\.intro contains "BASEBALL"/);
        return true;
      },
    );
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("external SEO rejects drafts without the complete AEO contract", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "external-seo-aeo-"));
  const corpus = new FileSeoConflictCorpus({ filePath: path.join(directory, "corpus.json") });
  try {
    const analysis = { physicalProductIdentity: "rug", visualEntities: "geometric pattern", sceneContext: "Product on a plain background", typography: { visibleTexts: [], styleSummary: "No visible text" }, shoppingContext: { targetAudience: ["homeowners"], suitableOccasions: [], useCases: ["floor decor"], buyerIntentKeywords: ["geometric rug"] }, evidence: [{ imageId: "front", observation: "Geometric pattern on the rug" }] };
    const submission = { draft: { productTitle: "Geometric cotton rug", intro: "A cotton rug with a geometric design.", bullets: [{ label: "Material", text: "Cotton" }, { label: "Design", text: "Geometric pattern" }], closing: "Explore this geometric rug for your home.", productSeoTitle: "Geometric cotton rug", productSeoDescription: "Discover a cotton rug with a geometric pattern for your home." }, alts: { front: "Cotton rug with a geometric pattern" } };

    await assert.rejects(
      finalizeExternalSeo(input, analysis, { keywords: ["geometric cotton rug"], reason: "Grounded target." }, submission, { execution: { ...execution, productId: "aeo-1" }, corpus }),
      /aeo_quick_summary/i,
    );
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Preaureum SEO reserves an optional wallet for a verified FAQ and visual alt text", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "preaureum-wallet-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const corpus = new FileSeoConflictCorpus({ filePath: path.join(directory, "corpus.json") });
  const handbag = { ...input, niche: PREAUREUM_HANDBAG_PROFILE.niche, storeProfile: PREAUREUM_HANDBAG_PROFILE };
  const source = {
    ...execution, storeId: "preaureum", source: "amazon" as const, sourceIdentity: "floral-bag",
    originalSnapshot: {
      customization: { pricing: { paidOptionGroups: [{ label: "Add a matching wallet?",
        options: [{ label: "No", isAvailable: true }, { label: "Yes", isAvailable: true }],
      }] } },
    },
  };
  const analysis = {
    physicalProductIdentity: "Structured top-handle handbag with optional matching zip-around wallet",
    visualEntities: "Pink butterflies on a dark floral background. A wallet repeats the artwork.",
    sceneContext: "The handbag and wallet are shown together.",
    typography: { visibleTexts: [], styleSummary: "no text" },
    shoppingContext: { targetAudience: [], suitableOccasions: [], useCases: [], buyerIntentKeywords: [] },
    evidence: [{ imageId: "front", observation: "A patterned handbag is shown beside a matching wallet." }],
    confidence: 0.95, reviewRequired: false,
  };
  const selection = { keywords: ["butterfly handbag"], reason: "The handbag is the main product." };
  const draft = {
    productTitle: "Pink Butterfly Top-Handle Handbag",
    intro: "Pink butterflies stand out against a dark floral background.",
    bullets: [{ label: "Color", text: "Bright pink details contrast with the dark ground." },
      { label: "Design", text: "Flowers frame the butterfly motif." }],
    closing: "A vivid composition with a floral frame.",
    productSeoTitle: "Pink Butterfly Handbag",
    productSeoDescription: "Discover a handbag featuring pink butterflies framed by colorful flowers and a dark contrasting background.",
    aeo_quick_summary: "This handbag features pink butterflies on a dark background, framed by colorful flowers. The pink details create contrast and draw attention toward the wings, while the flowers fill out the edges. The artwork combines a vivid central motif with a darker ground.",
    aeo_faq: [
      { question: "What design is shown?", answer: "Pink butterflies are framed by flowers." },
      { question: "What colors stand out?", answer: "Pink and other bright details contrast with the dark background." },
      { question: "Is the matching wallet included?", answer: "The base price covers the handbag. The matching wallet is available as an optional add-on." },
    ],
  };
  const alts = { front: "Pink butterfly handbag shown beside a matching wallet" };
  assert.equal(validateExternalSeoAnalysis(handbag, analysis).understanding.physicalProductIdentity,
    "Structured top-handle handbag");
  const finalize = (nextDraft: typeof draft = draft, nextAlts = alts, originalSnapshot: unknown = source.originalSnapshot) =>
    finalizeExternalSeo(handbag, analysis, selection, { draft: nextDraft, alts: nextAlts },
      { execution: { ...source, originalSnapshot }, corpus });

  for (const [field, value] of [
    ["productTitle", "Pink Butterfly Handbag and Wallet Set"],
    ["productSeoTitle", "Pink Butterfly Handbag with Optional Wallet"],
    ["productSeoDescription", "The handbag includes a matching zip wallet."],
    ["intro", "A handbag and matching wallet show the same pink artwork."],
    ["aeo_quick_summary", draft.aeo_quick_summary + " A wallet is included."],
  ] as const) {
    await assert.rejects(finalize({ ...draft, [field]: value }), new RegExp(`draft\\.${field}`));
  }
  await assert.rejects(finalize(draft, { front: "Handbag includes a matching wallet" }), /alts\.front/);
  await assert.rejects(finalize({
    ...draft, aeo_faq: [...draft.aeo_faq.slice(0, 2),
      { question: "What do I receive?", answer: "The handbag comes with a matching wallet." }],
  }), /draft\.aeo_faq/);
  await assert.rejects(finalize(draft, alts, {}), /draft\.aeo_faq/);
  await assert.rejects(finalizeExternalSeo(handbag, analysis, { ...selection, keywords: ["butterfly wallet"] },
    { draft, alts }, { execution: source, corpus }), /keywords/);

  const { output } = await finalize();
  for (const value of [output.productTitle, output.productSeoTitle, output.productSeoDescription,
    output.productDescription, output.aeo_quick_summary]) {
    assert.doesNotMatch(value ?? "", /wallet/i);
  }
  assert.equal(output.images[0]?.alt, alts.front);
  assert.equal(output.aeo_faq?.[2]?.answer, draft.aeo_faq[2]?.answer);
  const schema = JSON.parse(output.aeo_json_ld ?? "");
  assert.doesNotMatch(JSON.stringify(schema["@graph"][0]), /wallet/i);
  assert.match(JSON.stringify(schema["@graph"][1]), /available as an optional add-on/i);

  assert.equal(validateExternalSeoAnalysis(input, {
    ...analysis, physicalProductIdentity: "Floral zip-around wallet",
  }).understanding.physicalProductIdentity, "Floral zip-around wallet");
});
test("external analysis rejects evidence for another product image", () => {
  assert.throws(() => validateExternalSeoAnalysis(input, { physicalProductIdentity: "rug", evidence: [{ imageId: "wrong", observation: "red" }] }), /image|evidence/i);
});

test("Amazon keyword ownership follows the Shopify identity without losing existing targets", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "external-seo-binding-"));
  const corpus = new FileSeoConflictCorpus({ filePath: path.join(directory, "corpus.json") });
  try {
    await corpus.upsertProduct({ identity: { storeId: "test", productId: "amazon:source-1" }, approvedKeywords: ["cotton rug"] });
    await corpus.upsertProduct({ identity: { storeId: "test", productId: "42" }, approvedKeywords: ["woven rug"] });
    await bindExternalSeoProduct({ storeId: "test", sourceIdentity: "source-1", productId: "gid://shopify/Product/42" }, corpus);
    await bindExternalSeoProduct({ storeId: "test", sourceIdentity: "source-1", productId: "42" }, corpus);
    const snapshot = await corpus.getSnapshot();
    assert.equal(snapshot.products.length, 1);
    assert.equal(snapshot.products[0]?.productId, "42");
    assert.deepEqual(snapshot.products[0]?.keywords.map(keyword => keyword.keyword).sort(), ["cotton rug", "woven rug"]);
    assert.equal((await corpus.findConflicts({ keyword: "cotton rug", owner: { storeId: "test", productId: "42" } })).length, 0);
    assert.equal((await corpus.findConflicts({ keyword: "cotton rug", owner: { storeId: "test", productId: "99" } })).length, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

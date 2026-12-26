import assert from "node:assert/strict";
import test from "node:test";

import { validateFinalContent } from "../internal/content-generation/content-result-validator";
import { fitGroundedProductTitle } from "../internal/content-generation/heuristic-title-builder";
import type {
  ContentConstraints,
  ContentFactSheet,
  GeneratedContentDraft,
  KeywordAllocation,
} from "../internal/content-generation/content-generation-types";
import {
  CAPOZEN_RUG_PROFILE,
  ensureProductIdentityInTitle,
  hasProductIdentityInTitle,
  JEMINISE_BEDDING_PROFILE,
  PREAUREUM_HANDBAG_PROFILE,
  projectStoreContentProfile,
} from "../internal/store-profiles";

const CONSTRAINTS: ContentConstraints = {
  maxSeoTitleLength: 70,
  maxSeoDescriptionLength: 160,
  maxHandleLength: 80,
  maxBullets: 5,
  preserveExistingHandle: false,
};

const KEYWORDS: KeywordAllocation = {
  secondary: [],
  supportingKeywords: [],
  framingConcepts: [],
  targetedKeywords: [],
};

function createDraft(productTitle: string, productSeoTitle = productTitle): GeneratedContentDraft {
  return {
    productTitle,
    intro: "A visible wolf composition in contrasting colors.",
    bullets: [
      { label: "Design", text: "Two wolves form the central composition." },
      { label: "Color", text: "Red and blue tones create contrast." },
    ],
    guidance: [],
    closing: "A distinctive animal-inspired composition.",
    productSeoTitle,
    productSeoDescription: "Explore a red and blue wolf composition created as a distinctive visual focal point.",
  };
}

function createFacts(
  profile: NonNullable<ContentFactSheet["storeProfile"]>,
  identity: string,
): ContentFactSheet {
  return {
    originalTitle: `${identity} - red and blue wolves`,
    originalDescription: "Red and blue wolves face each other.",
    niche: identity,
    physicalProductIdentity: identity,
    typographyVisibleTexts: [],
    visualEntities: "red and blue wolves",
    targetAudience: [],
    occasions: [],
    useCases: [],
    personalizationSupported: false,
    storeProfile: profile,
  };
}

test("title identity policies cover the known Bedding, Blanket, Rug, and Handbag catalogs", () => {
  const cases = [
    [JEMINISE_BEDDING_PROFILE, "duvet cover set", "Duvet Cover Set", "Duvet Cover Set"],
    [JEMINISE_BEDDING_PROFILE, "fleece blanket", "Blanket", "Fleece Blanket"],
    [CAPOZEN_RUG_PROFILE, "area rug", "Rug", "Area Rug"],
    [PREAUREUM_HANDBAG_PROFILE, "structured handbag", "Leather Handbag", "Handbag"],
    [PREAUREUM_HANDBAG_PROFILE, "structured handbag", "Handbag", "Handbag"],
  ] as const;

  for (const [storeProfile, identity, productType, expectedTerm] of cases) {
    const projected = projectStoreContentProfile(storeProfile, identity, productType, 0.95);
    assert.equal(projected.titleIdentity?.preferredTerm, expectedTerm);
  }
});

test("generic title identity fallback supports a confident future product type", () => {
  const projected = projectStoreContentProfile(
    CAPOZEN_RUG_PROFILE,
    "ceramic coffee mug",
    "Mug",
    0.96,
  );

  assert.equal(projected.titleIdentity?.preferredTerm, "Ceramic Coffee Mug");
  assert.deepEqual(projected.titleIdentity?.acceptedTerms, ["Ceramic Coffee Mug"]);
});

test("the store niche resolves the handbag policy even when the image identity includes an artwork caption", () => {
  const profile = projectStoreContentProfile(PREAUREUM_HANDBAG_PROFILE,
    "structured top-handle handbag with an alpine illustration", "Personalized Handbags", 0.95);
  assert.equal(profile.titleIdentity?.preferredTerm, "Handbag");
  assert.deepEqual(profile.titleIdentity?.acceptedTerms, ["Handbag"]);
  assert.ok(projectStoreContentProfile(PREAUREUM_HANDBAG_PROFILE, "wall print", "Personalized Handbags", 0.95).titleIdentityConflict);
  assert.equal(projectStoreContentProfile(PREAUREUM_HANDBAG_PROFILE, "handbag", "Personalized Handbags", 0.6).titleIdentity, undefined);
});

test("final handbag titles retain a grounded retail draft and normalize toward Handbag", () => {
  const identity = "structured top-handle handbag with an alpine illustration";
  const profile = projectStoreContentProfile(PREAUREUM_HANDBAG_PROFILE, identity, "Personalized Handbags", 0.95);
  const facts = { ...createFacts(profile, identity), supportedOccasions: ["Christmas"],
    visualEntities: "Two spotted foxes stand among alpine pines. Snow covers the Christmas village." };
  for (const limit of [70, 80]) {
    assert.equal(fitGroundedProductTitle("Alpine Fox Handbag", facts, limit, "leather handbag"), "Alpine Fox Handbag");
    assert.equal(fitGroundedProductTitle("Alpine Fox Handbag Structured Top-handle Handbag", facts, limit), "Alpine Fox Handbag");
    assert.equal(fitGroundedProductTitle("Alpine Fox Handbag | Waterproof Purse", facts, limit, "waterproof purse"), "Alpine Fox Handbag");
    assert.equal(fitGroundedProductTitle("Alpine Fox Handbag | Waterproof Fox Purse", facts, limit, "waterproof fox purse"), "Alpine Fox Handbag");
    assert.equal(fitGroundedProductTitle("Snowy Alpine Village Handbag | Fox Handbag", facts, limit, "fox handbag"),
      "Fox Handbag – Snowy Alpine Village");
    assert.equal(fitGroundedProductTitle("Fox Handbag – Alpine Village", facts, limit, "fox handbag"), "Fox Handbag – Alpine Village");
    assert.doesNotMatch(fitGroundedProductTitle("Halloween Handbag", facts, limit, "fox handbag"), /Halloween|stand among/i);
  }
});

test("Preaureum validation rejects Purse, Satchel, Tote Bag, generic Handbag titles, and empty SEO metadata", () => {
  const storeProfile = projectStoreContentProfile(
    PREAUREUM_HANDBAG_PROFILE,
    "structured handbag",
    "Leather Handbag",
    0.95,
  );
  const facts = createFacts(storeProfile, "structured handbag");
  for (const badTitle of ["Alpine Fox Purse", "Alpine Fox Satchel", "Alpine Fox Tote Bag", "Handbag", "Leather Handbag", "Custom Leather Handbag"]) {
    const draft = createDraft(badTitle);
    assert.throws(
      () => validateFinalContent({
        productTitle: draft.productTitle,
        productDescription: "<p>Red and blue wolves face each other.</p>",
        productSeoTitle: draft.productSeoTitle,
        productSeoDescription: draft.productSeoDescription,
      }, draft, facts, KEYWORDS, CONSTRAINTS),
      /identity policy violated/i,
    );
  }
  const emptySeoTitle = createDraft("Wolf Design Handbag", "   ");
  assert.throws(
    () => validateFinalContent({
      productTitle: emptySeoTitle.productTitle,
      productDescription: "<p>Red and blue wolves face each other.</p>",
      productSeoTitle: emptySeoTitle.productSeoTitle,
      productSeoDescription: emptySeoTitle.productSeoDescription,
    }, emptySeoTitle, facts, KEYWORDS, CONSTRAINTS),
    /SEO Title must not be empty/i,
  );
  const emptySeoDescription = { ...createDraft("Wolf Design Handbag"), productSeoDescription: "  " };
  assert.throws(
    () => validateFinalContent({
      productTitle: emptySeoDescription.productTitle,
      productDescription: "<p>Red and blue wolves face each other.</p>",
      productSeoTitle: emptySeoDescription.productSeoTitle,
      productSeoDescription: emptySeoDescription.productSeoDescription,
    }, emptySeoDescription, facts, KEYWORDS, CONSTRAINTS),
    /SEO Description must not be empty/i,
  );
});

test("title identity is not inferred from uncertain image recognition", () => {
  const projected = projectStoreContentProfile(
    CAPOZEN_RUG_PROFILE,
    "ceramic coffee mug",
    "Mug",
    0.79,
  );

  assert.equal(projected.titleIdentity, undefined);
});

test("retail title rules use each catalog's identity and a grounded keyword across stores", () => {
  const cases = [
    [CAPOZEN_RUG_PROFILE, "rectangular area rug", "Rug", "Forest Fox Rug | Alpine Area Rug", "alpine area rug", "Alpine Area Rug – Forest Fox"],
    [JEMINISE_BEDDING_PROFILE, "duvet cover set", "Duvet Cover Set", "Alpine Fox Duvet Cover Set", "silk bedding", "Alpine Fox Duvet Cover Set"],
    [JEMINISE_BEDDING_PROFILE, "throw blanket", "Blanket", "Alpine Fox Throw Blanket", "alpaca blanket", "Alpine Fox Throw Blanket"],
    [CAPOZEN_RUG_PROFILE, "stoneware mug with a mountain illustration", "Mug", "Alpine Fox Stoneware Mug", "alpine fox stoneware mug", "Alpine Fox Stoneware Mug"],
  ] as const;
  for (const [store, identity, catalog, draft, keyword, expected] of cases) {
    const facts = { ...createFacts(projectStoreContentProfile(store, identity, catalog, 0.96), identity),
      visualEntities: "Two foxes among alpine pines in a forest. A mountain rises behind the trees." };
    assert.equal(fitGroundedProductTitle(draft, facts, 70, keyword), expected);
  }
});

test("a multi-category store niche still allows its other catalog types and unrelated confident identities", () => {
  const { niche } = JEMINISE_BEDDING_PROFILE;
  assert.equal(projectStoreContentProfile(JEMINISE_BEDDING_PROFILE, "fleece throw blanket", niche, 0.95).titleIdentity?.preferredTerm, "Fleece Throw Blanket");
  assert.equal(projectStoreContentProfile(JEMINISE_BEDDING_PROFILE, "throw blanket with matching bedding in the scene", niche, 0.95).titleIdentity?.preferredTerm, "Throw Blanket");
  const mug = projectStoreContentProfile(JEMINISE_BEDDING_PROFILE, "ceramic coffee mug", niche, 0.95);
  assert.equal(mug.titleIdentity?.preferredTerm, "Ceramic Coffee Mug");
  assert.equal(mug.titleIdentityConflict, undefined);
});

test("a confident conflict between Shopify type and image identity requires review", () => {
  const storeProfile = projectStoreContentProfile(
    CAPOZEN_RUG_PROFILE,
    "wall art",
    "Rug",
    0.96,
  );
  assert.equal(storeProfile.titleIdentity, undefined);
  assert.deepEqual(storeProfile.titleIdentityConflict, {
    productType: "Rug",
    physicalProductIdentity: "wall art",
  });

  const facts = createFacts(storeProfile, "wall art");
  const draft = createDraft("Wolf Wall Art");
  assert.throws(
    () => validateFinalContent({
      productTitle: draft.productTitle,
      productDescription: "<p>Red and blue wolves face each other.</p>",
      productSeoTitle: draft.productSeoTitle,
      productSeoDescription: draft.productSeoDescription,
    }, draft, facts, KEYWORDS, CONSTRAINTS),
    /requires manual review/i,
  );
});

test("identity policies match whole product phrases rather than substrings", () => {
  const projected = projectStoreContentProfile(
    PREAUREUM_HANDBAG_PROFILE,
    "garbage bin",
    "Handbag",
    0.96,
  );

  assert.equal(projected.titleIdentity, undefined);
  assert.ok(projected.titleIdentityConflict);
});

test("artwork-only titles are rewritten as product titles within their length limits", () => {
  const bedding = projectStoreContentProfile(
    JEMINISE_BEDDING_PROFILE,
    "duvet cover set",
    "Duvet Cover Set",
    0.95,
  ).titleIdentity;
  assert.ok(bedding);

  assert.equal(
    ensureProductIdentityInTitle("Red and Blue Wolves Face-to-Face Artwork", bedding, 80),
    "Red and Blue Wolves Face-to-Face Duvet Cover Set",
  );
  assert.equal(
    ensureProductIdentityInTitle("Red and Blue Wolves Design | Shop Online", bedding, 45),
    "Red and Blue Wolves Duvet Cover Set",
  );
  assert.equal(
    ensureProductIdentityInTitle("Red and Blue Wolves Duvet Cover Set", bedding, 80),
    "Red and Blue Wolves Duvet Cover Set",
  );
});

test("identity matching accepts configured aliases but not artwork nouns", () => {
  const rug = projectStoreContentProfile(
    CAPOZEN_RUG_PROFILE,
    "area rug",
    "Rug",
    0.95,
  ).titleIdentity;
  assert.ok(rug);

  assert.equal(hasProductIdentityInTitle("Mandala Rug", rug), true);
  assert.equal(hasProductIdentityInTitle("Mandala Artwork", rug), false);
});

test("final validation rejects product and SEO titles that omit the physical product", () => {
  const storeProfile = projectStoreContentProfile(
    CAPOZEN_RUG_PROFILE,
    "area rug",
    "Rug",
    0.95,
  );
  const facts = createFacts(storeProfile, "area rug");
  const draft = createDraft("Red and Blue Wolves Artwork");
  const result = {
    productTitle: draft.productTitle,
    productDescription: "<p>Red and blue wolves face each other.</p>",
    productSeoTitle: draft.productSeoTitle,
    productSeoDescription: draft.productSeoDescription,
  };

  assert.throws(
    () => validateFinalContent(result, draft, facts, KEYWORDS, CONSTRAINTS),
    /must name the physical product/i,
  );
});

test("final validation allows design wording when both titles still name the product", () => {
  const storeProfile = projectStoreContentProfile(
    PREAUREUM_HANDBAG_PROFILE,
    "structured handbag",
    "Handbag",
    0.95,
  );
  const facts = createFacts(storeProfile, "structured handbag");
  const draft = createDraft("Wolf Design Handbag");
  const result = {
    productTitle: draft.productTitle,
    productDescription: "<p>Red and blue wolves face each other.</p>",
    productSeoTitle: draft.productSeoTitle,
    productSeoDescription: draft.productSeoDescription,
  };

  assert.doesNotThrow(
    () => validateFinalContent(result, draft, facts, KEYWORDS, CONSTRAINTS),
  );
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { DefaultKeywordConflictAnalyzer } from "../internal/conflict-control/keyword-conflict-analyzer";
import { LocalTfidfVectorizer } from "../internal/conflict-control/local-tfidf-vectorizer";
import { FileSeoConflictCorpus } from "../internal/conflict-control/file-seo-conflict-corpus";
import { computeProductKey } from "../internal/conflict-control/seo-conflict-corpus";
import { allocateKeywords } from "../internal/content-generation/keyword-allocator";

test("B4 discards a scene-only discovery candidate lacking product evidence", async () => {
  const result = await new DefaultKeywordConflictAnalyzer({ fallbackEmbeddingProvider: new LocalTfidfVectorizer() }).analyze({
    source: { niche: "personalized rug" },
    productUnderstanding: {
      physicalProductIdentity: "area rug",
      typography: { visibleTexts: [], styleSummary: "unknown" },
      visualEntities: "Media player interface", sceneContext: "Home studio with guitar amplifiers",
    },
    searchResearch: {
      seedKeywords: ["guitar amplifiers"], suggestedQueries: [],
      querySources: { "guitar amplifiers": "scene_context_seed" },
    },
  });
  assert.deepEqual(result.approvedKeywords, []);
  assert.equal(result.conflictReasons["guitar amplifiers"], "scene_context_only");
});

test("B4 keeps a supported area-rug keyword out of the category-conflict path", async () => {
  const result = await new DefaultKeywordConflictAnalyzer({ fallbackEmbeddingProvider: new LocalTfidfVectorizer() }).analyze({
    source: { niche: "personalized rug" },
    productUnderstanding: {
      physicalProductIdentity: "area rug",
      typography: { visibleTexts: [], styleSummary: "unknown" },
      visualEntities: "Media player interface", sceneContext: "unknown",
    },
    searchResearch: {
      seedKeywords: ["personalized music rug"], suggestedQueries: [],
      querySources: { "personalized music rug": "buyer_intent_seed" },
    },
  });

  assert.notEqual(result.conflictReasons["personalized music rug"], "category_conflict");
});

test("B4 rejects a mixed scene seed when its scene claim is unsupported by product evidence", async () => {
  const result = await new DefaultKeywordConflictAnalyzer({ fallbackEmbeddingProvider: new LocalTfidfVectorizer() }).analyze({
    source: { niche: "personalized rug" },
    productUnderstanding: {
      physicalProductIdentity: "area rug",
      typography: { visibleTexts: [], styleSummary: "unknown" },
      visualEntities: "Media player interface", sceneContext: "Home studio with guitars and monitor speakers",
    },
    searchResearch: {
      seedKeywords: ["home studio area rug"], suggestedQueries: [],
      querySources: { "home studio area rug": "scene_context_seed" },
    },
  });

  assert.deepEqual(result.approvedKeywords, []);
  assert.equal(result.conflictReasons["home studio area rug"], "scene_context_only");
});

test("computeProductKey isolates product keys by storeId", () => {
  const withStore = computeProductKey({ storeId: "store-alpha", productId: "prod-101" });
  assert.equal(withStore, "store:store-alpha:id:prod-101");

  const withoutStore = computeProductKey({ productId: "prod-101" });
  assert.equal(withoutStore, "id:prod-101");

  const handleWithStore = computeProductKey({ storeId: "store-beta", handle: "custom-mug" });
  assert.equal(handleWithStore, "store:store-beta:handle:custom-mug");
});

test("FileSeoConflictCorpus isolates corpus files and conflict lookups by storeId", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "seo-corpus-test-"));
  try {
    const corpus1 = new FileSeoConflictCorpus({ storeId: "store-us" });
    const corpus2 = new FileSeoConflictCorpus({ storeId: "store-uk" });

    assert.equal(basename(corpus1.filePath), "seo-conflict-corpus-store-us.json");
    assert.equal(basename(corpus2.filePath), "seo-conflict-corpus-store-uk.json");

    // Test conflict isolation within a shared corpus file
    const sharedFile = join(tempDir, "shared-corpus.json");
    const sharedCorpus = new FileSeoConflictCorpus({ filePath: sharedFile });

    // Store US registers "custom coffee mug"
    await sharedCorpus.upsertProduct({
      identity: { storeId: "store-us", productId: "prod-us-1", handle: "custom-mug" },
      title: "US Custom Mug",
      approvedKeywords: ["custom coffee mug"],
    });

    // Store UK checks for conflict on "custom coffee mug" -> MUST NOT CONFLICT
    const ukConflicts = await sharedCorpus.findConflicts({
      keyword: "custom coffee mug",
      owner: { storeId: "store-uk", productId: "prod-uk-1", handle: "uk-custom-mug" },
    });
    assert.equal(ukConflicts.length, 0);

    // Another product in Store US checks for conflict on "custom coffee mug" -> MUST CONFLICT
    const usConflicts = await sharedCorpus.findConflicts({
      keyword: "custom coffee mug",
      owner: { storeId: "store-us", productId: "prod-us-2", handle: "us-mug-2" },
    });
    assert.equal(usConflicts.length, 1);
    assert.equal(usConflicts[0]?.productId, "prod-us-1");

    // Same product in Store US checks -> self conflict ignored
    const selfConflicts = await sharedCorpus.findConflicts({
      keyword: "custom coffee mug",
      owner: { storeId: "store-us", productId: "prod-us-1", handle: "custom-mug" },
    });
    assert.equal(selfConflicts.length, 0);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("B4 DefaultKeywordConflictAnalyzer isolates keyword conflicts across different stores", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "seo-b4-store-isolation-"));
  try {
    const corpusFile = join(tempDir, "corpus.json");
    const corpus = new FileSeoConflictCorpus({ filePath: corpusFile });

    // Store "capozen" registers "viking bedding set"
    await corpus.upsertProduct({
      identity: { storeId: "capozen", productId: "cap-1", handle: "viking-quilt-a" },
      title: "Capozen Viking Quilt Set",
      approvedKeywords: ["viking bedding set"],
    });

    const analyzer = new DefaultKeywordConflictAnalyzer({
      conflictCorpus: corpus,
      fallbackEmbeddingProvider: new LocalTfidfVectorizer(),
    });

    // Same-store overlaps now remain eligible, with the previous policy visible in Review.
    const sameStoreResult = await analyzer.analyze({
      source: {
        storeId: "capozen",
        productId: "cap-2",
        handle: "viking-quilt-b",
        niche: "bedding",
      },
      productUnderstanding: {
        physicalProductIdentity: "quilt bedding set",
        typography: { visibleTexts: [], styleSummary: "unknown" },
        visualEntities: "Viking artwork",
        sceneContext: "unknown",
      },
      searchResearch: {
        seedKeywords: ["viking bedding set"],
        suggestedQueries: [],
        querySources: { "viking bedding set": "buyer_intent_seed" },
      },
    });

    assert.ok(sameStoreResult.approvedKeywords.includes("viking bedding set"));
    const decision = sameStoreResult.keywordDecisions?.find(item => item.keyword === "viking bedding set");
    assert.equal(decision?.previous, "discard");
    assert.equal(decision?.reason, "similar_product_target");
    assert.equal(decision?.conflictingProductKey, "store:capozen:id:cap-1");

    // 2. Different store "jeminise" requesting same keyword "viking bedding set" -> MUST BE APPROVED
    const diffStoreResult = await analyzer.analyze({
      source: {
        storeId: "jeminise",
        productId: "jem-1",
        handle: "jeminise-viking-quilt",
        niche: "bedding",
      },
      productUnderstanding: {
        physicalProductIdentity: "quilt bedding set",
        typography: { visibleTexts: [], styleSummary: "unknown" },
        visualEntities: "Viking artwork",
        sceneContext: "unknown",
      },
      searchResearch: {
        seedKeywords: ["viking bedding set"],
        suggestedQueries: [],
        querySources: { "viking bedding set": "buyer_intent_seed" },
      },
    });

    assert.ok(
      diffStoreResult.approvedKeywords.includes("viking bedding set"),
      "Product from different store must be approved without conflict",
    );
    assert.equal(diffStoreResult.conflictReasons["viking bedding set"], undefined);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Christmas category terms stay available in either catalog order without implying a holiday or material", async () => {
  for (const motifs of [["Santa", "Snowman"], ["Snowman", "Santa"]]) {
    const directory = mkdtempSync(join(tmpdir(), "b4-season-"));
    try {
      const corpus = new FileSeoConflictCorpus({ filePath: join(directory, "test.json") });
      const analyzer = new DefaultKeywordConflictAnalyzer({ conflictCorpus: corpus });
      const keyword = "Christmas crossbody bag";
      for (const motif of motifs) {
        const result = await analyzer.analyze({
          source: { niche: "bags", storeId: "test", productId: motif, collectionTitles: ["Christmas"] },
          productUnderstanding: { physicalProductIdentity: "crossbody bag", visualEntities: motif, sceneContext: "", typography: { visibleTexts: [], styleSummary: "" } },
          searchResearch: { seedKeywords: [keyword], suggestedQueries: ["crossbody bag for Christmas"], querySources: {} },
        });
        assert.equal(result.approvedKeywords.length, 1);
        const decision = result.keywordDecisions?.find(item => item.current === "keep");
        assert.ok(decision);
        if (motif === motifs[1]) assert.equal(decision.reason, "shared_product_attribute");
        await corpus.upsertProduct({ identity: { storeId: "test", productId: motif }, title: motif, approvedKeywords: result.approvedKeywords });
      }
      const plain = await analyzer.analyze({
        source: { niche: "bags", storeId: "test", productId: "plain" },
        productUnderstanding: { physicalProductIdentity: "crossbody bag", visualEntities: "plain black", sceneContext: "", typography: { visibleTexts: [], styleSummary: "" } },
        searchResearch: { seedKeywords: [keyword, "genuine leather crossbody bag", "black crossbody bag"], suggestedQueries: [], querySources: {} },
      });
      assert.deepEqual(plain.approvedKeywords, ["black crossbody bag"]);
      assert.equal(plain.conflictReasons[keyword], "unsupported_attribute");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("a seed repeated by autocomplete stays eligible for B5, while the same-item alternate phrasing is merged", async () => {
  const result = await new DefaultKeywordConflictAnalyzer().analyze({
    source: { niche: "crossbody bag", title: "Christmas crossbody bag with Santa artwork" },
    searchResearch: { seedKeywords: ["Christmas crossbody bag"], suggestedQueries: ["Christmas crossbody bag", "CHRISTMAS CROSSBODY BAG", "crossbody bag for Christmas"], querySources: {} },
  });
  assert.equal(result.approvedKeywords.length, 1);
  assert.equal(allocateKeywords({ ...result, productCategory: "crossbody bag" }).primary, result.approvedKeywords[0]);
});


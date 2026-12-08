import assert from "node:assert/strict";
import test from "node:test";

import { buildClassificationSyncFields, createClassificationCatalogLoader, createTaxonomyCategoryService, getSearchIntentVariantContext, requireProductClassification, validateLiveProductClassification, validateProductClassification } from "../seo-worker/product-classification";
import type { StoreConfig } from "../types";
import { testSearchIntents } from "./search-intent-fixtures";

const catalog = { collections: [{ id: "gid://shopify/Collection/1", title: "Cats", description: "Cat designs" }], productTypes: ["Handbag"] };
const taxonomyCategory = { id: "gid://shopify/TaxonomyCategory/aa-1-1", name: "Handbags", fullName: "Apparel & Accessories > Handbags", isLeaf: true };

test("grounded manual and smart collections survive live validation and project separately at sync", async () => {
  const manual = catalog.collections[0];
  const smart = { id: "gid://shopify/Collection/2", title: "Floral", description: "Flowers",
    assignment: { mode: "tags" as const, tags: ["Floral"] } };
  const combined = { ...catalog, collections: [manual, smart] };
  const candidate = {
    status: "ready", productType: "Handbag", taxonomyCategoryId: taxonomyCategory.id, reason: "Both themes are visible",
    collections: [manual, smart].map(entry => ({ collectionId: entry.id,
      evidence: { imageIds: ["front"], matchBasis: "visual_theme", visualTheme: entry.title, collectionTheme: entry.description } })),
    searchIntents: testSearchIntents("cat floral handbag", ["front"]),
    seoTagProfile: { product: "Handbag", theme: "Cats and flowers", audience: "", occasion: "", isPersonalized: false },
  };
  const prepared = requireProductClassification(candidate, combined, { imageIds: ["front"] });
  const queried: unknown[] = [];
  const live = await validateLiveProductClassification({
    catalog: combined, candidate: prepared, taxonomyCategory, store: {} as StoreConfig,
    client: { query: async <T>(_store: StoreConfig, _query: string, variables?: Record<string, unknown>) => {
      queried.push(variables?.id);
      return { collection: { id: variables?.id, title: variables?.id === manual.id ? manual.title : smart.title,
        ruleSet: variables?.id === manual.id ? null : { appliedDisjunctively: false,
          rules: [{ column: "TAG", relation: "EQUALS", condition: "Live Floral" }] } } } as T;
    } },
  });
  assert.deepEqual(queried, [manual.id, smart.id]);
  assert.equal(live.status, "ready");
  assert.deepEqual(live.collections?.map(entry => entry.collectionId), queried);
  const projected = buildClassificationSyncFields({ classification: live, collectionIds: [manual.id, smart.id], tags: [] });
  assert.deepEqual(projected.collectionsToJoin, [manual.id]);
  assert.ok(projected.tags.includes("Live Floral"));
  assert.ok(!projected.tags.includes("Floral"));
  assert.throws(() => requireProductClassification({ ...candidate,
    collections: [candidate.collections[0], candidate.collections[0]] }, combined), /CLASSIFICATION_COLLECTION_INVALID/);
  assert.throws(() => requireProductClassification({ ...candidate, collections: [candidate.collections[0],
    { ...candidate.collections[1], evidence: { ...candidate.collections[1].evidence, imageIds: ["other-job"] } }] },
  combined, { imageIds: ["front"] }), /CLASSIFICATION_EVIDENCE_REQUIRED/);
  assert.throws(() => requireProductClassification({ ...candidate, collections: [candidate.collections[0],
    { ...candidate.collections[1], evidence: { ...candidate.collections[1].evidence, matchBasis: "physical_product" } }] },
  combined, { imageIds: ["front"] }), /CLASSIFICATION_RULES_NOT_MET/);
});

test("search-intent tags require valid image provenance and reject technical or unsupported custom tags", () => {
  const searchIntent = { tag: "cat bedding", intent: "theme", imageIds: ["front"], reason: "Cat motif on bedding" };
  const candidate = { status: "ready", collectionId: catalog.collections[0].id, productType: "Bedding", reason: "Cat design",
    seoTagProfile: { product: "Bedding", theme: "Cat", audience: "", occasion: "", isPersonalized: false },
    evidence: { imageIds: ["front"], visualTheme: "Cat", collectionTheme: "Cats", alternatives: [] },
    searchIntents: testSearchIntents("cat bedding", ["front"]) };
  // Unsupported audience/occasion stay empty instead of forcing invented gift intent.
  const valid = candidate;
  const remaining = valid.searchIntents.slice(1);
  for (const searchIntents of [undefined, [], remaining, Array(9).fill(searchIntent),
    [...remaining, { ...searchIntent, tag: "seo:theme:cat" }],
    [...remaining, { ...searchIntent, imageIds: ["foreign"] }], [...remaining, { ...searchIntent, tag: "personalized cat bedding" }],
    Array.from({ length: 51 }, () => searchIntent)]) {
    assert.throws(() => requireProductClassification({ ...valid, searchIntents }, catalog,
      { imageIds: ["front"], customizerAuditStatus: "verified_static" }), /CLASSIFICATION_SEO_TAGS_INVALID/);
  }
  const classification = requireProductClassification({ ...valid, searchIntents: [
    searchIntent, { ...searchIntent, tag: "Cat Bedding" }, ...remaining,
  ] }, catalog, { imageIds: ["front"], customizerAuditStatus: "verified_static" });
  assert.deepEqual(classification.derivedSeoTags, valid.searchIntents.map(entry => entry.tag));
  const sync = buildClassificationSyncFields({ classification: { ...classification, collectionTags: ["Cats"] },
    tags: ["seo:theme:old", "personalized", "asin:B0SOURCE", "operator-tag"], collectionIds: [] });
  assert.deepEqual(sync.tags, ["operator-tag", "Cats", ...valid.searchIntents.map(entry => entry.tag)]);
});

test("tag context exposes actual variant options without leaking old titles or source tags", () => {
  assert.deepEqual(getSearchIntentVariantContext({ title: "UNTRUSTED", tags: ["Christmas"],
    variants: ["Quilt", "Comforter", "Duvet Cover", "Quilt"].map(type => ({
      title: "UNTRUSTED", price: 1, options: { "Bedding Type": type },
    })), sourceVariants: [{ options: { "Bedding Type": "Unavailable source item" } }],
  }), [{ name: "Bedding Type", values: ["Quilt", "Comforter", "Duvet Cover"] }]);
  assert.deepEqual(getSearchIntentVariantContext(null), []);
});

test("more than twelve grounded intents are accepted and normalized", () => {
  const searchIntents = ["cat", "pumpkin", "fall", "patchwork", "kitten"].flatMap(motif =>
    ["quilt", "comforter", "duvet cover"].map(type => ({
      tag: `${motif} ${type}`, intent: "theme", imageIds: ["front"], reason: "Visible motif and offered product type",
    })));
  const classification = requireProductClassification({
    status: "ready", collectionId: catalog.collections[0].id, productType: "Bedding", reason: "Viewed bedding",
    seoTagProfile: { product: "Bedding", theme: "", audience: "", occasion: "", isPersonalized: false },
    evidence: { imageIds: ["front"], visualTheme: "Cats", collectionTheme: "Cats", alternatives: [] }, searchIntents,
  }, catalog, { imageIds: ["front"], customizerAuditStatus: "verified_static" });
  assert.equal(classification.derivedSeoTags?.length, 15);
});

test("classification accepts one store collection and canonicalizes existing product types", () => {
  const result = validateProductClassification({ status: "ready", collectionId: catalog.collections[0].id, productType: " handbag  ", reason: "Visible cat handbag" }, catalog);
  assert.equal(result.status, "ready");
  assert.equal(result.productType, "Handbag");
});

test("classification permits new types but rejects absent or cross-store collections", () => {
  assert.equal(validateProductClassification({ status: "ready", collectionId: catalog.collections[0].id, productType: "Wallet", reason: "Visible wallet" }, catalog).productType, "Wallet");
  assert.equal(validateProductClassification({ status: "ready", collectionId: "gid://shopify/Collection/99", productType: "Wallet", reason: "Wrong store" }, catalog).status, "needs_review");
  assert.equal(validateProductClassification(undefined, catalog).status, "needs_review");
});

test("catalog reads all pages and includes safe tag collections without store-specific rules", async () => {
  const calls: string[] = [];
  const loader = createClassificationCatalogLoader({ query: async <T>(store: StoreConfig, document: string, variables?: Record<string, unknown>): Promise<T> => {
    const kind = document.includes("ClassificationCollections") ? "collections" : "productTypes";
    assert.doesNotMatch(document, /collection_type:custom/);
    calls.push(`${store.storeId}:${kind}:${variables?.after ?? "first"}`);
    const second = Boolean(variables?.after);
    const response = kind === "collections" ? { collections: {
      edges: [{ node: { id: `gid://shopify/Collection/${store.storeId}-${second ? 2 : 1}`, title: "Cats", description: "Cats", ruleSet: null } },
        { node: { id: `smart-${second}`, title: "Water garden", description: "", ruleSet: { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "EQUALS", condition: "water-garden" }] } } }],
      pageInfo: { hasNextPage: !second, endCursor: "second" },
    } } : { productTypes: { edges: [{ node: second ? "Wallet" : "Handbag" }], pageInfo: { hasNextPage: !second, endCursor: "second" } } };
    return response as T;
  } }, id => ({ storeId: id, shopDomain: `${id}.myshopify.com` } as StoreConfig));
  const [first, concurrent] = await Promise.all([loader("one"), loader("one")]);
  assert.deepEqual(first, concurrent);
  assert.equal(first.collections.length, 4);
  assert.deepEqual(first.collections[1].assignment, { mode: "tags", tags: ["water-garden"] });
  assert.deepEqual(first.productTypes, ["Handbag", "Wallet"]);
  assert.equal(calls.length, 4);
  await loader("one");
  assert.equal(calls.length, 4);
  const second = await loader("two");
  assert.equal(calls.length, 8);
  assert.notEqual(second.collections[0].id, first.collections[0].id);
});

test("catalog failures are not cached as an empty successful catalog", async () => {
  let calls = 0;
  const loader = createClassificationCatalogLoader({ query: async () => { calls += 1; throw new Error("offline"); } },
    id => ({ storeId: id, shopDomain: `${id}.myshopify.com` } as StoreConfig));
  await assert.rejects(loader("one"), /offline/);
  await assert.rejects(loader("one"), /offline/);
  assert.equal(calls, 2);
});

test("live pre-write check rejects deleted or newly automated collections despite a cached selection", async () => {
  const id = catalog.collections[0].id;
  for (const collection of [null, { id, ruleSet: {} }, { id: "wrong-store", ruleSet: null }, { id, ruleSet: null }]) {
    const result = await validateLiveProductClassification({ catalog, taxonomyCategory,
      candidate: { status: "ready", collectionId: id, productType: "Handbag", taxonomyCategoryId: taxonomyCategory.id, reason: "Viewed image" },
      store: { storeId: "one", shopDomain: "one.myshopify.com" } as StoreConfig,
      client: { query: async <T>(store: StoreConfig, _document: string, variables?: Record<string, unknown>): Promise<T> => {
        assert.equal(store.storeId, "one"); assert.equal(variables?.id, id);
        return { collection } as T;
      } },
    });
    assert.equal(result.status, collection?.id === id && collection.ruleSet === null ? "ready" : "needs_review");
  }
});

test("sync blocks missing, deleted, changed or non-leaf categories before writing", async () => {
  for (const [categoryId, resolved] of [
    [undefined, taxonomyCategory], [taxonomyCategory.id, null],
    ["invented", taxonomyCategory], [taxonomyCategory.id, { ...taxonomyCategory, isLeaf: false }],
  ] as const) {
    const result = await validateLiveProductClassification({ catalog, taxonomyCategory: resolved,
      candidate: { status: "ready", collectionId: catalog.collections[0].id, productType: "Handbag",
        taxonomyCategoryId: categoryId, reason: "Viewed handbag" },
      store: { storeId: "jeminise", shopDomain: "jeminise.myshopify.com" } as StoreConfig,
      client: { query: async <T>(): Promise<T> => { throw new Error("Must block before checking collection"); } },
    });
    assert.equal(result.status, "needs_review");
    assert.match(result.reason, /Category/);
  }
});

test("safe tag collection uses fresh Shopify rules and ignores stale model tag values", async () => {
  const id = catalog.collections[0].id;
  const result = await validateLiveProductClassification({ catalog, taxonomyCategory,
    candidate: { status: "ready", collectionId: id, productType: "Rug", taxonomyCategoryId: taxonomyCategory.id, reason: "Viewed aquatic theme", collectionTags: ["stale"] },
    store: { storeId: "two", shopDomain: "two.myshopify.com" } as StoreConfig,
    client: { query: async <T>(): Promise<T> => ({ collection: { id, ruleSet: { appliedDisjunctively: false,
      rules: [{ column: "TAG", relation: "EQUALS", condition: "aquatic-design" }, { column: "TAG", relation: "EQUALS", condition: "floor-coverings" }] } } }) as T },
  });
  assert.equal(result.status, "ready");
  assert.deepEqual(result.collectionTags, ["aquatic-design", "floor-coverings"]);
});

test("complex rules are blocked instead of changing price or inventing membership", async () => {
  for (const ruleSet of [
    { appliedDisjunctively: false, rules: [{ column: "VARIANT_PRICE", relation: "GREATER_THAN", condition: "100" }] },
    { appliedDisjunctively: true, rules: [{ column: "TAG", relation: "EQUALS", condition: "a" }, { column: "TAG", relation: "EQUALS", condition: "b" }] },
    { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "NOT_EQUALS", condition: "a" }] },
  ]) {
    const result = await validateLiveProductClassification({ catalog, taxonomyCategory,
      candidate: { status: "ready", collectionId: catalog.collections[0].id, productType: "Rug", taxonomyCategoryId: taxonomyCategory.id, reason: "Viewed image" },
      store: { storeId: "two", shopDomain: "two.myshopify.com" } as StoreConfig,
      client: { query: async <T>(): Promise<T> => ({ collection: { id: catalog.collections[0].id, ruleSet } }) as T },
    });
    assert.equal(result.status, "needs_review");
    assert.equal(result.collectionTags, undefined);
  }
});

test("different variants and stores can select a visual theme or a verified product-type collection", async () => {
  const condition = (column: string, value: string) => ({ column, relation: "EQUALS", condition: value });
  for (const [storeId, type] of [["floor-decor", "Area Rug"], ["accessories", "Handbag"]]) {
    const general = { id: "general-" + storeId, title: type, description: "All styles", ruleSet: {
      appliedDisjunctively: true, rules: [condition("TYPE", "Other"), condition("TYPE", type)],
    } };
    const floral = { id: "floral-" + storeId, title: "Floral designs", description: "Items with flowers", ruleSet: null };
    const store = { storeId, shopDomain: storeId + ".myshopify.com" } as StoreConfig;
    const catalog = await createClassificationCatalogLoader({ query: async <T>(_store: StoreConfig, query: string) =>
      (query.includes("ClassificationCollections")
        ? { collections: { edges: [floral, general].map(node => ({ node })), pageInfo: { hasNextPage: false } } }
        : { productTypes: { edges: [{ node: type }], pageInfo: { hasNextPage: false } } }) as T }, () => store)(storeId);
    const candidate = (id: string, imageId: string, motif: string, alternative: string) => ({
      status: "ready", collectionId: id, productType: type.toLowerCase(), taxonomyCategoryId: taxonomyCategory.id,
      reason: motif, seoTagProfile: { product: type, theme: motif, audience: "", occasion: "", isPersonalized: false },
      searchIntents: testSearchIntents(type, [imageId]),
      evidence: { imageIds: [imageId], matchBasis: id === general.id ? "physical_product" : "visual_theme", visualTheme: motif, collectionTheme: motif,
        alternatives: [{ collectionId: alternative, whyNotChosen: "Compared with this variant's image" }] },
    });
    const plain = candidate(general.id, "plain-front", "Abstract stripes", floral.id);
    const patterned = candidate(floral.id, "floral-front", "Embroidered blossoms", general.id);
    const selected = requireProductClassification(plain, catalog, { imageIds: ["plain-front"] });
    const manual = requireProductClassification(patterned, catalog, { imageIds: ["floral-front"] });
    assert.throws(() => requireProductClassification(plain, catalog, { imageIds: ["floral-front"] }));
    assert.throws(() => requireProductClassification({ ...plain, productType: "Shoe" }, catalog), /CLASSIFICATION_RULES_NOT_MET/);
    assert.equal(selected.productType, type);
    assert.deepEqual(buildClassificationSyncFields({ classification: selected, collectionIds: [general.id], tags: [] }).collectionsToJoin, []);
    assert.deepEqual(buildClassificationSyncFields({ classification: manual, collectionIds: [floral.id], tags: [] }).collectionsToJoin, [floral.id]);
  }
});

test("live rule verification uses the outgoing type and tags and handles all and any conditions", async () => {
  const id = catalog.collections[0].id;
  const rule = (column: string, condition: string) => ({ column, relation: "EQUALS", condition });
  const type = rule("TYPE", "Handbag"), tag = rule("TAG", "flowers"), unknown = rule("VENDOR", "Other");
  async function check(anyRule: boolean, rules: readonly typeof type[], productType = "Handbag", tags: readonly string[] = []) {
    return validateLiveProductClassification({ catalog, taxonomyCategory, candidate: { status: "ready", collectionId: id,
      collectionTags: ["obsolete"], productType, derivedSeoTags: tags, taxonomyCategoryId: taxonomyCategory.id, reason: "Visible motif" },
      store: { storeId: "two" } as StoreConfig, client: { query: async <T>() => ({
        collection: { id, ruleSet: { appliedDisjunctively: anyRule, rules } },
      }) as T } });
  }
  assert.equal((await check(false, [type, tag])).status, "needs_review");
  const mixed = await check(false, [type, tag], "Handbag", ["flowers"]);
  assert.equal(mixed.status, "ready");
  assert.deepEqual(buildClassificationSyncFields({ classification: mixed, collectionIds: [id], tags: [] }).tags, ["flowers"]);
  for (const blocked of [await check(false, [type, tag], "Wallet"), await check(false, [type, unknown]),
    await check(false, [type, rule("TAG", "asin:private")]), await check(true, [tag, rule("TAG", "animals")])]) {
    assert.equal(blocked.status, "needs_review");
    assert.ok(blocked.reason.includes("Cats"));
  }
  for (const matched of [await check(true, [type, tag]), await check(true, [unknown, type]),
    await check(true, [tag, rule("TAG", "animals")], "Handbag", ["Flowers"])]) {
    assert.equal(matched.status, "ready");
    const fields = buildClassificationSyncFields({ classification: matched, collectionIds: [id], tags: [] });
    assert.deepEqual(fields.collectionsToJoin, []);
    assert.ok(!fields.tags.includes("obsolete"));
    assert.ok(!fields.tags.includes("animals"));
  }
});

test("a physical-product fallback cannot introduce the missing seasonal tag of a smart collection", () => {
  const smart = { ...catalog, collections: [{ ...catalog.collections[0], title: "Decorative bags",
    assignment: { mode: "tags" as const, tags: ["holiday"] } }] };
  const candidate = { status: "ready", collectionId: smart.collections[0].id, productType: "Handbag", reason: "The sold item is a bag",
    evidence: { imageIds: ["plain"], matchBasis: "physical_product", visualTheme: "Solid color", collectionTheme: "Bags", alternatives: [] } };
  assert.equal(validateProductClassification(candidate, smart).status, "needs_review");
  assert.equal(validateProductClassification({ ...candidate, derivedSeoTags: ["holiday"] }, smart).status, "ready");
  const submitted = { ...candidate, seoTagProfile: { product: "Bag", theme: "", occasion: "", audience: "", isPersonalized: false },
    searchIntents: testSearchIntents("bag", ["plain"]) };
  assert.throws(() => requireProductClassification({ ...submitted, evidence: { ...candidate.evidence, matchBasis: undefined } }, smart,
    { imageIds: ["plain"] }), /CLASSIFICATION_EVIDENCE_REQUIRED/);
});

test("a fixed bedding preset can enter both a type-based and a theme-based smart collection", () => {
  const bedding = { id: "bedding", title: "Bedding Sets", description: "Bedding sets",
    assignment: { mode: "conditions" as const, match: "any" as const, productTypes: ["Bedding"], tags: [], hasOtherConditions: false } };
  const sports = { id: "sports", title: "Sports & Athletics", description: "Sports designs",
    assignment: { mode: "tags" as const, tags: ["Sports"] } };
  const evidence = { imageIds: ["front"], visualTheme: "Pickleball paddles on a duvet cover" };
  const result = requireProductClassification({ status: "ready", reason: "The photo shows a duvet cover set with pickleball artwork.",
    searchIntents: testSearchIntents("pickleball bedding", ["front"]),
    seoTagProfile: { product: "Bedding", theme: "Pickleball", audience: "", occasion: "", isPersonalized: false },
    collections: [
      { collectionId: bedding.id, evidence: { ...evidence, matchBasis: "physical_product", collectionTheme: "Bedding sets" } },
      { collectionId: sports.id, evidence: { ...evidence, matchBasis: "visual_theme", collectionTheme: "Sports artwork" } },
    ],
  }, { collections: [bedding, sports], productTypes: ["Bedding", "Blanket"] }, { imageIds: ["front"], fixedProductType: "Bedding" });
  assert.equal(result.productType, "Bedding");
  assert.deepEqual(result.collections?.map(collection => collection.collectionId), [bedding.id, sports.id]);
  assert.ok(buildClassificationSyncFields({ classification: result, collectionIds: [], tags: [] }).tags.includes("Sports"));

  // A tag-condition collection whose required tags are missing must name the failing collection in error.reasons.
  const gifts = { id: "gifts", title: "Gifts for Kids & Athletes", description: "Gift ideas",
    assignment: { mode: "conditions" as const, match: "any" as const, productTypes: [], tags: ["Gifts for Kids", "Gifts for Athletes"], hasOtherConditions: false } };
  assert.throws(
    () => requireProductClassification({
      status: "ready",
      reason: "Motocross bedding set.",
      searchIntents: testSearchIntents("motocross bedding", ["front"]),
      seoTagProfile: { product: "Bedding", theme: "Motocross", audience: "Kids", occasion: "", isPersonalized: false },
      collections: [
        { collectionId: bedding.id, evidence: { ...evidence, matchBasis: "physical_product", collectionTheme: "Bedding sets" } },
        { collectionId: gifts.id, evidence: { ...evidence, matchBasis: "visual_theme", collectionTheme: "Gifts for kids and athletes" } },
      ],
    }, { collections: [bedding, sports, gifts], productTypes: ["Bedding"] }, { imageIds: ["front"], fixedProductType: "Bedding" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "CLASSIFICATION_RULES_NOT_MET");
      const reasons = (error as { reasons?: readonly string[] }).reasons ?? [];
      assert.ok(reasons.some(reason => reason.includes("Gifts for Kids & Athletes")));
      return true;
    },
  );
});

test("automatic classification requires image evidence and comparison, not just an available ID", () => {
  const twoCollections = { ...catalog, collections: [...catalog.collections, { id: "other", title: "Seasonal", description: "Seasonal theme" }] };
  const candidate = { status: "ready", collectionId: catalog.collections[0].id, productType: "Handbag", reason: "Visible cat",
    searchIntents: testSearchIntents("cat handbag", ["image-1"]),
    seoTagProfile: { product: "Handbag", theme: "Cat", audience: "Cat Lovers", occasion: "Birthday", isPersonalized: false } };
  const options = { imageIds: ["image-1"] };
  assert.throws(() => requireProductClassification(candidate, twoCollections, options), /EVIDENCE_REQUIRED/);
  const evidence = { imageIds: ["image-1"], visualTheme: "Cat portrait", collectionTheme: "Cat designs", alternatives: [{ collectionId: "other", whyNotChosen: "No seasonal motifs visible" }] };
  assert.equal(requireProductClassification({ ...candidate, evidence }, twoCollections, options).status, "ready");
  assert.throws(() => requireProductClassification({ ...candidate, evidence: { ...evidence, imageIds: ["invented"] } }, twoCollections, options), /EVIDENCE_REQUIRED/);
  assert.throws(() => requireProductClassification({ ...candidate, evidence: { ...evidence, alternatives: [] } }, twoCollections, options), /EVIDENCE_REQUIRED/);
});

test("pre-write reads replace stale eligibility in either direction and drop previous smart membership instructions", async () => {
  const id = catalog.collections[0].id;
  const candidate = { status: "ready", productType: "Handbag", collectionId: id, taxonomyCategoryId: taxonomyCategory.id,
    reason: "Verified product", collectionTags: ["old-tag"], collectionMembership: "automatic" };
  const cached = { ...catalog, collections: [{ ...catalog.collections[0],
    assignment: { mode: "unsupported" as const, reason: "Old rules" } }] };
  async function recheck(ruleSet: unknown) {
    return validateLiveProductClassification({ catalog: cached, candidate, taxonomyCategory,
      store: { storeId: "local" } as StoreConfig, client: { query: async <T>() => ({
        collection: { id, title: "Current collection", ruleSet },
      }) as T } });
  }
  const manual = await recheck(null);
  assert.equal(manual.status, "ready");
  assert.deepEqual(buildClassificationSyncFields({ classification: manual, collectionIds: [id], tags: [] }),
    { collectionsToJoin: [id], category: taxonomyCategory.id, tags: [] });
  const changed = await recheck({ appliedDisjunctively: false, rules: [{ column: "TYPE", relation: "EQUALS", condition: "Wallet" }] });
  assert.equal(changed.status, "needs_review");
  assert.match(changed.reason, /Current collection/);
  assert.throws(() => buildClassificationSyncFields({ classification: changed, collectionIds: [id], tags: [] }));
});

test("sync projection preserves base tags and never directly joins a tag-based collection", () => {
  const classification = { status: "ready" as const, collectionId: "smart", productType: "Rug", reason: "Matched", collectionTags: ["aquatic", "floor"],
    derivedSeoTags: ["seo:product:rug", "seo:theme:ocean", "seo:audience:adults", "seo:occasion:housewarming", "personalized"] };
  assert.deepEqual(buildClassificationSyncFields({ classification, collectionIds: ["smart"], tags: ["customizer", "aquatic"] }),
    { collectionsToJoin: [], tags: ["customizer", "aquatic", "floor", "seo:product:rug", "seo:theme:ocean", "seo:audience:adults", "seo:occasion:housewarming", "personalized"],
      category: undefined });
  assert.deepEqual(buildClassificationSyncFields({ collectionIds: ["legacy"], tags: ["customizer"] }),
    { collectionsToJoin: ["legacy"], tags: ["customizer"], category: undefined });
  assert.throws(() => buildClassificationSyncFields({ classification: { status: "needs_review", reason: "No match" }, collectionIds: [], tags: [] }), /CLASSIFICATION_UNRESOLVED/);
});

test("non-Jeminise classification requires a live leaf taxonomy category and derives natural search tags", () => {
  const candidate = {
    status: "ready", collectionId: catalog.collections[0].id, productType: "Rug",
    taxonomyCategoryId: "gid://shopify/TaxonomyCategory/hg-3-2", reason: "Viewed cat rug",
    searchIntents: testSearchIntents("Cat Rug", ["front"]),
    seoTagProfile: { product: "Area Rug", theme: "Cat Portrait", audience: "Cat Lovers", occasion: "Housewarming", isPersonalized: true },
    evidence: { imageIds: ["front"], visualTheme: "Cat portrait", collectionTheme: "Cat designs", alternatives: [] },
  };
  const resolved = requireProductClassification(candidate, catalog, {
    imageIds: ["front"], requireProductType: true, requireTaxonomyCategory: true,
    taxonomyCategory: { id: candidate.taxonomyCategoryId, name: "Rugs", fullName: "Home & Garden > Decor > Rugs", isLeaf: true },
    customizerAuditStatus: "verified_custom",
  });
  assert.equal(resolved.taxonomyCategoryId, candidate.taxonomyCategoryId);
  assert.deepEqual(resolved.derivedSeoTags, [
    ...candidate.searchIntents.map(entry => entry.tag.toLowerCase()), "personalized",
  ]);
  assert.throws(() => requireProductClassification({ ...candidate, taxonomyCategoryId: "invented" }, catalog, {
    imageIds: ["front"], requireProductType: true, requireTaxonomyCategory: true,
    taxonomyCategory: { id: candidate.taxonomyCategoryId, name: "Rugs", fullName: "Home & Garden > Decor > Rugs", isLeaf: true },
    customizerAuditStatus: "verified_custom",
  }), /CLASSIFICATION_TAXONOMY_INVALID/);
  assert.throws(() => requireProductClassification(candidate, catalog, {
    imageIds: ["front"], requireProductType: true, requireTaxonomyCategory: true,
    taxonomyCategory: { id: candidate.taxonomyCategoryId, name: "Decor", fullName: "Home & Garden > Decor", isLeaf: false },
    customizerAuditStatus: "verified_custom",
  }), /CLASSIFICATION_TAXONOMY_INVALID/);
});

test("personalized SEO tag must agree with the customizer audit", () => {
  const candidate = { status: "ready", collectionId: catalog.collections[0].id, productType: "Handbag", reason: "Viewed handbag",
    searchIntents: testSearchIntents("floral handbag", ["front"]),
    seoTagProfile: { product: "Handbag", theme: "Floral", audience: "Women", occasion: "Birthday", isPersonalized: true } };
  assert.throws(() => requireProductClassification(candidate, catalog), /CLASSIFICATION_PERSONALIZATION_CONFLICT/);
  assert.throws(() => requireProductClassification(candidate, catalog, { customizerAuditStatus: "verified_static" }), /CLASSIFICATION_PERSONALIZATION_CONFLICT/);
  assert.throws(() => requireProductClassification({ ...candidate, seoTagProfile: { ...candidate.seoTagProfile, isPersonalized: false } }, catalog,
    { customizerAuditStatus: "verified_custom" }), /CLASSIFICATION_PERSONALIZATION_CONFLICT/);
});

test("taxonomy service searches leaf candidates and resolves an exact category ID", async () => {
  const documents: string[] = [];
  const service = createTaxonomyCategoryService({ query: async <T>(_store: StoreConfig, document: string, variables?: Record<string, unknown>): Promise<T> => {
    documents.push(document);
    if (document.includes("SearchTaxonomyCategories")) {
      assert.deepEqual(variables, { search: "area rug", first: 20 });
      return { taxonomy: { categories: { nodes: [
        { id: "parent", name: "Decor", fullName: "Home & Garden > Decor", isLeaf: false },
        { id: "leaf", name: "Rugs", fullName: "Home & Garden > Decor > Rugs", isLeaf: true },
      ] } } } as T;
    }
    assert.deepEqual(variables, { id: "leaf" });
    return { node: { id: "leaf", name: "Rugs", fullName: "Home & Garden > Decor > Rugs", isLeaf: true } } as T;
  } }, id => ({ storeId: id, shopDomain: `${id}.myshopify.com` } as StoreConfig));
  assert.deepEqual(await service.search("one", " area rug "), [
    { id: "leaf", name: "Rugs", fullName: "Home & Garden > Decor > Rugs", isLeaf: true },
  ]);
  assert.equal((await service.resolve("one", "leaf"))?.id, "leaf");
  assert.equal(documents.length, 2);
});

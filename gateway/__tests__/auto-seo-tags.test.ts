import assert from "node:assert/strict";
import test from "node:test";

import { validateAutoSeoTags, revalidateAutoSeoTags, autoSeoTagContextHash } from "../seo-worker/auto-seo-tags";
import { createAutoSeoTagService } from "../seo-worker/auto-seo-tag-service";
import type { StoreConfig } from "../types";

const baseline = { version: 1 as const, storeId: "sample", productId: "123",
  originalTags: ["Christmas", "personalized", "asin:B0OLD", "seo:theme:old", "app:managed", "Bedding"],
  protectedTags: ["app:managed", "Bedding"], variantOptions: [{ name: "Bedding Type", values: ["Quilt", "Comforter", "Duvet Cover"] }],
  collectionRules: [{ id: "collection-1", conditions: ["Bedding"] }],
};
const context = { ...baseline, sourceHash: autoSeoTagContextHash(baseline) };
const proposal = { version: 1, sourceHash: context.sourceHash,
  personalization: { hasVisibleCustomizationEvidence: false, imageIds: ["front"], reason: "Fixed cat and pumpkin artwork on the main image" },
  searchIntents: ["cat quilt", "cat comforter", "cat duvet cover", "pumpkin bedding", "autumn bedding",
    "harvest bedroom decor", "orange patchwork quilt", "kitten bedroom decor", "pumpkin comforter"].map(tag => ({
    tag, intent: "theme", imageIds: ["front"], reason: "Visible cat/pumpkin design and offered bedding format",
  })),
};

test("Auto SEO replaces old discovery tags, covers offered formats and preserves required operational tags", () => {
  const review = validateAutoSeoTags(proposal, context, ["front", "back"]);
  assert.deepEqual(review.tags, ["app:managed", "Bedding", ...proposal.searchIntents.map(entry => entry.tag)]);
  assert.ok(!review.tags.includes("Christmas"));
  assert.ok(!review.tags.includes("personalized"));
});

test("Auto SEO rejects missing/stale tags, foreign images, technical phrases and unsupported personalization", () => {
  const remaining = proposal.searchIntents.slice(1);
  for (const invalid of [undefined, { ...proposal, sourceHash: "b".repeat(64) },
    { ...proposal, searchIntents: remaining },
    { ...proposal, searchIntents: [...remaining, { ...remaining[0], tag: "CAT-COMFORTER" }] },
    { ...proposal, searchIntents: [...remaining, { ...proposal.searchIntents[0], tag: "asin:B0FAKE" }] },
    { ...proposal, searchIntents: [...remaining, { ...proposal.searchIntents[0], tag: "personalized cat quilt" }] },
    { ...proposal, searchIntents: [...remaining, { ...proposal.searchIntents[0], imageIds: ["foreign"] }] },
    { ...proposal, personalization: { ...proposal.personalization, imageIds: ["back"] } },
    { ...proposal, personalization: { ...proposal.personalization, imageIds: ["front", "back"] } },
  ]) assert.throws(() => validateAutoSeoTags(invalid, context, ["front", "back"]), /AUTO_SEO_TAG/);
});

test("Auto SEO normalizes duplicate tags and requires visible evidence for custom intent", () => {
  const custom = { ...proposal, personalization: { ...proposal.personalization, hasVisibleCustomizationEvidence: true, reason: "Gallery shows an editable name slot" },
    searchIntents: [...proposal.searchIntents, ...["custom cat quilt", "Custom Cat Quilt"].map(tag => ({ ...proposal.searchIntents[0], tag }))],
  };
  assert.deepEqual(validateAutoSeoTags(custom, context, ["front", "back"]).tags,
    ["app:managed", "Bedding", ...proposal.searchIntents.map(entry => entry.tag), "custom cat quilt", "personalized"]);
});

test("Auto SEO blocks stale tag baselines and collection rules before publication", () => {
  const review = validateAutoSeoTags({ ...proposal,
    searchIntents: [{ ...proposal.searchIntents[0], imageIds: ["back"] }, ...proposal.searchIntents.slice(1)] }, context, ["front", "back"]);
  assert.doesNotThrow(() => revalidateAutoSeoTags(review, context));
  assert.doesNotThrow(() => revalidateAutoSeoTags({
    ...review, personalization: { ...review.personalization, imageIds: ["front", "back"] },
  }, context));
  assert.doesNotThrow(() => revalidateAutoSeoTags({
    ...review, searchIntents: review.searchIntents.slice(0, 1), tags: ["app:managed", "Bedding", "cat quilt"],
  }, context));
  for (const changed of [{ ...context, originalTags: [...context.originalTags, "merchant:new"] },
    { ...context, storeId: "another-store" }, { ...context, collectionRules: [] }]) {
    assert.throws(() => revalidateAutoSeoTags(review, changed), /AUTO_SEO_TAGS_STALE/);
  }
});

test("tag context paginates product collections and preserves only scoped operational/collection tags", async () => {
  const stores: string[] = [];
  let relation = "EQUALS";
  const service = createAutoSeoTagService({ query: async <T>(store: StoreConfig, _document: string, variables?: Record<string, unknown>): Promise<T> => {
    stores.push(store.storeId);
    return { product: { tags: ["old", "Bedding", "app:managed", "asin:B0OLD", "seo:theme:old"],
      options: [{ name: "Type", values: ["Quilt", "Comforter"] }], collections: {
        nodes: [{ id: variables?.after ? "manual" : "smart", ruleSet: variables?.after ? null : {
          rules: [{ column: "TAG", relation, condition: "Bedding" }],
        } }], pageInfo: { hasNextPage: !variables?.after, endCursor: variables?.after ? null : "next" },
      } } } as T;
  } }, storeId => ({ storeId } as StoreConfig));
  const first = await service.load("one", "gid://shopify/Product/123");
  assert.deepEqual(first.protectedTags, ["Bedding", "app:managed"]);
  assert.equal(first.collectionRules.length, 1);
  assert.equal(first.variantOptions[0].values.length, 2);
  const second = await service.load("two", "123");
  assert.deepEqual(stores, ["one", "one", "two", "two"]);
  assert.notEqual(first.sourceHash, second.sourceHash);
  relation = "CONTAINS";
  await assert.rejects(service.load("one", "123"), /AUTO_SEO_TAG_COLLECTION_RULES_UNSUPPORTED/);
});

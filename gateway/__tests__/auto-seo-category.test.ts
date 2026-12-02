import { testSearchIntents } from "./search-intent-fixtures";
import assert from "node:assert/strict";
import test from "node:test";

import { createWorkerWorkflow } from "../seo-worker/workflow";
import type { SeoWorkerRepository } from "../seo-worker/repository";
import type { GptSeoJob } from "../../src/modules/custom-gpt-seo";

const categoryId = "gid://shopify/TaxonomyCategory/aa-1";
const context = { version: 1 as const, storeId: "sample", categoryId, sourceHash: "a".repeat(64), fields: [] };
const tagContext = { version: 1 as const, storeId: "sample", productId: "123", sourceHash: "b".repeat(64),
  originalTags: ["old"], protectedTags: [], variantOptions: [], collectionRules: [] };
const tagProposal = { version: 1, sourceHash: tagContext.sourceHash,
  personalization: { hasVisibleCustomizationEvidence: false, imageIds: ["front"], reason: "Fixed shirt design" },
  searchIntents: testSearchIntents("shirt", ["front"]) };

test("Auto SEO requires a live category and full attribute assessment without crawler collection rules", async () => {
  const job = { id: "auto-category", storeId: "sample", source: "auto_seo", sourceIdentity: "123",
    original: { updatedAt: "v1", title: "UNTRUSTED" },
    execution: { storeId: "sample", source: "auto_seo", sourceIdentity: "123", productId: "123", pipelineVersion: "seo-worker-v2",
      providerId: "codex_mcp", originalSnapshot: { updatedAt: "v1", title: "UNTRUSTED" } },
    input: { images: [{ id: "front", url: "https://cdn.shopify.com/front.jpg" }], niche: "Clothing",
      storeProfile: { profileId: "sample", profileVersion: "1", storeId: "sample", storeName: "Sample", locale: "en-US", language: "English", niche: "Clothing",
        brandVoice: ["clear"], contentRules: [], prohibitedClaims: [], seoConstraints: { maxTitleCharacters: 70, maxDescriptionCharacters: 160, maxAltCharacters: 125 } } },
    checkpoints: {}, settings: { language: "English" },
  } as unknown as GptSeoJob;
  const saved: unknown[] = [];
  const repository = { readJob: async () => job, checkpointReceipt: async () => null,
    saveCheckpoint: async (_token: string, _lease: unknown, input: { payload: unknown }) => { saved.push(input.payload); return {}; },
  } as unknown as SeoWorkerRepository;
  const category = { id: categoryId, name: "Clothing", fullName: "Apparel & Accessories > Clothing", isLeaf: true };
  const workflow = createWorkerWorkflow(repository, { checkSource: async () => undefined,
    classificationCatalog: async () => { throw new Error("Must not apply crawler collections"); },
    taxonomyCategorySearch: async () => [category], taxonomyCategoryResolve: async (_storeId, id) => id === categoryId ? category : null,
    categoryMetafields: async () => context,
    tagContext: async () => tagContext,
  });
  const lease = { jobId: job.id, runId: "run", sessionId: "session", leaseId: "lease", leaseVersion: 1, expiresAt: 10 };
  const details = await workflow.context("token", lease);
  assert.ok(details.category);
  assert.ok(details.tagging);
  assert.equal(details.classification, undefined);
  assert.doesNotMatch(JSON.stringify(details), /UNTRUSTED/);
  assert.deepEqual((await workflow.taxonomyCategories("token", lease, "clothing")).categories, [category]);
  assert.equal((await workflow.categoryMetafields("token", lease, categoryId)).sourceHash, context.sourceHash);
  const draft = { draft: { productTitle: "Shirt" }, alts: {} };
  await assert.rejects(workflow.submit("token", lease, "missing", draft), /CATEGORY_REQUIRED/);
  const categoryProposal = { taxonomyCategoryId: categoryId, reason: "Viewed a shirt", categoryMetafields: {
    version: 1, categoryId, sourceHash: context.sourceHash, fields: [],
  } };
  await assert.rejects(workflow.submit("token", lease, "wrong", { ...draft, category: { ...categoryProposal, taxonomyCategoryId: "invented" } }), /CLASSIFICATION_TAXONOMY_INVALID/);
  await assert.rejects(workflow.submit("token", lease, "no-fields", { ...draft, category: { ...categoryProposal, categoryMetafields: undefined } }), /CATEGORY_METAFIELDS_REQUIRED/);
  assert.equal(saved.length, 0);
  assert.equal((await workflow.tagContext("token", lease)).sourceHash, tagContext.sourceHash);
  await assert.rejects(workflow.submit("token", lease, "no-tags", { ...draft, category: categoryProposal }), /AUTO_SEO_TAGS_REQUIRED/);
  await workflow.submit("token", lease, "valid", { ...draft, category: categoryProposal, tagging: tagProposal });
  assert.deepEqual(saved, [{ ...draft, tagging: { ...tagContext, ...tagProposal, tags: tagProposal.searchIntents.map(entry => entry.tag) },
    category: { ...categoryProposal, categoryName: category.name, categoryFullName: category.fullName, categoryMetafields: context } }]);
});

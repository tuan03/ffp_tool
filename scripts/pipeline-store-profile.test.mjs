import assert from "node:assert/strict";
import test from "node:test";

import { resolvePipelineStoreProfile } from "./pipeline-store-profile.ts";

const profile = Object.freeze({
  profileId: "capozen-rugs",
  profileVersion: "1",
  storeId: "capozen",
  storeName: "Capozen",
  locale: "en-US",
  language: "English",
  niche: "rugs",
  brandVoice: [],
  contentRules: [],
  prohibitedClaims: [],
  seoConstraints: {
    maxTitleCharacters: 70,
    maxDescriptionCharacters: 160,
    maxAltCharacters: 125,
  },
});

test("pipeline reloads runtime stores before rejecting a newly registered store", () => {
  const staleStores = [];
  const freshStores = [{
    storeId: "chillgen-real",
    shopDomain: "bbjttb-n9.myshopify.com",
    seoProfileId: "capozen-rugs",
    auth: { type: "static_access_token", accessToken: "test-only" },
  }];
  let reloads = 0;

  const resolved = resolvePipelineStoreProfile({
    storeId: "chillgen-real",
    stores: staleStores,
    reloadStores: () => {
      reloads += 1;
      return freshStores;
    },
    resolveProfile: ({ profileId, storeId }) =>
      profileId === "capozen-rugs" ? { ...profile, storeId } : undefined,
  });

  assert.equal(reloads, 1);
  assert.equal(resolved.storeProfile?.storeId, "chillgen-real");
  assert.equal(resolved.storeConfig?.seoProfileId, "capozen-rugs");
  assert.equal(resolved.stores, freshStores);
});

test("pipeline reloads even when the current registry already resolves the store profile", () => {
  const stores = [{
    storeId: "preaureum_dev",
    shopDomain: "leatherbag-3anqqbf8.myshopify.com",
    seoProfileId: "preaureum-handbags",
    auth: { type: "static_access_token", accessToken: "test-only" },
  }];

  const resolved = resolvePipelineStoreProfile({
    storeId: "preaureum_dev",
    stores,
    reloadStores: () => [{ ...stores[0], auth: { type: "static", staticToken: "rotated" } }],
    resolveProfile: ({ storeId }) => ({ ...profile, storeId }),
  });

  assert.equal(resolved.storeProfile?.storeId, "preaureum_dev");
  assert.equal(resolved.storeConfig.auth.staticToken, "rotated");
});

test("pipeline returns the refreshed registry when a store profile remains unavailable", () => {
  const freshStores = [{
    storeId: "unknown-store",
    shopDomain: "unknown.myshopify.com",
    auth: { type: "static_access_token", accessToken: "test-only" },
  }];

  const resolved = resolvePipelineStoreProfile({
    storeId: "unknown-store",
    stores: [],
    reloadStores: () => freshStores,
    resolveProfile: () => undefined,
  });

  assert.equal(resolved.storeProfile, undefined);
  assert.equal(resolved.storeConfig?.storeId, "unknown-store");
  assert.equal(resolved.stores, freshStores);
});

test("only duplicate reads retry authentication once and isolate a blocked store", async () => {
  const { createDuplicateCheckGuard } = await import("./pipeline-store-profile.ts");
  let invalidations = 0;
  let attempts = 0;
  const guard = createDuplicateCheckGuard(() => invalidations++, () => 0);
  const auth = Object.assign(new Error("denied"), { code: "SHOPIFY_AUTH_FAILED" });
  const reject = async () => { attempts++; throw auth; };
  await assert.rejects(guard.run("one", reject), /SHOPIFY_AUTH_HOLD/);
  await assert.rejects(guard.run("one", reject), /SHOPIFY_AUTH_HOLD/);
  assert.equal(attempts, 2);
  assert.equal(invalidations, 1);
  assert.equal(await guard.run("two", async () => 3), 3);
  guard.reset("one");
  const reads = [];
  assert.equal(await guard.run("one", async isRetry => {
    reads.push(isRetry);
    if (!isRetry) throw auth;
    return 7;
  }), 7);
  assert.deepEqual(reads, [false, true]);
  await assert.rejects(guard.run("one", async () => { throw new Error("network"); }), /network/);
  assert.equal(invalidations, 2);
});

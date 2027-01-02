import assert from "node:assert/strict";
import test from "node:test";

import { applyPipelineProfile } from "../../scripts/pipeline-product-profile";
import { readFinalizationProfile } from "../product-profiles/seo-input";
import { compileProfileVariants } from "../product-profiles/repository";
import { buildNotebookProfiles } from "../product-profiles/store-presets";
import { resolvePreaureumChoice } from "../product-profiles/selling-policy";
import { fromCustomizationNormalizerProduct, prepareShopifySyncProduct } from "../../src/modules/shopify-sync";
import { buildDefaultProfilesForStore, productProfilePresetKey } from "../product-profiles";

test("Coir fulfillment keeps its three prices across uploads and automatic doormat refinement", () => {
  const storeId = "chillgen-real";
  const coir = buildDefaultProfilesForStore(storeId).find(p => p.profileKey === "chillgen_coir_doormat_v1");
  assert.ok(coir);
  const profile = { ...coir, storeId, version: 1, createdAt: 0, updatedAt: 0 };
  for (const sourcePlatform of ["manual", "amazon", "etsy"] as const) {
    const sourceKey = sourcePlatform === "manual" ? "manual:" + "a".repeat(32)
      : sourcePlatform === "amazon" ? "amazon:B0HC9QX12C" : "etsy:123456789";
    const preset = sourcePlatform === "manual" ? coir.profileKey : "chillgen_doormat_v1";
    const productProfile = { ...profile, variants: compileProfileVariants(profile, sourceKey) };
    const selected = readFinalizationProfile({
      storeId, research: { engineMeta: { resolvedProductProfile: productProfile } }, submission: { productProfile },
    });
    const original = { title: "Welcome mat", sourcePlatform, sourceKey, preset, customizerAuditStatus: "verified_static" as const };
    const product = applyPipelineProfile(original, selected);
    assert.equal(product.preset, coir.profileKey);
    assert.throws(() => applyPipelineProfile({ ...original, preset: "chillgen_round_rug_v1" }, selected), /PRESET_MISMATCH/);
    const prepared = fromCustomizationNormalizerProduct(product);
    assert.deepEqual(prepared.variants?.map(v => v.price), ["35.90", "50.90", "65.90"]);
  }
});

test("manual input locks an arbitrary configured profile", () => {
  assert.equal(productProfilePresetKey("manual", { preset: "store_blanket" }), "store_blanket");
});

test("manual products do not require marketplace identifiers", () => {
  const sourceKey = "manual:" + "a".repeat(32);
  const product = { sourceKey, sourcePlatform: "manual" as const, title: "Sample", descriptionHtml: "Sample", variants: [], images: [] };
  assert.equal(prepareShopifySyncProduct(product).sourceKey, sourceKey);
  assert.throws(() => prepareShopifySyncProduct({ ...product, sourceKey: "manual:invalid" }));
  assert.throws(() => prepareShopifySyncProduct({ ...product, sourcePlatform: "amazon" }));
});

test("manual notebook set uses main image, profile prices and independent SKUs", () => {
  const [single, set] = buildNotebookProfiles();
  const sourceKey = "manual:" + "e".repeat(32);
  const choice = resolvePreaureumChoice(single.profileKey, "manual", {}, {
    evidence: [{ imageId: "front", observation: "Box with pen", notebookSet: "visible" },
      { imageId: "second", observation: "Notebook", notebookSet: "absent" }],
  }, ["front", "second"]);
  assert.equal(choice, set.profileKey);
  const profile = { ...set, storeId: "test", version: 1, createdAt: 0, updatedAt: 0 };
  const productProfile = { ...profile, variants: compileProfileVariants(profile, sourceKey) };
  const product = applyPipelineProfile({
    title: "Blue notebook", sourcePlatform: "manual", sourceKey, preset: single.profileKey,
    productProfileResolution: "pending_ai", customizerAuditStatus: "verified_static",
  }, readFinalizationProfile({
    storeId: "test", research: { engineMeta: { resolvedProductProfile: productProfile } }, submission: { productProfile },
  }));
  const prepared = prepareShopifySyncProduct(fromCustomizationNormalizerProduct(product));
  assert.equal(prepared.sourcePlatform, "manual");
  assert.deepEqual(prepared.variants?.map(v => v.price), ["25.99", "29.94", "41.99", "45.94"]);
  assert.ok(prepared.variants?.every(v => v.sku?.startsWith("FFP-")));
  assert.equal(prepared.amazonAsin, undefined);
});

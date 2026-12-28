import assert from "node:assert/strict";
import test from "node:test";
import { tsImport } from "tsx/esm/api";

const { etsyCrawlEvidenceBlockers, applyEtsyGalleryCatalog } = await tsImport("./pipeline-etsy-evidence.ts", import.meta.url);
const { fromCustomizationNormalizerProduct } = await tsImport("../src/modules/shopify-sync/index.ts", import.meta.url);
const { applyPipelineProfile } = await tsImport("./pipeline-product-profile.ts", import.meta.url);
const { buildDefaultProfilesForStore, compileProfileVariants } = await tsImport("../gateway/product-profiles/index.ts", import.meta.url);

test("Etsy profile jobs defer only catalog prices, then use the selected store's exact matrix", () => {
  for (const [storeId, slug] of [["jeminise", "jeminise"], ["preaureum", "preaurem"], ["capozen", "chillgen"], ["chillgen-real", "chillgen"]]) {
    const pending = {
      sourcePlatform: "etsy", sourceKey: "etsy:123456789", etsyCatalogOnly: true, etsyPriceProfile: slug,
      productProfileResolution: "pending_ai", variants: [], sourceVariants: [{ price: null }],
      variantMatrix: { complete: true, catalogListingVerified: true, optionsVerified: false },
    };
    assert.deepEqual(etsyCrawlEvidenceBlockers(pending, slug), []);
    for (const change of [{ sourceVariants: [] }, { variantMatrix: { complete: true } },
      { productProfileResolution: "resolved" }, { requiresManualIntervention: true }, { syncBlockers: ["Blocked"] }]) {
      assert.ok(etsyCrawlEvidenceBlockers({ ...pending, ...change }, slug).length);
    }
    assert.ok(etsyCrawlEvidenceBlockers(pending, "default").length);
    const profiles = buildDefaultProfilesForStore(storeId).filter(p => p.variants.length);
    assert.ok(profiles.length >= 6);
    for (const profile of profiles) {
      const variants = compileProfileVariants({ ...profile, storeId, version: 1 }, pending.sourceKey);
      const resolved = applyPipelineProfile(pending, { ...profile, variants });
      assert.deepEqual(resolved.variants.map(v => v.price.amount), profile.variants.map(v => v.price));
      assert.equal(resolved.variantMatrix.expectedCount, profile.variants.length);
      assert.equal(resolved.productProfileResolution, "resolved");
      const draft = fromCustomizationNormalizerProduct({ ...resolved, sourceProductId: "123456789", id: "etsy-123456789" });
      assert.deepEqual(draft.variants.map(v => Number(v.price)), profile.variants.map(v => v.price));
      assert.equal(new Set(draft.variants.map(v => v.sku)).size, profile.variants.length);
      if (slug === "chillgen") {
        assert.throws(() => applyPipelineProfile({ ...pending, etsyPriceProfile: "jeminise" }, { ...profile, variants }));
      }
    }
  }
});
test("profile-only Etsy listings need positive listing evidence instead of source SKUs", () => {
  for (const profile of ["preaurem", "jeminise", "chillgen"]) {
    const pending = {
      sourcePlatform: "etsy", etsyCatalogOnly: true, etsyPriceProfile: profile, productProfileResolution: "pending_ai",
      variants: [], sourceVariants: [], variantMatrix: { complete: true, catalogListingVerified: true },
      productDetails: { State: "active" }, etsyContext: { listingType: "physical", availableUnits: 5 },
      media: [{ url: "https://example.com/image.jpg" }], customizerAuditStatus: "verified_static",
    };
    assert.deepEqual(etsyCrawlEvidenceBlockers(pending, profile), []);
    for (const change of [{ media: [] }, { productDetails: {} }, { customizerAuditStatus: "error" },
      { etsyContext: { listingType: "physical", availableUnits: 0 } }, { etsyContext: { listingType: "download", availableUnits: 1 } }]) {
      assert.ok(etsyCrawlEvidenceBlockers({ ...pending, ...change }, profile).length);
    }
  }
});
const product = {
  sourcePlatform: "etsy",
  etsyPriceProfile: "preaurem",
  preset: "preaureum_handbag_v1",
  variantMatrix: { complete: true, optionsVerified: true },
  sourceVariants: [{ price: null }],
  variants: [{ price: { amount: 48.9, currency: "USD" } }],
};

test("only the assigned Preaureum catalog may replace missing Etsy source prices", () => {
  assert.deepEqual(etsyCrawlEvidenceBlockers(product, "preaurem"), []);
  assert.ok(etsyCrawlEvidenceBlockers(product, "default").length);
  for (const change of [
    { preset: null }, { variantMatrix: {complete: false} }, { sourceVariants: [] },
    { variants: [{price: null}] }, { variants: [{price: {amount: 0, currency: "USD"}}] },
    { variants: [{price: {amount: 48.9, currency: "EUR"}}] }, { syncBlockers: ["Unverified choices"] },
  ]) {
    assert.ok(etsyCrawlEvidenceBlockers({...product, ...change}, "preaurem").length);
  }
});

const sizes = ["Medium", "Large", "X-Large"];
const plain = sizes.map((Size, index) => ({ options: { Size }, price: { currency: "USD", amount: [48.9, 68.9, 99.9][index] } }));
const wallet = plain.flatMap(v => ["No", "Yes"].map(Wallet => ({
  options: { ...v.options, Wallet },
  price: { currency: "USD", amount: v.price.amount + (Wallet === "Yes" ? 26 : 0) },
})));
const bag = { ...product, etsyCatalogOnly: true, variants: plain,
  etsyWalletCatalog: { preset: "preaureum_handbag_wallet_v1", variants: wallet },
  variantMatrix: { ...product.variantMatrix, expectedCount: 3, dimensions: { Size: sizes } } };
test("only a cited, viewed matching wallet in this Etsy gallery enables the six catalog SKUs", () => {
  const project = (value, matchingWallet, imageId = "detail") => applyEtsyGalleryCatalog(value,
    { evidence: [{ imageId, observation: "Visible accessory", matchingWallet }] }, ["main", "detail"]);
  const confirmed = project(bag, "visible");
  assert.equal(confirmed.preset, "preaureum_handbag_wallet_v1");
  assert.deepEqual(confirmed.variants, wallet);
  assert.equal(confirmed.variantMatrix.expectedCount, 6);
  assert.equal(confirmed.etsyWalletCatalog, undefined);
  assert.deepEqual(confirmed.variantMatrix.dimensions.Wallet, ["No", "Yes"]);
  assert.equal(project(bag, "absent").variants.length, 3);
  assert.equal(project(bag, "uncertain").warnings.length, 1);
  assert.equal(project(bag, "visible", "other-job").variants.length, 3);
  assert.equal(applyEtsyGalleryCatalog(bag, undefined, []).variants.length, 3);
  assert.equal(project({ ...bag, sourcePlatform: "amazon" }, "visible").variants.length, 3);
  assert.equal(project(product, "visible"), product);
  assert.equal(project(confirmed, "visible"), confirmed);
});

import assert from "node:assert/strict";
import test from "node:test";
import { tsImport } from "tsx/esm/api";

const { etsyCrawlEvidenceBlockers, applyEtsyGalleryCatalog } = await tsImport("./pipeline-etsy-evidence.ts", import.meta.url);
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

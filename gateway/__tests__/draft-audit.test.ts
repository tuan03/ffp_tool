import assert from "node:assert/strict";
import test from "node:test";

import { buildDraftPatch, buildDraftVariantSetInput, hasProductCustomize, readDraftAeo } from "../draft-audit";

test("draft audit writes only approved content and never changes channels or variants", () => {
  assert.deepEqual(buildDraftPatch({ title: "Handbag" }, {}), { title: "Handbag" });
  for (const key of ["status", "handle", "price", "customizer", "tags", "alt:missing"]) {
    assert.throws(() => buildDraftPatch({ [key]: "invalid" }, {}));
  }
  assert.throws(() => buildDraftPatch({ descriptionHtml: "<img onerror=alert(1)>" }, {}));
});

test("review round trips FFP suite HTML and JSON-LD without adding legacy fields", () => {
  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [{ "@type": "Product" }, { "@type": "FAQPage" }],
  });
  const bundle = { quickSummary: "Bag & wallet", faq: [{ question: "Size?", answer: '12" < 14"' }], jsonLd };
  const patch = buildDraftPatch({ aeo: JSON.stringify(bundle) }, {});
  assert.ok(Array.isArray(patch.metafields));
  assert.deepEqual(
    patch.metafields.map((field) => field.key),
    ["aeo_suite_html", "aeo_json_ld"],
  );
  const meta = Object.fromEntries(patch.metafields.map((field) => [field.key, field.value]));
  assert.deepEqual(JSON.parse(readDraftAeo(meta)), bundle);
  assert.throws(() =>
    buildDraftPatch({ aeo: JSON.stringify({ ...bundle, jsonLd: jsonLd.replace("Product", "</script>") }) }, {}),
  );
});

test("buildDraftVariantSetInput preserves exact Etsy and Amazon SKU formulas", () => {
  const etsyInput = buildDraftVariantSetInput({
    presetId: "preaureum_handbag_wallet_v1",
    sourcePlatform: "etsy",
    sourceId: "1891141833",
    productOptions: [
      { name: "Size", values: ['Medium (11.4" W x 7.9" H x 4.7" D)'] },
      { name: "Would you like to purchase a matching Leather Long Wallet?", values: ["No, thank you", "Yes, I want to"] },
    ],
    variants: [
      {
        price: "48.90",
        optionValues: [
          { optionName: "Size", name: 'Medium (11.4" W x 7.9" H x 4.7" D)' },
          { optionName: "Would you like to purchase a matching Leather Long Wallet?", name: "No, thank you" },
        ],
      },
      {
        price: "74.90",
        optionValues: [
          { optionName: "Size", name: 'Medium (11.4" W x 7.9" H x 4.7" D)' },
          { optionName: "Would you like to purchase a matching Leather Long Wallet?", name: "Yes, I want to" },
        ],
      },
    ],
  });
  assert.equal(etsyInput.variants.length, 2);
  assert.match(etsyInput.variants[0].inventoryItem.sku, /^ETSY-1891141833-[A-F0-9]{8}$/);
  assert.match(etsyInput.variants[1].inventoryItem.sku, /^ETSY-1891141833-[A-F0-9]{8}$/);
  assert.notEqual(etsyInput.variants[0].inventoryItem.sku, etsyInput.variants[1].inventoryItem.sku);
  assert.equal(etsyInput.variants[0].inventoryPolicy, "CONTINUE");
  assert.equal(etsyInput.variants[0].inventoryItem.tracked, false);

  const amazonInput = buildDraftVariantSetInput({
    presetId: "preaureum_handbag_v1",
    sourcePlatform: "amazon",
    sourceId: "B0CWLHTKK9",
    productOptions: [{ name: "Size", values: ['Medium (11.4" W x 7.9" H x 4.7" D)', 'Large (13.8" W x 10.6" H x 5.5" D)'] }],
    variants: [
      { price: "48.90", optionValues: [{ optionName: "Size", name: 'Medium (11.4" W x 7.9" H x 4.7" D)' }] },
      { price: "68.90", optionValues: [{ optionName: "Size", name: 'Large (13.8" W x 10.6" H x 5.5" D)' }] },
    ],
  });
  assert.match(amazonInput.variants[0].inventoryItem.sku, /^AMZ-B0CWLHTKK9-[A-F0-9]{8}$/);
  assert.match(amazonInput.variants[1].inventoryItem.sku, /^AMZ-B0CWLHTKK9-[A-F0-9]{8}$/);
});

test("hasProductCustomize distinguishes empty and populated customizer JSON accurately", () => {
  assert.equal(hasProductCustomize(null), false);
  assert.equal(hasProductCustomize(undefined), false);
  assert.equal(hasProductCustomize(""), false);
  assert.equal(hasProductCustomize("   "), false);
  assert.equal(hasProductCustomize("{}"), false);
  assert.equal(hasProductCustomize("[]"), false);
  assert.equal(hasProductCustomize("null"), false);
  assert.equal(hasProductCustomize('{"controls":[{"id":"name"}]}'), true);
  assert.equal(hasProductCustomize("invalid-non-empty-json"), true);
});

import assert from "node:assert/strict";
import test from "node:test";

import { prepareShopifySyncProduct, syncSingleProduct, createDryRunGateway } from "../index";
import type { ShopifySyncProductInput } from "../types";

function fixture(): ShopifySyncProductInput {
  return {
    sourcePlatform: "etsy", etsyListingId: "1234567890", title: "Sweater", descriptionHtml: "",
    customizerAuditStatus: "verified_custom",
    variants: Array.from({ length: 8 }, (_, i) => ({
      price: `${24 + i}.00`, compareAtPrice: "50.00", sku: `ETSY-1234567890-SIZE${i}`,
      etsyProductId: `1234567${i}`, inventoryTracked: false,
      optionValues: [{ optionName: "Size", name: `Size ${i}` }],
    })),
    customization: {
      hasCustomization: true,
      optionGroups: ["Pattern", "Skin tone"].map((label, index) => ({
        id: `question-${index}`, label, required: true,
        options: Array.from({ length: 6 }, (_, i) => ({ id: `value-${i}`, label: `${label} ${i}`, price: { amount: 0 } })),
      })),
      textInputs: [], imageInputs: [], conditionalRules: [],
    },
  };
}

test("Etsy dropdowns expand eight source variants into 288 unique stable variants without mutating the source", () => {
  const source = fixture();
  const before = structuredClone(source);
  const projected = prepareShopifySyncProduct(source);
  assert.equal(projected.variants?.length, 288);
  assert.equal(new Set(projected.variants?.map(v => v.sku)).size, 288);
  assert.deepEqual(projected.options, ["Size", "Pattern", "Skin tone"]);
  assert.equal(projected.customization, null);
  assert.equal(projected.customizerAuditStatus, "verified_static");
  assert.equal(projected.variants?.filter(v => v.etsyProductId === "12345670").length, 36);
  assert.ok(projected.variants?.filter(v => v.etsyProductId === "12345670").every(v => v.price === "24.00" && v.compareAtPrice === "50.00"));
  assert.deepEqual(source, before);
  assert.deepEqual(prepareShopifySyncProduct(projected), projected);
  const reversed = prepareShopifySyncProduct({ ...source, variants: [...(source.variants ?? [])].reverse(),
    customization: { ...source.customization, hasCustomization: true,
      optionGroups: source.customization?.optionGroups?.map(g => ({ ...g, options: [...(g.options as readonly unknown[])].reverse() })).reverse() } });
  assert.deepEqual(projected.variants?.map(v => v.sku).sort(), reversed.variants?.map(v => v.sku).sort());
});

test("Etsy color questions stay in Customizer without a surcharge or an extra axis", () => {
  const source = fixture();
  const color = { id: "etsy_q_color", label: "Choose your Colour", required: false,
    options: [{ id: "red", label: "Red (+$3)", price: { amount: 3 } }, { id: "white", label: "White" }] };
  const product = { ...source, etsyPersonalizationQuestions: [
    { id: "color", type: "dropdown", label: color.label, addOnPrice: { amount: 3 } }],
    customization: { hasCustomization: true, optionGroups: [color, ...(source.customization?.optionGroups ?? []).slice(0, 1)],
      controlOrder: [{ type: "option", id: color.id }, { type: "option", id: "question-0" }] } };
  for (const etsyCatalogOnly of [true, false]) {
    const projected = prepareShopifySyncProduct({ ...product, etsyCatalogOnly });
    assert.equal(projected.variants?.length, etsyCatalogOnly ? 8 : 48);
    assert.equal(projected.variants?.[0]?.price, "24.00");
    assert.equal(projected.customizerAuditStatus, "verified_custom");
    assert.equal(projected.customization?.optionGroups?.length, etsyCatalogOnly ? 2 : 1);
    assert.equal(projected.customization?.controlOrder?.[0]?.id, color.id);
    assert.deepEqual(projected.customization?.optionGroups?.[0]?.options,
      [{ id: "red", label: "Red", price: { amount: 0, raw: "$0.00", currency: "USD" } }, { id: "white", label: "White" }]);
    assert.deepEqual(prepareShopifySyncProduct(projected), projected);
  }
  assert.equal(color.options[0]?.price?.amount, 3);
});

test("Etsy optional choices include none while freeform fields remain in Customizer", () => {
  const source = fixture();
  const projected = prepareShopifySyncProduct({ ...source, customization: { hasCustomization: true,
    textInputs: [{ id: "name", label: "Name" }], imageInputs: [{ id: "photo" }],
    controlOrder: [{ type: "option", id: "pattern" }, { type: "text", id: "name" }],
    optionGroups: [{ id: "pattern", label: "Pattern", required: false, options: [{ id: "dots", label: "Dots" }] }],
  } });
  assert.equal(projected.variants?.length, 16);
  assert.equal(projected.customizerAuditStatus, "verified_custom");
  assert.deepEqual(projected.customization?.optionGroups, []);
  assert.equal(projected.customization?.textInputs?.length, 1);
  assert.deepEqual(projected.customization?.controlOrder, [{ type: "text", id: "name" }]);
});

test("Etsy projection blocks excess axes, excess combinations, ambiguous labels, fees and dependent fields", () => {
  const source = fixture();
  const group = { id: "a", label: "Extra", required: true, options: [{ id: "x", label: "X" }] };
  for (const customization of [
    { ...source.customization, optionGroups: [...(source.customization?.optionGroups ?? []), group] },
    { ...source.customization, optionGroups: [{ ...group, label: "Size" }] },
    { ...source.customization, conditionalRules: [{ dependsOn: "a" }] },
    { optionGroups: [{ ...group, options: [{ id: "x", label: "X", price: { amount: 5 } }] }] },
    { optionGroups: [{ ...group, options: [] }] },
    { optionGroups: [{ ...group, options: Array.from({length: 300}, (_, i) => ({ id: String(i), label: String(i) })) }] },
  ]) {
    assert.throws(() => prepareShopifySyncProduct({ ...source, customization: { ...customization, hasCustomization: true } }), /ETSY_PERSONALIZATION/);
  }
});

test("Etsy sync reads store limits before any mutation and does not remove Customizer on rejection", async () => {
  let writes = 0;
  const gateway = { ...createDryRunGateway(),
    async getVariantLimits() { return { maxProductOptions: 3, maxProductVariants: 100 }; },
    async createProduct() { writes++; throw new Error("must not write"); },
    async deleteProductMetafield() { writes++; return {success:true}; },
  };
  const result = await syncSingleProduct(fixture(), { gateway });
  assert.equal(result.success, false);
  assert.equal(result.productWriteNotStarted, true);
  assert.match(result.error ?? "", /288.*100/);
  assert.equal(writes, 0);
});

test("Etsy keeps verified free dropdowns in Customize when a store catalog uses all three axes", () => {
  const source = fixture();
  const projected = prepareShopifySyncProduct({ ...source, variants: [{
    inventoryTracked: false, price: "48.90", sku: "ETSY-1234567890-BLUE",
    optionValues: ["Color", "Size", "Wallet"].map((optionName, index) => ({optionName, name: ["Blue", "Medium", "No"][index]})),
  }], customization: {hasCustomization: true, optionGroups: [{
    id: "style", type: "OptionChooserComponent", label: "Letter style", required: true,
    options: [{ id: "serif", label: "Serif", price: {amount: 0} }],
  }]}});
  assert.equal(projected.variants?.length, 1);
  assert.equal(projected.customization?.optionGroups?.length, 1);
});

test("Etsy store catalogs keep independent personalization choices in the form on repeated preparation", () => {
  const source = { ...fixture(), etsyCatalogOnly: true };
  const product = prepareShopifySyncProduct(prepareShopifySyncProduct(source));
  assert.deepEqual(product.variants, source.variants);
  assert.deepEqual(product.customization, source.customization);
  assert.equal(product.etsyVariantProjection, undefined);
});

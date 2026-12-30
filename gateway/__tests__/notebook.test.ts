import assert from "node:assert/strict";
import test from "node:test";

import { applyPipelineProfile, readPipelinePolicy } from "../../scripts/pipeline-product-profile";
import { fromCustomizationNormalizerProduct, prepareShopifySyncProduct } from "../../src/modules/shopify-sync";
import { buildDefaultProfilesForStore, compileProfileVariants, storeProductProfileInputSchema } from "../product-profiles";
import { hasUnsupportedNotebookPricing, projectNotebookForm } from "../product-profiles/notebook-form";
import { profileAdjustments, profileCollections, resolvePreaureumChoice } from "../product-profiles/selling-policy";
import { applyProfileTemplate } from "../product-profiles/seo-input";

const single = "preaureum_notebook_v1";
const bundle = "preaureum_notebook_set_v1";
const bookOption = "Select Book Set Option";
const side = "Select Print Side";

test("only explicit evidence for the main notebook image can select the pen set", () => {
  const main = { imageId: "front", notebookSet: "visible", observation: "Notebook with pen inside a fitted box" };
  const secondary = { ...main, imageId: "detail" };
  const absent = { ...main, notebookSet: "absent", observation: "Blue notebook only" };
  for (const source of ["amazon", "etsy"]) {
    const decide = (key: string, evidence: unknown[]) => resolvePreaureumChoice(key, source,
      { handbagWalletOption: true }, { evidence }, ["front", "detail"]);
    assert.equal(decide(single, [main]), bundle);
    assert.equal(decide(bundle, [secondary, absent]), single);
    assert.equal(decide(bundle, [secondary]), undefined);
    assert.equal(decide(bundle, [{ ...main, observation: "  " }]), undefined);
    assert.equal(decide(single, [main, absent]), undefined);
    assert.equal(decide(single, [{ ...main, notebookSet: "uncertain" }]), undefined);
    assert.equal(decide("preaureum_bible_cover_v1", [main]), "preaureum_bible_cover_v1");
  }
});

test("fixed notebook tables survive a Shopify dry run for Amazon and Etsy without inheriting bag options", () => {
  const defaults = buildDefaultProfilesForStore("preaureum_real");
  for (const key of [single, bundle]) {
    const table = storeProductProfileInputSchema.parse(defaults.find(p => p.profileKey === key));
    const profile = { ...table, version: 1, createdAt: 1, updatedAt: 1, storeId: "preaureum_real" };
    const hasSet = key === bundle;
    const prices = hasSet ? ["25.99", "29.94", "41.99", "45.94"] : ["25.99", "29.94"];
    assert.equal(table.shopifyProductType, "Notebook");
    assert.deepEqual(table.optionOrder, hasSet ? [bookOption, side] : [side]);
    assert.deepEqual(table.variants.map(row => row.options[side]), prices.map((_, i) => i % 2 ? "Double-sided Print" : "One-sided Print"));
    if (hasSet) assert.deepEqual(table.variants.map(row => row.options[bookOption]),
      ["Notebook Only (No Box, No Pen)", "Notebook Only (No Box, No Pen)", "Notebook + Pen Set", "Notebook + Pen Set"]);
    assert.deepEqual(profileAdjustments(profile.salesPolicy, 16, 10), { priceAddition: 0, discountPercent: 0 });
    const collections = [{ title: "Notebook", handle: "notebooks" }, { title: "Bible Covers", handle: "bible-covers" },
      { title: "Christian Designs", handle: "christian" }, { title: "Wallets", handle: "wallets" }];
    assert.deepEqual(profileCollections(collections, profile.salesPolicy), [collections[0], collections[2]]);
    assert.throws(() => profileCollections(collections.slice(1), profile.salesPolicy), /PROFILE_COLLECTION_REQUIRED/);
    const uses = "<ul>\n  <li><strong>Study:</strong> Take scripture notes.</li>\n"
      + "  <li><strong>Reflection:</strong> Record daily prayers.</li>\n"
      + "  <li><strong>Gratitude:</strong> Write about faith &amp; family.</li>\n</ul>";
    const description = applyProfileTemplate("<p>Floral Notebook</p>\n\n" + uses + "\n\n<p>Closing.</p>", profile.descriptionTemplate);
    assert.ok(description.startsWith("<p>Floral Notebook</p>\n\n<p>Closing.</p>\n<h3>Product Specifications</h3>"));
    assert.equal(description.match(/<table>/g)?.length, 1);
    assert.match(description, /Sheet Size<\/th><td>5\.8″ × 8\.5″ \(14\.7 × 21\.6 cm\)/);
    assert.match(description, /Size Reference<\/th><td>Approximately A5/);
    assert.match(description, /Page Count<\/th><td>200 pages/);
    assert.match(description, /Paper Type<\/th><td>Lined paper/);
    assert.match(description, /Cover Material<\/th><td>Vegan PU Leather/);
    assert.match(description, /Bookmark<\/th><td>Built-in Ribbon Bookmark/);
    assert.match(description, /Closure<\/th><td>Elastic Band Closure/);
    assert.ok(description.includes("</table><h3>Key Features</h3>"));
    assert.ok(description.includes("<h3>Perfect For</h3>" + uses));
    assert.equal(description.match(/<ul>/g)?.length, 1);
    assert.doesNotMatch(description, /<!--|fade-resistant|marker/i);
    assert.ok(!hasSet || description.indexOf("Set Options") > description.indexOf("Perfect For"));
    const noList = applyProfileTemplate("<p>Floral Notebook</p>", profile.descriptionTemplate);
    assert.doesNotMatch(noList, /Perfect For|<!--/);
    assert.equal(applyProfileTemplate(noList, profile.descriptionTemplate), noList);
    assert.match(profile.descriptionTemplate.aiCopyRules.join(" "), /3 to 5.*Perfect For/);
    assert.match(description, /Print Options<\/th><td>One-sided or double-sided printing/);
    assert.equal(description.includes("Notebook + Pen Set"), hasSet);
    assert.equal(description.includes("Set Options"), hasSet);
    assert.equal(applyProfileTemplate(description, profile.descriptionTemplate), description);
    assert.match(profile.descriptionTemplate.aiCopyRules.join(" "), /do not repeat/i);
    assert.equal(/\bpen\b/i.test(description), hasSet);
    assert.doesNotMatch(description, /handbag|wallet|bible cover/i);
    for (const sourcePlatform of ["amazon", "etsy"]) {
      const sourceKey = sourcePlatform === "amazon" ? "amazon:B0H29XBX8F:color:blue" : "etsy:123456789";
      const variants = compileProfileVariants(profile, sourceKey).map(row => ({
        ...row, options: Object.fromEntries(Object.entries(row.options).reverse()),
      }));
      const identity = sourcePlatform === "amazon" ? { asin: "B0H29XBX8F", parentAsin: "B0H29XBX8F" }
        : { sourceProductId: "123456789", etsyCatalogOnly: true };
      const product = applyPipelineProfile({ sourcePlatform, sourceKey, ...identity,
        productProfileResolution: "pending_ai",
        ...(sourcePlatform === "amazon" ? { customizationAuditSource: { pricingGroups: [
          { id: "pack", label: "Choose Pack", options: [{ id: "p", label: "Pack 2", cost: 13 }] },
          { id: "art", label: "Choose Design", options: [{ id: "d", label: "Stars (+$3)", cost: 3 }] },
        ] } } : {}),
      }, { ...profile, variants });
      if (sourcePlatform === "amazon") {
        assert.deepEqual(product.customization?.optionGroups?.map(group => group.id), ["art"]);
        assert.equal(product.customization?.optionGroups?.[0]?.options[0].label, "Stars");
      }
      const payload = prepareShopifySyncProduct(fromCustomizationNormalizerProduct(product));
      assert.deepEqual(payload.variants?.map(v => v.price), prices);
      assert.equal(new Set(payload.variants?.map(v => v.sku)).size, prices.length);
      assert.deepEqual(payload.variants?.[0]?.optionValues?.map(o => o.optionName), profile.optionOrder);
      assert.throws(() => readPipelinePolicy({ ...product, variants: variants.slice(1) }), /PRODUCT_PROFILE_INVALID/);
      assert.throws(() => readPipelinePolicy({ ...product, variants: variants.map(() => variants[0]) }), /PRODUCT_PROFILE_INVALID/);
    }
  }
});

test("priced color groups in captured notebook forms become selectable without taking a Shopify axis", () => {
  const swatch = { url: "https://example.com/black.jpg" };
  const group = { id: "shade", label: "Choose Color", required: true, defaultOptionId: "random",
    options: ["RANDOM", "Black (+$0.99)", "Green", "Brown", "Blue", "Red", "Grey"].map((label, i) => ({
      id: i ? "c" + i : "random", label, price: { amount: i ? 0.99 : 0 }, thumbnailImage: swatch,
    })) };
  const set = { id: "set", label: "Choose Book Set Options", options: [{ id: "pen", label: "With pen", cost: 8.99 }] };
  const name = { id: "name", label: "Enter Name" };
  for (const pricing of [{ pricing: { paidOptionGroups: [set, group] } }, { pricingGroups: [group, set] }]) {
    const raw = { ...pricing, textInputs: [name], componentTypes: {
      set: "OptionChooserComponent", shade: "OptionChooserComponent", name: "TextInputComponent" },
      controlOrder: [{ type: "text", id: "name" }],
      conditionalRules: [{ dependentId: "name", matcher: { componentIdentifier: "shade", choiceIds: ["c1"] } }] };
    const before = structuredClone(raw);
    assert.equal(hasUnsupportedNotebookPricing(raw), false);
    const projected = projectNotebookForm(raw);
    const color = projected?.optionGroups?.[0];
    assert.deepEqual(color?.options.map(o => o.label), ["RANDOM", "Black", "Green", "Brown", "Blue", "Red", "Grey"]);
    assert.ok(color?.options.every(o => o.price?.amount === 0 && o.thumbnailImage?.url === swatch.url));
    assert.equal(color?.defaultOptionId, "random");
    assert.equal(color?.displayHint, "choice-grid");
    assert.deepEqual(projected?.controlOrder, [{ type: "option", id: "shade" }, { type: "text", id: "name" }]);
    assert.deepEqual(projected?.conditionalRules, raw.conditionalRules);
    assert.equal(projected?.pricing, undefined);
    assert.equal(projected?.pricingGroups, undefined);
    assert.deepEqual(projectNotebookForm(projected), projected);
    assert.deepEqual(raw, before);
  }
  for (const label of ["Choose Colour", "Select Leather Color", "Choose Design Color", "Journal Colors"]) {
    assert.equal(hasUnsupportedNotebookPricing({ pricingGroups: [{ ...group, label }] }), false);
  }
  for (const label of ["Size & Color", "Full Color Print", "Coloring book", "Gold foil"]) {
    assert.equal(hasUnsupportedNotebookPricing({ pricingGroups: [group, { ...set, label }] }), true);
  }
  assert.equal(hasUnsupportedNotebookPricing({ pricing: { paidOptionGroups: [group],
    designSelection: { choiceGroupIds: [group.id] } } }), true);
});

test("notebook personalization keeps name limits and independent colors on the purchased design only", () => {
  const name = { id: "name", label: "Enter Name / Family Name / Text", required: true, maxLength: 50 };
  const seller = { id: "seller", label: "Message to seller", required: false };
  const groups = [{ id: "book", label: "Select Book Set Option" }, { id: "print", label: "Select Print Side" }]
    .map(group => ({ ...group, options: [{ id: group.id + "-extra", label: "Extra" }] }));
  const paid = { textInputs: [name, seller], pricing: { paidOptionGroups: groups } };
  assert.equal(hasUnsupportedNotebookPricing(paid), false);
  const projected = projectNotebookForm(paid);
  assert.deepEqual(projected?.textInputs, [name]);
  assert.equal(projected?.pricing, undefined);
  assert.equal(hasUnsupportedNotebookPricing({ pricing: { paidOptionGroups: [{ label: "Gold foil" }] } }), true);
  const colors = ["Choose Journal Color", "Choose Design Color"].map((label, i) => ({
    id: "color-" + i, label, options: Array.from({ length: i ? 2 : 8 }, (_, x) => ({ id: String(x), label: "Shade " + x })),
  }));
  const form = projectNotebookForm({ ...paid, optionGroups: colors, pricing: { paidOptionGroups: [],
    designSelection: { version: 1, fixedChoices: [{ componentId: "style", optionId: "personalized", amount: 15.95 }], choiceGroupIds: [] } } });
  assert.deepEqual(form?.optionGroups, colors);
  assert.deepEqual(form?.textInputs, [name]);
  assert.equal(form?.pricing, undefined);
  assert.equal(projectNotebookForm({ textInputs: [seller] }), null);
});

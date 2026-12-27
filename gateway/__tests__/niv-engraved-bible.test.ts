import assert from "node:assert/strict";
import test from "node:test";

import { applyPipelineProfile, readPipelinePolicy } from "../../scripts/pipeline-product-profile";
import { fromCustomizationNormalizerProduct, prepareShopifySyncProduct } from "../../src/modules/shopify-sync";
import { buildDefaultProfilesForStore, compileProfileVariants, storeProductProfileInputSchema } from "../product-profiles";
import { engravedBibleHints, supportsEngravedBible } from "../product-profiles/engraved-bible-evidence";
import { hasUnsupportedEngravingPricing, projectEngravedBibleForm } from "../product-profiles/engraved-bible-form";
import { profileAdjustments, profileCollections } from "../product-profiles/selling-policy";
import { applyProfileTemplate } from "../product-profiles/seo-input";
import { buildGoogleShoppingMetafields } from "../seo-worker/google-shopping-metafields";

const axis = "Where do you want to custom?";
const choices = ["Just The Front", "Front & Back"];
const key = "preaureum_niv_engraved_bible_v1";
const side = { id: "side", label: axis, options: [
  { id: "f", label: choices[0] }, { id: "fb", label: "Front & Back (+$15)", price: { amount: 15 } },
] };
const name = { id: "name", label: "Engraved name", required: true, maxLength: 30 };
const back = { id: "back", label: "Your message", required: true, minLength: 1, maxLength: 50, ancestors: ["reverse"] };
const form = {
  textInputs: [name, back], pricing: { paidOptionGroups: [side] },
  conditionalRules: [{ ownerComponentId: "root", dependentId: "reverse",
    matcher: { componentIdentifier: "side", choiceIds: ["fb"] } }],
};

test("NIV Amazon and Etsy dry runs always sell two engraving options from the store profile", () => {
  for (const storeId of ["preaureum", "preaureum_real"]) {
    const table = storeProductProfileInputSchema.parse(buildDefaultProfilesForStore(storeId).find(p => p.profileKey === key));
    const profile = { ...table, version: 1, createdAt: 0, updatedAt: 0, storeId };
    assert.equal(table.shopifyProductType, "NIV Engraved Bible");
    assert.equal(table.salesPolicy?.categoryId, "gid://shopify/TaxonomyCategory/me-1-3");
    assert.deepEqual(profileAdjustments(table.salesPolicy, 5, 20), { priceAddition: 0, discountPercent: 0 });
    assert.equal(table.salesPolicy?.requiredCollectionHandle, "niv-engraved-bibles");
    const collections = ["Bible Covers", "Christian Designs", "NIV Engraved Bibles", "Notebook", "Handbags", "Book Cases"]
      .map(title => ({ title, handle: title.toLowerCase().replaceAll(" ", "-") }));
    assert.deepEqual(profileCollections(collections, table.salesPolicy), [collections[2], collections[1]]);
    assert.throws(() => profileCollections(collections.slice(0, 2), table.salesPolicy), /PROFILE_COLLECTION_REQUIRED/);
    const body = applyProfileTemplate("<p>Engraved floral design</p>", table.descriptionTemplate);
    assert.match(body, /Just The Front/);
    assert.match(body, /Front &amp; Back/);
    assert.doesNotMatch(body, /wallet|handbag|Bible Cover/i);
    for (const identity of [
      { sourcePlatform: "amazon", sourceKey: "amazon:B0GHYZM4F3:none:none", asin: "B0GHYZM4F3", parentAsin: "B0GHYZM4F3" },
      { sourcePlatform: "etsy", sourceKey: "etsy:123456789", sourceProductId: "123456789", etsyCatalogOnly: true },
    ]) {
      const variants = compileProfileVariants(profile, identity.sourceKey).map(row => ({ ...row }));
      const resolved = applyPipelineProfile({ ...identity, productProfileResolution: "pending_ai", customization: form },
        { ...profile, variants });
      assert.deepEqual(resolved.optionOrder, [axis]);
      assert.deepEqual(variants.map(row => row.options[axis]), choices);
      assert.equal(resolved.customization?.pricing, undefined);
      assert.equal(resolved.customization?.textInputs?.[1].required, false);
      const payload = prepareShopifySyncProduct(fromCustomizationNormalizerProduct(resolved));
      assert.deepEqual(payload.variants?.map(v => v.price), ["82.99", "102.99"]);
      assert.equal(new Set(payload.variants?.map(v => v.sku)).size, 2);
      assert.throws(() => readPipelinePolicy({ ...resolved, variants: variants.slice(1) }), /PRODUCT_PROFILE_INVALID/);
      assert.throws(() => readPipelinePolicy({ ...resolved, variants: [variants[1], variants[0]] }), /PRODUCT_PROFILE_INVALID/);
    }
    const fields = buildGoogleShoppingMetafields({ storeId, storeProfileId: "preaureum-handbags",
      title: table.displayName, categoryId: table.salesPolicy.categoryId });
    assert.deepEqual(fields.variantMetafields, []);
    assert.deepEqual(fields.productMetafields.map(field => [field.key, field.value]), [["google_product_category", "543543"]]);
  }
  assert.ok(!buildDefaultProfilesForStore("jeminise").some(p => p.profileKey === key));
});

test("NIV evidence needs a confirmed translation and engraving, not a case, journal or another translation", () => {
  const images = { typography: { visibleTexts: ["Holy Bible"] }, evidence: [{ observation: "Personalized Bible" }] };
  const listing = { sourceTitle: "Engraved New International Version Bible" };
  assert.equal(engravedBibleHints(listing).translation, "niv");
  assert.ok(supportsEngravedBible(listing, images));
  assert.ok(supportsEngravedBible({ title: "Custom Bible", productDetails: { Translation: "NIV" } }, images));
  assert.ok(supportsEngravedBible({ customization: form }, { typography: { visibleTexts: ["NIV"] } }));
  for (const title of ["Personalized Bible", "KJV Bible also fits NIV", "NIV Bible Cover", "Custom NIV Bible Study Notebook",
    "Personalized NKJV Bible", "ESV Bible", "Custom NIrV Bible"]) {
    assert.equal(supportsEngravedBible({ title }, images), false, title);
  }
  assert.equal(supportsEngravedBible(listing, { typography: { visibleTexts: ["King James Version"] } }), false);
  assert.equal(supportsEngravedBible({ title: "NIV Holy Bible" }, {}), false);
});

test("seller comparison rows cannot replace the translation stated in the title and book details", () => {
  const journal = { sourceTitle: "Customized NIV Journal Bible", bulletPoints: ["Bible Details - NIV Journaling Bible"],
    description: "NIV Journal Bible NIV Large Print Bible ESV Journal Bible KJV Bible Buying Options Buying Options" };
  assert.equal(engravedBibleHints(journal).translation, "niv");
  assert.equal(engravedBibleHints(journal).printedBook, true);
  assert.ok(supportsEngravedBible(journal, {}));
  assert.ok(!supportsEngravedBible({ ...journal, bulletPoints: ["Translation - KJV"] }, {}));
  assert.ok(!supportsEngravedBible({ sourceTitle: "Personalized Bible", description: journal.description }, {}));
  assert.ok(!supportsEngravedBible({ sourceTitle: "Engraved KJV Bible", description: "NIV edition" }, {}));
  assert.ok(!supportsEngravedBible({ sourceTitle: "NIV Bible", description: "No engraving available" }, {}));
});

test("removing the paid engraving selector frees only back-specific inputs and preserves other choices and rules", () => {
  const color = { id: "color", label: "Choose Color", options: [{ id: "black", label: "Black (+$2)", cost: 2 }] };
  const rule = { dependentId: "name", matcher: { componentIdentifier: "color", choiceIds: ["black"] } };
  const raw = { ...form, pricing: { paidOptionGroups: [side, color] }, conditionalRules: [...form.conditionalRules, rule],
    controlOrder: [{ type: "option", id: "side" }, { type: "text", id: "back" }],
    componentParent: { side: "root", reverse: "root", back: "reverse" },
    componentTypes: { side: "OptionChooserComponent", back: "TextInputComponent" }, fingerprint: "original" };
  const before = structuredClone(raw);
  assert.equal(hasUnsupportedEngravingPricing(raw), false);
  const clean = projectEngravedBibleForm(raw);
  assert.ok(clean);
  assert.equal(clean.pricing, undefined);
  assert.deepEqual(clean.textInputs?.[0], name);
  assert.equal(clean.textInputs?.[1].required, false);
  assert.equal(clean.textInputs?.[1].minLength, 0);
  assert.equal(clean.textInputs?.[1].maxLength, 50);
  assert.match(clean.textInputs?.[1].instructions ?? "", /Only applicable when Front & Back is selected/);
  assert.deepEqual(clean.optionGroups?.map(g => g.id), ["color"]);
  assert.equal(clean.optionGroups?.[0].options[0].label, "Black");
  assert.deepEqual(clean.conditionalRules, [rule]);
  assert.deepEqual(clean.componentParent, { reverse: "root", back: "reverse" });
  assert.deepEqual(clean.componentTypes, { back: "TextInputComponent", color: "OptionChooserComponent" });
  assert.deepEqual(clean.controlOrder, [{ type: "text", id: "back" }, { type: "option", id: "color" }]);
  assert.notEqual(clean.fingerprint, raw.fingerprint);
  assert.deepEqual(projectEngravedBibleForm(clean), clean);
  assert.deepEqual(raw, before);
});

test("NIV forms cover free, legacy and differently named selectors without inventing inputs or waiving unrelated fees", () => {
  for (const label of ["Select engraving side", "Where do you want to customize?", "Personalization placement"]) {
    const group = { ...side, label };
    for (const labels of [{ optionGroups: [group] }, { pricingGroups: [group] }]) {
      assert.equal(hasUnsupportedEngravingPricing(labels), false);
      const clean = projectEngravedBibleForm({ ...labels, textInputs: [name] });
      assert.deepEqual(clean?.textInputs, [name]);
      assert.equal(clean?.optionGroups?.length ?? 0, 0);
      assert.equal(clean?.pricingGroups, undefined);
    }
  }
  assert.equal(projectEngravedBibleForm({ optionGroups: [side] }), null);
  const separate = projectEngravedBibleForm({ textInputs: [name, { ...back, label: "Back engraving text" }] });
  assert.equal(separate?.textInputs?.[1].required, false);
  const extra = { id: "foil", label: "Gold Foil", options: [{ id: "y", label: "Yes", cost: 5 }] };
  assert.equal(hasUnsupportedEngravingPricing({ pricingGroups: [side, extra] }), true);
  assert.equal(hasUnsupportedEngravingPricing({ optionGroups: [extra] }), true);
  assert.throws(() => projectEngravedBibleForm({ pricingGroups: [extra] }), /NIV_ENGRAVING_OPTIONS_UNSUPPORTED/);
});

test("NIV color choices keep engraved colors, artwork, font and name without defaulting to an unengraved offer", () => {
  const color = { id: "color", label: "Choose Color", defaultOptionId: "random", options: [
    { id: "random", label: "Radom Color - No Engraved" },
    { id: "brown", label: "Brown - Engraved", cost: 15 },
    { id: "black", label: "Black - Engraved", cost: 15 },
  ] };
  const design = { id: "design", label: "Choose Design", options: [{ id: "d", label: "1" }] };
  const font = { ...design, id: "font", label: "Font Choice for Personalization" };
  const clean = projectEngravedBibleForm({ optionGroups: [color, design, font], textInputs: [name,
    { id: "note", label: "Message to seller" }] });
  assert.deepEqual(clean?.textInputs, [name]);
  assert.deepEqual(clean?.optionGroups?.slice(1), [design, font]);
  const colors = clean?.optionGroups?.[0];
  assert.deepEqual(colors?.options.map(o => o.id), ["brown", "black"]);
  assert.equal(colors?.defaultOptionId, "brown");
  assert.ok(colors?.options.every(o => o.price?.amount === 0));
});

test("an optional back engraving can be a yes/no selector, with shared and back-only branches", () => {
  const selector = { id: "extra", label: "Add engraving on the back?", options: [
    { id: "no", label: "No" }, { id: "yes", label: "Yes", cost: 25 },
  ] };
  const show = (dependentId: string, option: string) => ({ dependentId,
    matcher: { componentIdentifier: "extra", choiceIds: [option] } });
  const clean = projectEngravedBibleForm({
    textInputs: [name, { id: "back", label: "Additional text", required: true }],
    pricing: { paidOptionGroups: [selector] },
    conditionalRules: [show("name", "yes"), show("name", "no"), show("back", "yes")],
  });
  assert.deepEqual(clean?.textInputs?.[0], name);
  assert.equal(clean?.textInputs?.[1].required, false);
  assert.deepEqual(clean?.conditionalRules, []);
  assert.equal(hasUnsupportedEngravingPricing({ pricingGroups: [{ ...selector, label: "Add a gift box?" }] }), true);
  assert.equal(hasUnsupportedEngravingPricing({ pricingGroups: [{ ...side, options: [
    ...side.options, { id: "box", label: "Gift Box", cost: 20 }] }] }), true);
});

test("a retained color and a choice in another group may share the removed color's option ID", () => {
  const colors = { id: "color", label: "Choose Color", options: [
    { id: "0", label: "No Engraving" }, { id: "1", label: "Black" },
  ] };
  const design = { id: "design", label: "Design", options: [{ id: "0", label: "Cross" }] };
  const other = { dependentId: "name", matcher: { componentIdentifier: "design", choiceIds: ["0"] } };
  const rule = { dependentId: "name", matcher: { componentIdentifier: "color", choiceIds: ["0", "1"] } };
  const clean = projectEngravedBibleForm({ textInputs: [name], optionGroups: [colors, design], conditionalRules: [other, rule] });
  assert.deepEqual(clean?.conditionalRules, [other, { ...rule, matcher: { ...rule.matcher, choiceIds: ["1"] } }]);
});

test("removing the engraving selector preserves a color rule that reuses an engraving choice ID", () => {
  const colors = { id: "color", label: "Choose Color", options: [
    { id: "f", label: "Brown" }, { id: "black", label: "Black" },
  ] };
  const rule = { dependentId: "name", matcher: { componentIdentifier: "color", choiceIds: ["f"] } };
  const clean = projectEngravedBibleForm({ ...form, optionGroups: [colors], conditionalRules: [...form.conditionalRules, rule] });
  assert.deepEqual(clean?.conditionalRules, [rule]);
});

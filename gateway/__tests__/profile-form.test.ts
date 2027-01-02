import assert from "node:assert/strict";
import test from "node:test";

import { applyPipelineProfile } from "../../scripts/pipeline-product-profile";
import { fromCustomizationNormalizerProduct, prepareShopifySyncProduct } from "../../src/modules/shopify-sync";
import { buildDefaultProfilesForStore, compileProfileVariants, storeProductProfileInputSchema } from "../product-profiles";
import { normalizeProfileForm } from "../product-profiles/profile-form";
import { NOTEBOOK_KEY, NOTEBOOK_SET_KEY, COVER_KEY, BAG_KEY } from "../product-profiles/store-presets";

function group(id: string, label: string, labels: string[]) {
  return { id, label, options: labels.map((label, i) => ({ id: String(i), label, cost: i * 5 })) };
}
const name = { id: "name", label: "Your name" };
function rule(from: string, to: string) {
  return { dependentId: to, matcher: { componentIdentifier: from, choiceIds: ["1"] } };
}
const color = group("color", "Please choose a color:", ['Bamboo (Small: 5.25" x 8.25)', "Rawhide (+$5)"]);
const design = group("design", "Please choose a design:", ["Love Letter 1", "Love Letter 2 (+$5)"]);

for (const storeId of ["preaureum_real", "jeminise-real", "chillgen-real", "capozen"]) {
  test(storeId + " uses each priced profile's own axes and prices in the Shopify payload", () => {
    const sourceKey = "amazon:B000000001:none:none";
    const tables = buildDefaultProfilesForStore(storeId).filter(table => table.variants.length > 0);
    assert.ok(tables.length);
    for (const table of tables) {
      const profile = { ...storeProductProfileInputSchema.parse(table), version: 1, createdAt: 1, updatedAt: 1, storeId };
      const variants = compileProfileVariants(profile, sourceKey).map(variant => ({ ...variant }));
      const sales = profile.optionOrder.map((label, i) => group("axis-" + i, label,
        [...new Set(variants.map(variant => variant.options[label]))]));
      const product = applyPipelineProfile({
        sourcePlatform: "amazon", sourceKey, asin: "B000000001", parentAsin: "B000000001", preset: profile.profileKey,
        customization: { textInputs: [name], pricing: { paidOptionGroups: [...sales, design, group("wrap", "Gift Wrap", ["No", "Yes"])] } },
      }, { ...profile, variants });
      assert.deepEqual(product.customization?.optionGroups?.map(g => g.id), ["design"], profile.profileKey);
      assert.equal(product.customization?.optionGroups?.[0]?.options[1]?.price?.amount, 0);
      assert.deepEqual(product.customization?.textInputs, [name]);
      const payload = prepareShopifySyncProduct(fromCustomizationNormalizerProduct(product));
      assert.deepEqual(payload.variants?.map(row => Number(row.price)), variants.map(row => row.price.amount), profile.profileKey);
    }
  });
}

test("format and bundle choices belong to the store even when the seller labels them like a product", () => {
  const formats = ["Printed Spiral Notebook", "Leather Notebook", "Leather Full Gift Set"];
  for (const [label, options] of [["Notebook", formats], ["Choose your journal type", ["Leather Journal", "Journal + Pen Set"]],
    ["Select Option", ["Handbag Only", "Handbag + Wallet"]]] as const) {
    const offer = group("offer", label, [...options]);
    const raw = { textInputs: [name], optionGroups: [color], pricing: { paidOptionGroups: [offer] } };
    const clean = normalizeProfileForm(raw, { profileKey: "future_profile", roles: [{ id: "offer", role: "personalization" }] });
    assert.deepEqual(clean?.optionGroups?.map(g => g.id), ["color"]);
    assert.deepEqual(clean?.textInputs, [name]);
    assert.equal(clean?.pricing, undefined);
  }
  const designs = group("art", "Choose Design", formats);
  assert.equal(normalizeProfileForm({ pricingGroups: [designs] }, { profileKey: NOTEBOOK_KEY })?.optionGroups?.[0].id, "art");
  assert.throws(() => normalizeProfileForm({ pricingGroups: [group("x", "Notebook", ["Leather Notebook", "Gold Foil"])] },
    { profileKey: NOTEBOOK_KEY }), /PROFILE_PERSONALIZATION_CONFLICT/);
});

test("journal colors are independent of Amazon dimensions and design still controls the name", () => {
  const raw = {
    componentTypes: { design: "OptionChooserComponent", name: "TextComponent" },
    controlOrder: [{ id: "name", type: "text" }],
    textInputs: [name], pricingGroups: [color, design, group("size", "Please choose your Journal size:", ["Small", "Large"])],
    conditionalRules: [rule("color", "size"), rule("design", "name")],
  };
  const before = structuredClone(raw);
  const profile = { profileKey: NOTEBOOK_KEY };
  const form = normalizeProfileForm(raw, profile);
  assert.deepEqual(form?.optionGroups?.map(g => g.options.map(o => o.label)), [["Bamboo", "Rawhide"], ["Love Letter 1", "Love Letter 2"]]);
  assert.deepEqual(form?.conditionalRules, [rule("design", "name")]);
  assert.equal(form?.optionGroups?.[1]?.options[1]?.price?.amount, 0);
  assert.ok(Array.isArray(form?.controlOrder) && form.controlOrder[0]?.id === "design");
  assert.deepEqual(normalizeProfileForm(form, profile), form);
  assert.deepEqual(raw, before);
});

test("set, packs and greeting cards never become customization fields, colors remain available", () => {
  const form = normalizeProfileForm({ textInputs: [name], optionGroups: [color], pricingGroups: [
    group("opt", "Your Option", ["Only Book", "With Set Gift Box And Pen"]),
    group("pack", "Choose Pack 2", ["Pack 1", "Pack 2"]),
    group("card", "WOULD YOU LIKE TO ADD CHRISTMAS GREETING CARD", ["No thanks", "Merry Christmas"]),
  ], conditionalRules: [rule("opt", "pack"), rule("pack", "color")] }, { profileKey: NOTEBOOK_SET_KEY });
  assert.deepEqual(form?.optionGroups?.map(g => g.id), ["color"]);
  assert.deepEqual(form?.conditionalRules, []);
  assert.deepEqual(form?.textInputs, [name]);
});

for (const profileKey of [COVER_KEY, BAG_KEY, "chillgen_rug", "jeminise_blanket", "future_profile"]) {
  test(profileKey + " delegates sales options to the profile and keeps priced personalization", () => {
    const form = normalizeProfileForm({ textInputs: [name], pricingGroups: [
      group("cut", "Choose Cut", ["Round", "Square"]), group("font", "Font Size", ["Small", "Large"]),
      group("members", "Number of Members", ["1", "2"]), design,
    ], conditionalRules: [rule("members", "name")] }, { profileKey, optionOrder: ["Cut"] });
    assert.deepEqual(form?.optionGroups?.map(g => g.id), ["font", "members", "design"]);
    assert.deepEqual(form?.conditionalRules, [rule("members", "name")]);
    assert.equal(form?.pricingGroups, undefined);
  });
}

test("independent personalization survives fixed offer projection and shared physical axes", () => {
  const form = normalizeProfileForm({ textInputs: [name], optionGroups: [
    group("backing", "Mat Backing", ["Foam", "Rubber"]), group("font", "Font Style", ["A", "B"]),
    group("shape", "Shape", ["Round", "Rectangular"]),
  ], pricing: { designSelection: { version: 1, fixedChoices: [{ componentId: "style", optionId: "full", amount: 20 }], choiceGroupIds: [] } } },
  { profileKey: "chillgen_doormat" });
  assert.deepEqual(form?.optionGroups?.map(g => g.id), ["font"]);
  assert.deepEqual(form?.textInputs, [name]);
  assert.equal(form?.pricing, undefined);
});

test("photo services stay out of the form and nested required inputs cannot lose a variant dependency", () => {
  const service = group("beautify", "Image Beautification Options", ["Raw Image", "Advanced"]);
  const form = { imageInputs: [{ id: "photo" }], pricingGroups: [service] };
  const profile = { profileKey: "jeminise_blanket" };
  const clean = normalizeProfileForm(form, profile);
  assert.deepEqual(clean?.imageInputs, form.imageInputs);
  assert.deepEqual(clean?.optionGroups, []);
  assert.throws(() => normalizeProfileForm({ ...form, pricingGroups: [
    { ...service, options: service.options.slice(1) }] }, profile), /PROFILE_PERSONALIZATION_CONFLICT/);
  assert.throws(() => normalizeProfileForm({ textInputs: [name], componentParent: { name: "nested", nested: "panel" },
    conditionalRules: [rule("size", "panel")], pricingGroups: [group("size", "Size", ["S", "L"])] },
  profile), /PROFILE_PERSONALIZATION_CONFLICT/);
});

test("reject lost required branches and unsupported upgrades, allow evidenced roles for unknown selectors", () => {
  const profile = { profileKey: COVER_KEY };
  assert.throws(() => normalizeProfileForm({ textInputs: [{ ...name, required: true }], conditionalRules: [rule("size", "name")],
    pricingGroups: [group("size", "Size", ["Small", "Large"])] }, profile), /PROFILE_PERSONALIZATION_CONFLICT/);
  assert.throws(() => normalizeProfileForm({ textInputs: [name], componentParent: { name: "size" },
    pricingGroups: [group("size", "Size", ["Small", "Large"])] }, profile), /PROFILE_PERSONALIZATION_CONFLICT/);
  const roles = [{ id: "x", role: "personalization" as const }];
  assert.throws(() => normalizeProfileForm({ pricingGroups: [group("x", "Gold foil", ["Yes", "No"])] },
    { ...profile, roles }), /PROFILE_PERSONALIZATION_CONFLICT/);
  const raw = { pricingGroups: [group("x", "Pick yours", ["A", "B"])] };
  assert.throws(() => normalizeProfileForm(raw, profile), /PROFILE_PERSONALIZATION_CONFLICT/);
  assert.equal(normalizeProfileForm(raw, { ...profile, roles })?.optionGroups?.[0]?.id, "x");
});

test("equivalent size copies collapse within a design while preserving the upload, placement and design rule", () => {
  const sizes = group("size", "Mat Sizes", ["16x24", "20x32"]);
  const form = { pricingGroups: [sizes, design], imageInputs: sizes.options.map(({ id, label }) => ({
    id: "photo"+id, label: "Picture for "+label+" in Mat", placementId: "p"+id, ancestors: ["panel"], required: true,
  })), placements: [{ id: "p0" }, { id: "p1" }], controlOrder: [{ id: "photo0" }, { id: "photo1" }],
  conditionalRules: [rule("design", "panel"), ...sizes.options.map(({ id }) => ({
    dependentId: "photo"+id, matcher: { matcherType: "ChoiceMatcher", componentIdentifier: "size", choiceIds: [id] },
  }))] };
  const profile = { profileKey: "future", reviewedSizes: true };
  const checked = normalizeProfileForm(form, profile);
  assert.deepEqual(checked?.imageInputs, [{ ...form.imageInputs[0], label: "Picture" }]);
  assert.deepEqual(checked?.placements, [{ id: "p0" }]);
  assert.deepEqual(checked?.conditionalRules, [rule("design", "panel")]);
  assert.deepEqual(normalizeProfileForm(checked, profile), checked);
  form.imageInputs[1].label = "Back photo";
  assert.throws(() => normalizeProfileForm(form, profile), /PROFILE_PERSONALIZATION_CONFLICT/);
});

test("a future physical selector can release a shared name while an optional seller branch can be dropped", () => {
  const offer = group("offer", "Choose yours", ["A", "B"]);
  const extra = { ...group("extra", "Bonus Design", ["None", "Include"]), required: false };
  const form = { pricingGroups: [offer, extra], textInputs: [name, { id: "extraNote", label: "Related message" }],
    conditionalRules: [
      { dependentId: "name", matcher: { matcherType: "ChoiceMatcher", componentIdentifier: "offer", choiceIds: ["0", "1"] } },
      { dependentId: "extraNote", matcher: { matcherType: "ChoiceMatcher", componentIdentifier: "extra", choiceIds: ["1"] } },
    ] };
  const checked = normalizeProfileForm(form, { profileKey: "future", reviewedSizes: true,
    roles: [{ id: "offer", role: "store_option" }, { id: "extra", role: "service" }] });
  assert.deepEqual(checked?.textInputs, [name]);
  assert.deepEqual(checked?.conditionalRules, []);
});

test("a seller branch cannot discard a photo shared with a main design", () => {
  const addon = { ...group("addon", "Choose a Back Design", ["None", "Your Photo"]), required: false };
  const condition = (id: string) => ({ dependentId: "upload",
    matcher: { matcherType: "ChoiceMatcher", componentIdentifier: id, choiceIds: ["1"] } });
  assert.throws(() => normalizeProfileForm({
    pricingGroups: [addon, design], imageInputs: [{ id: "upload", required: true }],
    conditionalRules: [condition("addon"), condition("design")],
  }, { profileKey: "throw-blanket" }), /PROFILE_PERSONALIZATION_CONFLICT/);
});

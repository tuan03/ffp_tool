import assert from "node:assert/strict";
import test from "node:test";

import { JEMINISE_BEDDING_PROFILE } from "../../src/modules/seo-content";
import { buildJeminiseSeedProfiles, compileProfileVariants } from "../product-profiles";
import { applyProfileTemplate, buildProfileSeoInput, readFinalizationProfile } from "../product-profiles/seo-input";

function createProfile(profileKey: string) {
  const source = buildJeminiseSeedProfiles().find(profile => profile.profileKey === profileKey);
  assert.ok(source);
  const profile = { ...source, storeId: "jeminise", createdAt: 1, updatedAt: 1, version: 3 };
  return { ...profile, variants: compileProfileVariants(profile, "amazon:example") };
}

test("a saved store snapshot cannot override the selected Duvet profile or change its copy rules", () => {
  const profile = createProfile("duvet-cover-set");
  const input = {
    images: [], niche: "Bedding", storeProfile: {
      ...JEMINISE_BEDDING_PROFILE,
      contentRules: ["Sell three formats"],
      catalogPolicies: [],
      productDescriptionPolicy: { mode: "visual-design-only" as const, excludedTopics: ["formats"] },
      productTitleIdentityPolicies: [],
    },
  };
  const scoped = buildProfileSeoInput(input, profile);
  assert.equal(scoped.niche, "Duvet Cover Set");
  assert.equal(scoped.storeProfile.niche, scoped.niche);
  assert.equal(scoped.storeProfile.catalogPolicies, undefined);
  assert.equal(scoped.storeProfile.productDescriptionPolicy, undefined);
  assert.equal(scoped.storeProfile.productTitleIdentityPolicies, undefined);
  assert.deepEqual(scoped.storeProfile.contentRules, profile.descriptionTemplate.aiCopyRules);
  assert.deepEqual(input.storeProfile.contentRules, ["Sell three formats"]);
  assert.equal(profile.variants.length, 12);
});

test("only the server's matching profile and version can supply the template and variants", () => {
  const profile = createProfile("duvet-cover-set");
  const research = { engineMeta: { resolvedProductProfile: profile } };
  const submission = { productProfile: profile };
  const read = (saved: unknown, sent: unknown) => readFinalizationProfile({ storeId: "jeminise", research: saved, submission: sent });
  const resolved = read(research, submission);
  assert.deepEqual(resolved.variants, profile.variants);
  assert.deepEqual(resolved.optionOrder, profile.optionOrder);
  assert.equal(resolved.shopifyProductType, profile.shopifyProductType);
  assert.throws(() => read({}, submission), /PRODUCT_PROFILE_REQUIRED/);
  assert.throws(() => read(research, {}), /PRODUCT_PROFILE_REQUIRED/);
  for (const change of [{ version: 4 }, { storeId: "other" }, { variants: [] }, { shopifyProductType: "Quilt Set" }]) {
    assert.throws(() => read(research, { productProfile: { ...profile, ...change } }), /PRODUCT_PROFILE_INVALID/);
  }
  assert.throws(() => readFinalizationProfile({ storeId: "other", research, submission }), /PRODUCT_PROFILE_INVALID/);
  const wrong = { ...profile, version: 4 };
  assert.throws(() => read({ engineMeta: { resolvedProductProfile: wrong } }, { productProfile: wrong }), /PRODUCT_PROFILE_INVALID/);
});

test("the exact configured prefix and suffix surround the AI design once, including empty templates", () => {
  const body = "<p>Blue floral artwork.</p>";
  for (const source of buildJeminiseSeedProfiles()) {
    const template = source.descriptionTemplate;
    const html = applyProfileTemplate(body, template);
    assert.equal(html, [template.prefixHtml.trim(), body, template.suffixHtml.trim()].filter(Boolean).join("\n"));
    assert.equal(applyProfileTemplate(html, template), html);
    assert.doesNotMatch(html, /Available in 3 Bedding Styles/);
  }
});

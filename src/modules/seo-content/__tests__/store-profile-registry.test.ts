import assert from "node:assert/strict";
import test from "node:test";

import {
  CAPOZEN_RUG_PROFILE,
  JEMINISE_BEDDING_PROFILE,
  PREAUREUM_HANDBAG_PROFILE,
  listSeoStoreProfiles,
  normalizeDomain,
  resolveStoreProfile,
} from "../internal/store-profiles";
import { projectStoreContentProfile } from "../internal/store-profiles/types";

test("normalizeDomain strips protocols, www, paths, queries, and ports", () => {
  assert.equal(normalizeDomain("https://www.jeminise.com:443/products/x?q=1"), "jeminise.com");
});

test("registry resolves Jeminise before the semantic contract is built", () => {
  assert.equal(resolveStoreProfile({ storeId: "jeminise" }), JEMINISE_BEDDING_PROFILE);
  assert.equal(resolveStoreProfile({ siteDomain: "b6-theme-test.myshopify.com" }), JEMINISE_BEDDING_PROFILE);
  assert.equal(resolveStoreProfile({ siteDomain: "unknown.example" }), undefined);
});

test("registry resolves the Capozen rug profile by store ID and Shopify domain", () => {
  assert.equal(resolveStoreProfile({ storeId: "capozen" }), CAPOZEN_RUG_PROFILE);
  assert.equal(resolveStoreProfile({ siteDomain: "capozen.myshopify.com" }), CAPOZEN_RUG_PROFILE);
  assert.equal(CAPOZEN_RUG_PROFILE.niche, "Rugs & Doormats");
  assert.equal(CAPOZEN_RUG_PROFILE.catalogPolicies, undefined);
});

test("registry resolves the Preaureum handbag profile by store ID and Shopify domain", () => {
  assert.equal(resolveStoreProfile({ storeId: "preaureum" }), PREAUREUM_HANDBAG_PROFILE);
  const developmentProfile = resolveStoreProfile({
    storeId: "preaureum_dev",
    siteDomain: "leatherbag-3anqqbf8.myshopify.com",
  });
  assert.equal(developmentProfile?.profileId, PREAUREUM_HANDBAG_PROFILE.profileId);
  assert.equal(developmentProfile?.profileVersion, PREAUREUM_HANDBAG_PROFILE.profileVersion);
  assert.equal(developmentProfile?.storeId, "preaureum_dev");
  assert.equal(PREAUREUM_HANDBAG_PROFILE.storeId, "preaureum");
  assert.equal(
    resolveStoreProfile({ siteDomain: "leatherbag-3anqqbf8.myshopify.com" }),
    PREAUREUM_HANDBAG_PROFILE,
  );
  assert.equal(PREAUREUM_HANDBAG_PROFILE.niche, "Personalized Handbags");
  assert.equal(PREAUREUM_HANDBAG_PROFILE.profileVersion, "2.4.0");
  assert.equal(PREAUREUM_HANDBAG_PROFILE.productDescriptionPolicy?.mode, "visual-design-only");
  assert.equal(PREAUREUM_HANDBAG_PROFILE.catalogPolicies, undefined);
});

test("registry exposes safe profile choices and scopes an explicit profile to any runtime store", () => {
  assert.deepEqual(
    listSeoStoreProfiles().map(({ profileId }) => profileId),
    ["capozen-rugs", "jeminise-bedding", "preaureum-handbags"],
  );
  const profile = resolveStoreProfile({ profileId: "preaureum-handbags", storeId: "future-store" });
  assert.equal(profile?.profileId, "preaureum-handbags");
  assert.equal(profile?.storeId, "future-store");
  assert.equal(resolveStoreProfile({ profileId: "missing-profile", storeId: "future-store" }), undefined);
});

test("Jeminise store defaults do not define product offerings or override product profiles", () => {
  assert.equal(JEMINISE_BEDDING_PROFILE.catalogPolicies, undefined);
  assert.equal(JEMINISE_BEDDING_PROFILE.productTitleIdentityPolicies, undefined);
  assert.equal(JEMINISE_BEDDING_PROFILE.productDescriptionPolicy, undefined);
  assert.doesNotMatch(JSON.stringify(JEMINISE_BEDDING_PROFILE), /three-style|comforter|quilt|duvet cover/i);
  const facts = projectStoreContentProfile(JEMINISE_BEDDING_PROFILE, "duvet cover set", "Bedding", 0.95);
  assert.equal(facts.titleIdentity?.preferredTerm, "Duvet Cover Set");
});

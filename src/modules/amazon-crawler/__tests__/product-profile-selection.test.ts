import assert from "node:assert/strict";
import test from "node:test";

import { resolveCrawlProfiles } from "../ui/product-profile-selection";

test("only enabled store profiles with sellable choices can start a profile-based crawl", () => {
  const ready = { isActive: true, displayName: "Duvet Cover", shopifyProductType: "Duvet Cover Set", variants: [{}] };
  const disabled = { ...ready, isActive: false };
  const empty = { ...ready, variants: [] };
  assert.deepEqual(resolveCrawlProfiles([empty, disabled]), []);
  assert.deepEqual(resolveCrawlProfiles([empty, ready, disabled]), [
    { displayName: ready.displayName, shopifyProductType: ready.shopifyProductType },
  ]);
  assert.throws(() => resolveCrawlProfiles([{}]), /hồ sơ/i);
  assert.throws(() => resolveCrawlProfiles(null), /hồ sơ/i);
});

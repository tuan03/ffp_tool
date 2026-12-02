import assert from "node:assert/strict";
import test from "node:test";

import { removeTechnicalProductTags } from "../product-tags";

test("technical source tags are removed without altering discovery or collection tags", () => {
  const tags = ["asin:B0ABC", " FFP-SOURCE:etsy:123 ", "ASIN :B0DEF", "cat quilt", "Cats", "operator-review"];
  assert.deepEqual(removeTechnicalProductTags(tags), ["cat quilt", "Cats", "operator-review"]);
  assert.equal(tags.length, 6);
});

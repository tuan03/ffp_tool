import assert from "node:assert/strict";
import test from "node:test";

import { amazonProductUrl, productAsin } from "../amazon-product-link";

test("product links use the design representative even if the canonical URL is the family", () => {
  const product = {
    parentAsin: "B0PARENT01", asin: " b0child002 ",
    splitContext: { sourceAsins: ["B0CHILD001", "B0CHILD002"] },
  };
  assert.equal(amazonProductUrl(productAsin(product)), "https://www.amazon.com/dp/B0CHILD002");
  assert.equal(productAsin({ ...product, asin: product.parentAsin }), "B0CHILD001");
  assert.equal(productAsin({ ...product, sourcePlatform: "etsy" }), "");
  assert.equal(amazonProductUrl("not-an-asin"), undefined);
});

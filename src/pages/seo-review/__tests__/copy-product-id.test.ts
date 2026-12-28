import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CopyProductId, shopifyProductIds } from "../CopyProductId";

test("Shopify IDs retain all digits and selection order across pages", () => {
  const first = "gid://shopify/Product/98765432101234567";
  assert.equal(shopifyProductIds([first, "29", first, "gid://shopify/Product/12"]), "98765432101234567\n29\n12");
});

test("copy never silently drops malformed or non-product IDs", () => {
  assert.equal(shopifyProductIds(["12", "gid://shopify/ProductVariant/15"]), "");
  assert.equal(shopifyProductIds(["B0H2B1378K"]), "");
  assert.equal(shopifyProductIds([]), "");
});

test("single product, selection and source ASIN have distinct accessible copy actions", () => {
  const single = renderToStaticMarkup(createElement(CopyProductId, { gid: "gid://shopify/Product/555" }));
  assert.match(single, /aria-label="Sao chép ID Shopify 555"/);
  assert.doesNotMatch(single, /gid:\/\//);
  const bulk = renderToStaticMarkup(createElement(CopyProductId, { gids: ["555", "556"] }));
  assert.match(bulk, /Sao chép ID Shopify/);
  const source = renderToStaticMarkup(createElement(CopyProductId, { asin: "B0H2B1378K" }));
  assert.match(source, /aria-label="Sao chép ASIN B0H2B1378K"/);
});

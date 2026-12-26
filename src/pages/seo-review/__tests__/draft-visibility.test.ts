import assert from "node:assert/strict";
import test from "node:test";

import { selectDraftScope } from "../draft-visibility";

const catalog = [
  { gid: "one", status: "passed" },
  { gid: "two", status: "waiting" },
  { gid: "three", status: "stale" },
  { gid: "four", status: "excluded" },
];
const shopify = new Map([
  ["one", { status: "ACTIVE" }],
  ["two", { status: "DRAFT" }],
  ["three", { status: "DELETED" }],
  ["four", { status: "ARCHIVED" }],
]);

test("no local audit row or action target appears before the first Shopify snapshot", () => {
  for (const filter of ["draft", "waiting", "passed", "issues", "stale", "excluded"]) {
    const scope = selectDraftScope({ catalog, filter, shopify: undefined, hasShopifyError: false });
    assert.equal(scope.phase, "checking");
    assert.deepEqual(scope.rows, []);
    assert.deepEqual(scope.drafts, []);
  }
});

test("a verified store with no drafts has no temporary or stale products to show", () => {
  const products = new Map(shopify);
  products.set("two", { status: "ACTIVE" });
  const scope = selectDraftScope({ catalog, filter: "draft", shopify: products, hasShopifyError: false });
  assert.equal(scope.phase, "ready");
  assert.deepEqual(scope.rows, []);
  assert.deepEqual(scope.drafts, []);
  assert.equal(selectDraftScope({ catalog: [], filter: "draft", shopify: undefined, hasShopifyError: false }).phase, "ready");
});

test("counts and draft tabs use the same verified rows, keeping history accessible explicitly", () => {
  const input = { catalog, shopify, hasShopifyError: false };
  const scope = selectDraftScope({ ...input, filter: "draft" });
  assert.deepEqual(scope.drafts, [catalog[1]]);
  assert.deepEqual(scope.rows, scope.drafts);
  assert.deepEqual(selectDraftScope({ ...input, filter: "excluded" }).rows, [catalog[0], catalog[2], catalog[3]]);
  assert.deepEqual(selectDraftScope({ ...input, filter: "all", shopify: undefined }).rows, catalog);
  assert.deepEqual(selectDraftScope({ ...input, filter: "draft", shopify: new Map() }).rows, []);
});

test("a failed first fetch is not an empty store and a failed refresh keeps the previous verified rows", () => {
  const input = { catalog, filter: "draft", hasShopifyError: true };
  const failed = selectDraftScope({ ...input, shopify: undefined });
  assert.equal(failed.phase, "unavailable");
  assert.deepEqual(failed.rows, []);
  const previous = selectDraftScope({ ...input, shopify });
  assert.equal(previous.phase, "ready");
  assert.deepEqual(previous.rows, [catalog[1]]);
});

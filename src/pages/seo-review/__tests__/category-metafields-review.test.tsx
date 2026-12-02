import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { CategoryMetafieldsReview } from "../components/CategoryMetafieldsReview";

test("category Review displays readable choices and preserves unverified existing values", () => {
  const markup = renderToStaticMarkup(<CategoryMetafieldsReview categoryName="Apparel & Accessories > Clothing" reason="Category selected from garment photos" review={{ categoryId: "category-1", fields: [
    { id: "color", name: "Color", active: true, currentValue: '["black"]', proposedValue: '["orange"]', decision: "set",
      reason: "Orange motif in photo", imageIds: ["front"], variantIds: [], choices: [{ value: "black", label: "Black" }, { value: "orange", label: "Orange" }] },
    { id: "fabric", name: "Fabric", active: false, currentValue: "Cotton", proposedValue: null, decision: "missing",
      reason: "No reliable material evidence", imageIds: [], variantIds: [], choices: [] },
  ] }} />);
  assert.match(markup, /Black/);
  assert.match(markup, /Orange/);
  assert.match(markup, /Cotton/);
  assert.match(markup, /giữ dữ liệu cũ/);
  assert.match(markup, /Chưa kích hoạt/);
  assert.match(markup, /No reliable material evidence/);
  assert.match(markup, /Category selected from garment photos/);
  assert.match(markup, /Apparel/);
});

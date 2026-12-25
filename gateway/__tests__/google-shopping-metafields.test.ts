import assert from "node:assert/strict";
import test from "node:test";

import {
  buildGoogleShoppingMetafields,
  mergeMetafieldWrites,
} from "../seo-worker/google-shopping-metafields";
import { categoryMetafieldContextHash } from "../seo-worker/category-metafields";
import type { CategoryMetafieldReview } from "../seo-worker/category-metafields";

function makeReview(overrides?: Partial<CategoryMetafieldReview["fields"][number]>[]): CategoryMetafieldReview {
  const baseFields = [
    {
      id: "shopify.age-group",
      name: "Age group",
      namespace: "shopify",
      key: "age-group",
      type: "list.metaobject_reference",
      active: true,
      currentValue: null,
      choices: [
        { value: "gid://shopify/Metaobject/100", label: "Adults" },
        { value: "gid://shopify/Metaobject/101", label: "Kids" },
      ],
      validations: [],
      decision: "set" as const,
      values: ["gid://shopify/Metaobject/100"],
      imageIds: ["img-0"],
      variantIds: [],
      reason: "Adult handbag",
      proposedValue: '["gid://shopify/Metaobject/100"]',
    },
    {
      id: "shopify.target-gender",
      name: "Target gender",
      namespace: "shopify",
      key: "target-gender",
      type: "list.metaobject_reference",
      active: true,
      currentValue: null,
      choices: [
        { value: "gid://shopify/Metaobject/200", label: "Female" },
        { value: "gid://shopify/Metaobject/201", label: "Unisex" },
      ],
      validations: [],
      decision: "set" as const,
      values: ["gid://shopify/Metaobject/200"],
      imageIds: ["img-0"],
      variantIds: [],
      reason: "Women's handbag",
      proposedValue: '["gid://shopify/Metaobject/200"]',
    },
    {
      id: "shopify.color-pattern",
      name: "Color",
      namespace: "shopify",
      key: "color-pattern",
      type: "list.metaobject_reference",
      active: true,
      currentValue: null,
      choices: [
        { value: "gid://shopify/Metaobject/300", label: "Brown" },
        { value: "gid://shopify/Metaobject/301", label: "Beige" },
        { value: "gid://shopify/Metaobject/302", label: "Gold" },
        { value: "gid://shopify/Metaobject/303", label: "Red" },
      ],
      validations: [],
      decision: "set" as const,
      values: ["gid://shopify/Metaobject/300", "gid://shopify/Metaobject/301"],
      imageIds: ["img-0"],
      variantIds: [],
      reason: "Brown and beige gingerbread motif",
      proposedValue: '["gid://shopify/Metaobject/300","gid://shopify/Metaobject/301"]',
    },
  ];
  const fields = baseFields.map((field, index) => ({
    ...field,
    ...(overrides?.[index] ?? {}),
  }));
  const base = {
    version: 1 as const,
    storeId: "preaureum_real",
    categoryId: "gid://shopify/TaxonomyCategory/aa-5-4-16",
    fields,
  };
  return { ...base, sourceHash: categoryMetafieldContextHash(base) };
}

test("buildGoogleShoppingMetafields skips non-apparel stores and categories", () => {
  const plan = buildGoogleShoppingMetafields({
    categoryId: "gid://shopify/TaxonomyCategory/hg-11-1",
    storeProfileId: "jeminise-bedding",
    storeId: "jeminise-real",
    title: "Floral Fleece Throw Blanket",
  });
  assert.deepEqual(plan, {
    productMetafields: [],
    variantMetafields: [],
    fallbackCategoryMetafields: [],
  });
});

test("buildGoogleShoppingMetafields maps AI-selected category metafields into mm-google-shopping writes", () => {
  const review = makeReview();
  const plan = buildGoogleShoppingMetafields({
    categoryId: "gid://shopify/TaxonomyCategory/aa-5-4-16",
    categoryMetafields: review,
    storeProfileId: "preaureum-handbags",
    storeId: "preaureum_real",
    title: "Christmas Gingerbread House Caramel Drip Handbag",
  });

  assert.deepEqual(plan.variantMetafields, [
    { namespace: "mm-google-shopping", key: "age_group", type: "single_line_text_field", value: "adult" },
    { namespace: "mm-google-shopping", key: "gender", type: "single_line_text_field", value: "female" },
    { namespace: "mm-google-shopping", key: "condition", type: "single_line_text_field", value: "new" },
    { namespace: "mm-google-shopping", key: "color", type: "single_line_text_field", value: "Brown/Beige" },
  ]);
  assert.deepEqual(plan.productMetafields, [
    { namespace: "mm-google-shopping", key: "color", type: "single_line_text_field", value: "Brown/Beige" },
  ]);
  assert.deepEqual(plan.fallbackCategoryMetafields, []);
});

test("buildGoogleShoppingMetafields falls back to adult/female defaults for preaureum handbags without false-triggering on Baby Dragon", () => {
  const review = makeReview([
    { decision: "missing", values: [], proposedValue: null },
    { decision: "missing", values: [], proposedValue: null },
    { decision: "missing", values: [], proposedValue: null },
  ]);
  const plan = buildGoogleShoppingMetafields({
    categoryId: "gid://shopify/TaxonomyCategory/aa-5-4-16",
    categoryMetafields: review,
    storeProfileId: "preaureum-handbags",
    storeId: "preaureum_real",
    title: "Personalized Baby Dragon Reading Book Handbag",
  });

  assert.deepEqual(plan.variantMetafields, [
    { namespace: "mm-google-shopping", key: "age_group", type: "single_line_text_field", value: "adult" },
    { namespace: "mm-google-shopping", key: "gender", type: "single_line_text_field", value: "female" },
    { namespace: "mm-google-shopping", key: "condition", type: "single_line_text_field", value: "new" },
  ]);
  assert.deepEqual(plan.productMetafields, []);
  assert.deepEqual(plan.fallbackCategoryMetafields, [
    {
      namespace: "shopify",
      key: "age-group",
      type: "list.metaobject_reference",
      value: '["gid://shopify/Metaobject/100"]',
    },
    {
      namespace: "shopify",
      key: "target-gender",
      type: "list.metaobject_reference",
      value: '["gid://shopify/Metaobject/200"]',
    },
  ]);

  const merged = mergeMetafieldWrites(
    [{ namespace: "shopify", key: "age-group", type: "list.metaobject_reference", value: '["gid://shopify/Metaobject/101"]' }],
    plan.fallbackCategoryMetafields,
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0]?.value, '["gid://shopify/Metaobject/101"]', "Primary AI decision must win over fallback");
});

test("buildGoogleShoppingMetafields respects explicit kids title when AI leaves age-group missing", () => {
  const plan = buildGoogleShoppingMetafields({
    categoryId: "gid://shopify/TaxonomyCategory/aa-5-4",
    storeProfileId: "preaureum-handbags",
    title: "Cute Kids Unicorn Mini Handbag",
  });
  assert.equal(plan.variantMetafields.find((f) => f.key === "age_group")?.value, "kids");
  assert.equal(plan.variantMetafields.find((f) => f.key === "gender")?.value, "female");
});

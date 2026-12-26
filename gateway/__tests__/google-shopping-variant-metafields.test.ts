import assert from "node:assert/strict";
import test from "node:test";

import {
  buildGoogleShoppingVariantMetafields,
  resolveGoogleShoppingAgeGroup,
  resolveGoogleShoppingGender,
} from "../seo-worker/google-shopping-variant-metafields";

test("resolveGoogleShoppingAgeGroup splits kids vs adult by variant size", () => {
  assert.equal(resolveGoogleShoppingAgeGroup([{ name: "Material", value: "Fleece" }, { name: "Size", value: '40" x 30"' }]), "kids");
  assert.equal(resolveGoogleShoppingAgeGroup([{ name: "Material", value: "Fleece" }, { name: "Size", value: '50" x 40"' }]), "kids");
  assert.equal(resolveGoogleShoppingAgeGroup([{ name: "Size", value: '40" x 28"' }]), "kids");
  assert.equal(resolveGoogleShoppingAgeGroup([{ name: "Size", value: '60" x 40"' }]), "kids");
  assert.equal(resolveGoogleShoppingAgeGroup([{ name: "Size", value: 'Kid (50" x 40")' }]), "kids");
  assert.equal(resolveGoogleShoppingAgeGroup([{ name: "Size", value: 'Youth (60" x 50")' }]), "kids");

  assert.equal(resolveGoogleShoppingAgeGroup([{ name: "Material", value: "Fleece" }, { name: "Size", value: '60" x 50"' }]), "adult");
  assert.equal(resolveGoogleShoppingAgeGroup([{ name: "Material", value: "Sherpa" }, { name: "Size", value: '80" x 60"' }]), "adult");
  assert.equal(resolveGoogleShoppingAgeGroup([{ name: "Size", value: 'Adult (80" x 60")' }]), "adult");
  assert.equal(resolveGoogleShoppingAgeGroup([{ name: "Size", value: 'Queen (90" x 90")' }]), "adult");
});

test("resolveGoogleShoppingGender infers female, male, or unisex from grounded product context", () => {
  assert.equal(resolveGoogleShoppingGender({ title: "Personalized Book Lover Girl Throw Blanket", tags: ["bookworm gift for her"] }), "female");
  assert.equal(resolveGoogleShoppingGender({ title: "Fishing Dad Throw Blanket", tags: ["gift for father"] }), "male");
  assert.equal(resolveGoogleShoppingGender({ title: "Cosmic Galaxy Dragon Quilt Set", tags: ["fantasy", "dragons"] }), "unisex");
  assert.equal(resolveGoogleShoppingGender({ title: "Couples Blanket for Her and Him", tags: ["couples gift"] }), "unisex");
});

test("buildGoogleShoppingVariantMetafields emits condition, age_group, gender, and mpn per variant", () => {
  const writes = buildGoogleShoppingVariantMetafields(
    [
      {
        id: "gid://shopify/ProductVariant/1",
        sku: "AMZ-TEST-BL-FL-4030",
        selectedOptions: [{ name: "Material", value: "Fleece" }, { name: "Size", value: '40" x 30"' }],
      },
      {
        id: "gid://shopify/ProductVariant/2",
        sku: "AMZ-TEST-BL-SH-8060",
        selectedOptions: [{ name: "Material", value: "Sherpa" }, { name: "Size", value: '80" x 60"' }],
      },
    ],
    { title: "Personalized Vintage Rose Book Lover Throw Blanket", tags: ["bookworm gift for her"] },
  );

  assert.equal(writes.length, 8);
  assert.deepEqual(
    writes.filter(w => w.ownerId === "gid://shopify/ProductVariant/1").map(w => [w.key, w.value]),
    [
      ["condition", "new"],
      ["age_group", "kids"],
      ["gender", "female"],
      ["mpn", "AMZ-TEST-BL-FL-4030"],
    ],
  );
  assert.deepEqual(
    writes.filter(w => w.ownerId === "gid://shopify/ProductVariant/2").map(w => [w.key, w.value]),
    [
      ["condition", "new"],
      ["age_group", "adult"],
      ["gender", "female"],
      ["mpn", "AMZ-TEST-BL-SH-8060"],
    ],
  );
});

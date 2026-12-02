import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { AutoSeoTagsReview } from "../components/AutoSeoTagsReview";

test("Auto SEO Review shows old/new tags, protected tags and visual intent reasons", () => {
  const markup = renderToStaticMarkup(<AutoSeoTagsReview review={{ version: 1, storeId: "sample", productId: "123", sourceHash: "a".repeat(64),
    originalTags: ["Christmas"], protectedTags: ["app:managed"], variantOptions: [], collectionRules: [], tags: ["app:managed", "cat quilt"],
    personalization: { hasVisibleCustomizationEvidence: false, imageIds: ["front"], reason: "Fixed cat artwork" },
    searchIntents: [{ tag: "cat quilt", intent: "theme", imageIds: ["front"], reason: "Cat motif on quilt" }],
  }} />);
  for (const phrase of ["Christmas", "cat quilt", "app:managed", "Cat motif on quilt", "Không tạo tag cá nhân hóa"]) assert.ok(markup.includes(phrase));
});

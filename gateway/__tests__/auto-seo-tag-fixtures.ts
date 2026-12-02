import { autoSeoTagContextHash, validateAutoSeoTags } from "../seo-worker/auto-seo-tags";
import type { AutoSeoTagReview } from "../../src/shared/product-search-tags";

export function createTestAutoSeoTagReview(): AutoSeoTagReview {
  const baseline = { version: 1 as const, storeId: "demo", productId: "123", originalTags: ["old", "app:managed"],
    protectedTags: ["app:managed"], variantOptions: [{ name: "Type", values: ["Shirt"] }], collectionRules: [] };
  const context = { ...baseline, sourceHash: autoSeoTagContextHash(baseline) };
  return validateAutoSeoTags({ version: 1, sourceHash: context.sourceHash,
    personalization: { hasVisibleCustomizationEvidence: false, imageIds: ["front"], reason: "Fixed cat design" },
    searchIntents: [{ tag: "cat shirt", intent: "theme", imageIds: ["front"], reason: "Visible cat motif on the sold shirt" }],
  }, context, ["front"]);
}

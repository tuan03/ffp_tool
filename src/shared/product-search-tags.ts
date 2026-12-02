import { z } from "zod";

export const productSearchIntentsSchema = z.array(z.object({
  tag: z.string().trim().min(1).max(60).regex(/^[a-zA-Z0-9]+(?:[ -][a-zA-Z0-9]+)*$/)
    .refine(value => value.split(/[ -]/).length <= 6),
  intent: z.enum(["product", "theme", "style", "season", "use", "recipient"]),
  imageIds: z.array(z.string().min(1)).min(1), reason: z.string().trim().min(1).max(500),
}).strict()).min(1).max(50);

export const MIN_SEARCH_INTENT_TAGS = 9;
export const newProductSearchIntentsSchema = productSearchIntentsSchema.min(MIN_SEARCH_INTENT_TAGS)
  .refine(intents => new Set(intents.map(({ tag }) => tag.toLowerCase().replace(/-/g, " "))).size >= MIN_SEARCH_INTENT_TAGS,
    { message: "Provide at least nine distinct search-intent tags." });

export const autoSeoTagProposalSchema = z.object({
  version: z.literal(1), sourceHash: z.string().length(64),
  personalization: z.object({ hasVisibleCustomizationEvidence: z.boolean(), imageIds: z.array(z.string().min(1)).min(1).max(250),
    reason: z.string().trim().min(1).max(2000) }).strict(),
  searchIntents: productSearchIntentsSchema,
}).strict();

export const newAutoSeoTagProposalSchema = autoSeoTagProposalSchema.extend({ searchIntents: newProductSearchIntentsSchema });

export const autoSeoTagReviewSchema = autoSeoTagProposalSchema.extend({
  storeId: z.string().min(1), productId: z.string().min(1), originalTags: z.array(z.string()), protectedTags: z.array(z.string()),
  variantOptions: z.array(z.object({ name: z.string(), values: z.array(z.string()) })),
  collectionRules: z.array(z.object({ id: z.string(), conditions: z.array(z.string()) })),
  tags: z.array(z.string().min(1).max(255)).min(1).max(250),
});

export type AutoSeoTagReview = z.infer<typeof autoSeoTagReviewSchema>;

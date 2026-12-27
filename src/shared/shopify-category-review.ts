import { z } from "zod";

const categoryAttributeEvidenceSchema = z.object({
  fieldId: z.string(),
  source: z.enum(["profile", "specifications", "listing"]),
  labels: z.array(z.string()).min(1),
  values: z.array(z.string()).min(1),
});

export const categoryMetafieldReviewSchema = z.object({
  preserveGoogleProductCategory: z.boolean().optional(),
  attributeEvidence: z.array(categoryAttributeEvidenceSchema).optional(),
  variantEvidence: z.array(z.object({ id: z.string(), name: z.string(), value: z.string() })).optional(),
  version: z.literal(1), storeId: z.string(), categoryId: z.string(), sourceHash: z.string().length(64),
  fields: z.array(z.object({ id: z.string(), name: z.string(), namespace: z.string(), key: z.string(),
    type: z.string(), active: z.boolean(), currentValue: z.string().nullable(),
    choices: z.array(z.object({ value: z.string(), label: z.string() })),
    validations: z.array(z.object({ name: z.string(), value: z.string().nullable() })),
    decision: z.enum(["set", "keep", "missing"]), values: z.array(z.string()), imageIds: z.array(z.string()), variantIds: z.array(z.string()),
    reason: z.string(), proposedValue: z.string().nullable(),
  })),
});

export const shopifyCategoryReviewSchema = z.object({
  categoryName: z.string().optional(), categoryFullName: z.string().optional(),
  taxonomyCategoryId: z.string().regex(/^gid:\/\/shopify\/TaxonomyCategory\/[\w-]+$/),
  reason: z.string().trim().min(1).max(2000), categoryMetafields: categoryMetafieldReviewSchema,
}).strict().refine(review => review.taxonomyCategoryId === review.categoryMetafields.categoryId);

export type ShopifyCategoryReview = z.infer<typeof shopifyCategoryReviewSchema>;

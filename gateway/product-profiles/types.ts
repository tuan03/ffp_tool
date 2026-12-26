import { z } from "zod";

export const productProfileKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "Profile key must be lowercase alphanumeric with hyphens or underscores");

export const productProfileVariantSchema = z.object({
  code: z.string().trim().min(1).max(64),
  options: z.record(z.string().trim().min(1).max(80), z.string().trim().min(1).max(160)),
  price: z.number().finite().positive().max(100_000),
  compareAtPrice: z.number().finite().positive().max(100_000).nullable().optional(),
  currency: z.string().trim().min(3).max(8).default("USD"),
  skuSuffix: z.string().trim().min(1).max(48).optional(),
}).strict();

export const productProfileDescriptionTemplateSchema = z.object({
  prefixHtml: z.string().max(8000).default(""),
  suffixHtml: z.string().max(8000).default(""),
  aiCopyRules: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
}).strict();

export const salesPolicySchema = z.object({
  fixedPrices: z.boolean(),
  requiredCollectionHandle: z.string().trim().regex(/^[a-z0-9-]+$/).max(120),
  categoryId: z.string().regex(/^gid:\/\/shopify\/TaxonomyCategory\/[a-z0-9-]+$/),
  categorySearch: z.string().trim().min(1).max(100),
}).strict();

export type SalesPolicy = z.infer<typeof salesPolicySchema>;

export const storeProductProfileInputSchema = z.object({
  profileKey: productProfileKeySchema,
  displayName: z.string().trim().min(1).max(120),
  shopifyProductType: z.string().trim().min(1).max(120),
  visualRecognitionGuide: z.string().trim().min(1).max(1500),
  breadcrumbHints: z.array(z.string().trim().min(1).max(120)).max(30).default([]),
  optionOrder: z.array(z.string().trim().min(1).max(80)).max(3).default([]),
  variants: z.array(productProfileVariantSchema).max(100).default([]),
  salesPolicy: salesPolicySchema.optional(),
  descriptionTemplate: productProfileDescriptionTemplateSchema.default({
    prefixHtml: "",
    suffixHtml: "",
    aiCopyRules: [],
  }),
  isActive: z.boolean().default(true),
}).strict();

export type ProductProfileVariant = z.infer<typeof productProfileVariantSchema>;
export type ProductProfileDescriptionTemplate = z.infer<typeof productProfileDescriptionTemplateSchema>;
export type StoreProductProfileInput = z.infer<typeof storeProductProfileInputSchema>;

export interface StoreProductProfile extends StoreProductProfileInput {
  readonly storeId: string;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Lightweight visual-only summary sent to AI (never includes full variant matrices or pricing). */
export interface AiProductProfileCatalogEntry {
  readonly profileKey: string;
  readonly displayName: string;
  readonly shopifyProductType: string;
  readonly visualRecognitionGuide: string;
  readonly breadcrumbHints: readonly string[];
}

export const aiProductProfileDecisionSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("matched"),
    profileKey: productProfileKeySchema,
    confidence: z.number().min(0).max(1),
    imageIds: z.array(z.string().trim().min(1).max(120)).min(1).max(10),
    visualReason: z.string().trim().min(1).max(1500),
    usedBreadcrumbFallback: z.boolean().default(false),
  }).strict(),
  z.object({
    status: z.literal("new_product_type"),
    suggestedProductType: z.string().trim().min(1).max(120),
    visualReason: z.string().trim().min(1).max(1500),
    observedBreadcrumb: z.string().trim().max(400).optional(),
    imageIds: z.array(z.string().trim().min(1).max(120)).min(1).max(10),
  }).strict(),
  z.object({
    status: z.literal("ambiguous"),
    candidateProfileKeys: z.array(productProfileKeySchema).max(10).default([]),
    visualReason: z.string().trim().min(1).max(1500),
    imageIds: z.array(z.string().trim().min(1).max(120)).min(1).max(10),
  }).strict(),
]);

export type AiProductProfileDecision = z.infer<typeof aiProductProfileDecisionSchema>;

export interface CompiledProfileVariant {
  readonly id: string;
  readonly sku: string;
  readonly sourceAsin: null;
  readonly options: Readonly<Record<string, string>>;
  readonly price: {
    readonly raw: string;
    readonly amount: number;
    readonly currency: string;
  };
  readonly compareAtPrice?: {
    readonly raw: string;
    readonly amount: number;
    readonly currency: string;
  };
  readonly surcharge: null;
  readonly metadata: {
    readonly preset: string;
    readonly profileKey: string;
    readonly profileVersion: number;
    readonly inventoryPolicy: "DENY";
    readonly tracked: false;
    readonly requiresShipping: true;
  };
}

export interface ResolvedProductProfileSnapshot {
  readonly storeId: string;
  readonly profileKey: string;
  readonly displayName: string;
  readonly shopifyProductType: string;
  readonly version: number;
  readonly confidence: number;
  readonly imageIds: readonly string[];
  readonly visualReason: string;
  readonly usedBreadcrumbFallback: boolean;
  readonly optionOrder: readonly string[];
  readonly variants: readonly CompiledProfileVariant[];
  readonly salesPolicy?: SalesPolicy;
  readonly descriptionTemplate: ProductProfileDescriptionTemplate;
}

export interface NewProductTypeReport {
  readonly suggestedProductType: string;
  readonly visualReason: string;
  readonly observedBreadcrumb?: string;
  readonly imageIds: readonly string[];
  readonly reportedAt: number;
}

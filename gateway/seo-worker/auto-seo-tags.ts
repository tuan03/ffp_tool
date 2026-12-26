import { createHash } from "node:crypto";
import { z } from "zod";

import { autoSeoTagProposalSchema, newAutoSeoTagProposalSchema } from "../../src/shared/product-search-tags";
import type { AutoSeoTagReview } from "../../src/shared/product-search-tags";
import { removeTechnicalProductTags } from "../../src/shared/product-tags";

import { canonicalizeJson } from "../canonical-json";
import { SeoWorkerError } from "./protocol";

export type AutoSeoTagContext = Pick<AutoSeoTagReview,
  "version" | "storeId" | "productId" | "sourceHash" | "originalTags" | "protectedTags" | "variantOptions" | "collectionRules">;

export const searchIntentGroupSchema = z.object({
  intent: z.enum(["product", "theme", "style", "season", "use", "recipient"]),
  imageIds: z.array(z.string().min(1)).min(1).max(50),
  reason: z.string().trim().min(1).max(500),
  tags: z.array(z.string().trim().min(1).max(60)).min(1).max(50),
}).strict();

export const searchIntentGroupsSchema = z.array(searchIntentGroupSchema).min(1).max(50);

export type SearchIntentGroupInput = z.infer<typeof searchIntentGroupSchema>;

export interface ExpandedSearchIntentEntry {
  readonly tag: string;
  readonly intent: "product" | "theme" | "style" | "season" | "use" | "recipient";
  readonly imageIds: readonly string[];
  readonly reason: string;
}

export function expandSearchIntentGroups(
  groups: readonly SearchIntentGroupInput[],
): readonly ExpandedSearchIntentEntry[] {
  const expanded: ExpandedSearchIntentEntry[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    const cleanReason = group.reason.trim();
    for (const rawTag of group.tags) {
      const cleanTag = rawTag.trim().replace(/\s+/g, " ");
      const dedupKey = cleanTag.toLowerCase().replace(/-/g, " ");
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      expanded.push({
        tag: cleanTag,
        intent: group.intent,
        imageIds: [...group.imageIds],
        reason: cleanReason,
      });
    }
  }
  return expanded;
}

const CUSTOM_WORDS = /\b(personalized|personalised|custom|customized|customised|customizable)\b/i;

export function autoSeoTagContextHash(context: Omit<AutoSeoTagContext, "sourceHash">): string {
  return createHash("sha256").update(canonicalizeJson({ version: context.version, storeId: context.storeId, productId: context.productId,
    originalTags: context.originalTags, protectedTags: context.protectedTags, variantOptions: context.variantOptions, collectionRules: context.collectionRules })).digest("hex");
}

export function validateAutoSeoTags(value: unknown, context: AutoSeoTagContext, imageIds: readonly string[]): AutoSeoTagReview {
  return validateTagProposal(value, context, imageIds);
}

function validateTagProposal(value: unknown, context: AutoSeoTagContext, imageIds?: readonly string[]): AutoSeoTagReview {
  if (value == null) throw new SeoWorkerError("AUTO_SEO_TAGS_REQUIRED");
  const parsed = (imageIds ? newAutoSeoTagProposalSchema : autoSeoTagProposalSchema).safeParse(value);
  if (!parsed.success) throw new SeoWorkerError("AUTO_SEO_TAGS_INVALID");
  const proposal = parsed.data;
  if (proposal.sourceHash !== context.sourceHash) throw new SeoWorkerError("AUTO_SEO_TAGS_STALE");
  const personalizationImages = proposal.personalization.imageIds;
  if ((imageIds && (personalizationImages.length !== 1 || personalizationImages[0] !== imageIds[0]
    || proposal.searchIntents.some(intent => intent.imageIds.some(id => !imageIds.includes(id)))))
    || (!proposal.personalization.hasVisibleCustomizationEvidence
      && proposal.searchIntents.some(intent => CUSTOM_WORDS.test(intent.tag)))) throw new SeoWorkerError("AUTO_SEO_TAGS_INVALID");
  if (!proposal.personalization.hasVisibleCustomizationEvidence && context.protectedTags.some(tag => !tag.includes(":") && CUSTOM_WORDS.test(tag))) {
    throw new SeoWorkerError("AUTO_SEO_TAG_PERSONALIZATION_CONFLICT");
  }
  const candidates = [...context.protectedTags, ...proposal.searchIntents.map(intent => intent.tag.toLowerCase()),
    ...(proposal.personalization.hasVisibleCustomizationEvidence ? ["personalized"] : [])];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const tag of removeTechnicalProductTags(candidates)) {
    if (/^seo:/i.test(tag)) continue;
    if (!seen.has(tag.toLowerCase())) { seen.add(tag.toLowerCase()); tags.push(tag); }
  }
  if (!tags.length || tags.length > 250 || tags.some(tag => tag.length > 255)) throw new SeoWorkerError("AUTO_SEO_TAGS_INVALID");
  return { ...context, ...proposal, tags };
}

export function revalidateAutoSeoTags(review: AutoSeoTagReview, current: AutoSeoTagContext): AutoSeoTagReview {
  if (review.storeId !== current.storeId || review.productId !== current.productId
    || autoSeoTagContextHash(current) !== review.sourceHash) throw new SeoWorkerError("AUTO_SEO_TAGS_STALE");
  // The original image list is available at submission; saved reviews may predate the main-image rule.
  const validated = validateTagProposal({ version: 1, sourceHash: review.sourceHash,
    personalization: review.personalization, searchIntents: review.searchIntents }, current);
  if (canonicalizeJson(validated.tags) !== canonicalizeJson(review.tags)) throw new SeoWorkerError("AUTO_SEO_TAGS_INVALID");
  return validated;
}

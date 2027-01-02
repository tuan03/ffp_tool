import { z } from "zod";

import { canonicalizeJson } from "../canonical-json";

import type { SeoContentInput } from "../../src/modules/seo-content";
import type { ProductProfileDescriptionTemplate } from "./types";

import { isFixedPreaureumProfile, PERFECT_FOR_SLOT } from "./store-presets";
import { productProfileDescriptionTemplateSchema, productProfileKeySchema, salesPolicySchema } from "./types";

interface ProfileCopy {
  readonly profileKey?: string;
  readonly shopifyProductType: string;
  readonly descriptionTemplate: ProductProfileDescriptionTemplate;
}

// Persisted jobs can carry a complete old rule set. Only carry forward store identity,
// language, voice and length limits; product facts come from the matched snapshot.
export function buildProfileSeoInput(input: SeoContentInput, profile?: ProfileCopy): SeoContentInput {
  const { profileId, profileVersion, storeId, storeName, language, locale, brandVoice, seoConstraints } = input.storeProfile;
  const niche = profile?.shopifyProductType ?? "Match the sold item against the active product profiles";
  return {
    images: input.images,
    niche,
    storeProfile: {
      profileId: profile?.profileKey && isFixedPreaureumProfile(profile.profileKey) ? profile.profileKey : profileId,
      profileVersion, storeId, storeName, language, locale, brandVoice, seoConstraints, niche,
      contentRules: profile?.descriptionTemplate.aiCopyRules ?? [],
      prohibitedClaims: ["Do not infer specifications, alternative formats or included accessories from images or store identity."],
    },
  };
}

const profileCopySchema = z.object({
  profileKey: productProfileKeySchema,
  version: z.number().int().positive(),
  storeId: z.string().min(1),
  shopifyProductType: z.string().trim().min(1),
  descriptionTemplate: productProfileDescriptionTemplateSchema,
  salesPolicy: salesPolicySchema.optional(),
  optionOrder: z.array(z.string()),
  variants: z.array(z.object({
    options: z.record(z.string(), z.string()),
    price: z.object({ amount: z.number().positive() }).passthrough(),
    metadata: z.object({
      preset: z.string().min(1),
      profileKey: productProfileKeySchema,
      profileVersion: z.number().int().positive(),
    }).passthrough(),
  }).passthrough()).min(1),
});

export function readFinalizationProfile(input: {
  readonly storeId: string;
  readonly research: unknown;
  readonly submission: unknown;
}): z.infer<typeof profileCopySchema> {
  const research = z.object({ engineMeta: z.object({ resolvedProductProfile: z.unknown() }) }).safeParse(input.research);
  const submission = z.object({ productProfile: z.unknown() }).safeParse(input.submission);
  const pinned = research.data?.engineMeta.resolvedProductProfile;
  const submitted = submission.data?.productProfile;
  if (!pinned || !submitted) throw new Error("PRODUCT_PROFILE_REQUIRED");
  const checked = profileCopySchema.safeParse(pinned);
  if (!checked.success || checked.data.storeId !== input.storeId
    || canonicalizeJson(pinned) !== canonicalizeJson(submitted)
    || checked.data.variants.some(({ metadata }) =>
      metadata.profileKey !== checked.data.profileKey || metadata.profileVersion !== checked.data.version)) {
    throw new Error("PRODUCT_PROFILE_INVALID");
  }
  return checked.data;
}

export function summarizeProfileSpecText(profile: ProfileCopy): string {
  const rawHtml = [profile.descriptionTemplate.prefixHtml, profile.descriptionTemplate.suffixHtml]
    .filter(chunk => chunk.trim().length > 0)
    .join(" ");
  if (!rawHtml) return "";
  return rawHtml
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function applyProfileTemplate(html: string, template: ProductProfileDescriptionTemplate): string {
  let body = html.trim();
  const prefix = template.prefixHtml.trim();
  let suffix = template.suffixHtml.trim();
  if (suffix.includes('class="amazon-product-specifications"')
      && /amazon-product-specifications|product specifications|technical specifications|about-rug__detail-panel--specifications/i.test(body)) {
    suffix = "";
  }
  if (suffix.includes(PERFECT_FOR_SLOT)) {
    const before = suffix.slice(0, suffix.indexOf(PERFECT_FOR_SLOT));
    const after = suffix.slice(before.length + PERFECT_FOR_SLOT.length);
    if (before && body.includes(before) && body.endsWith(after)) return body;
    // The SEO formatter emits the escaped bullet list last, after any style list.
    const start = body.lastIndexOf("<ul>");
    const end = body.indexOf("</ul>", start);
    const bullets = start >= 0 && end > start ? body.slice(start, end + 5) : "";
    if (bullets) {
      body = [body.slice(0, start).trim(), body.slice(end + 5).trim()].filter(Boolean).join("\n\n");
    }
    suffix = before + (bullets ? "<h3>Perfect For</h3>" + bullets : "") + after;
  }
  return [
    body.startsWith(prefix) ? "" : prefix,
    body,
    body.endsWith(suffix) ? "" : suffix,
  ].filter(Boolean).join("\n");
}

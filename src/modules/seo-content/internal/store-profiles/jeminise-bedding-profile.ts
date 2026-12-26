import type { SeoStoreProfile } from "../../types";

const JEMINISE_EXCLUDED_OUTDOOR_BLANKET_RE =
  /\b(?:picnic\s+(?:blankets?|mats?|rugs?|towels?)|camping\s+(?:mats?|pads?|sleeping\s+pads?|ground\s+sheets?)|beach\s+(?:blankets?|mats?)|outdoor\s+(?:picnic|camping|ground|throw)\s+(?:blankets?|mats?)|waterproof\s+(?:picnic|camping|outdoor|beach|ground)\s+(?:blankets?|mats?)|sand[\s-]*proof|waterproof\s+backing|carry(?:ing)?\s+(?:bag|strap|handle)|sleeping\s+bags?|(?:heated|electric|weighted)\s+blankets?|pet\s+(?:mats?|pads?|beds?))\b/i;

export function isJeminiseProfile(profile: Pick<SeoStoreProfile, "profileId"> | undefined): boolean {
  return profile?.profileId === "jeminise-bedding";
}

export function isJeminiseExcludedBlanketText(value: string | undefined): boolean {
  return typeof value === "string" && JEMINISE_EXCLUDED_OUTDOOR_BLANKET_RE.test(value);
}

export const JEMINISE_BEDDING_PROFILE: SeoStoreProfile = Object.freeze({
  profileId: "jeminise-bedding",
  profileVersion: "3.0.0",
  storeId: "jeminise",
  storeName: "Jeminise",
  locale: "en-US",
  language: "English",
  niche: "Bedding & Home Decor",
  brandVoice: Object.freeze(["clear", "warm", "design-led"]),
  contentRules: Object.freeze([
    "Ground every product-specific statement in visible image evidence.",
    "Keep room props and scene context separate from product facts.",
    "Use the matched product profile for the sold format and product specifications.",
  ]),
  prohibitedClaims: Object.freeze([
    "Do not infer size, materials, care, construction, or personalization from images alone.",
    "Do not treat store identity as product evidence.",
  ]),
  seoConstraints: Object.freeze({
    maxTitleCharacters: 70,
    maxDescriptionCharacters: 160,
    maxAltCharacters: 125,
  }),
});

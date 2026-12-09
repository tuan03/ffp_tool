import type { SeoStoreProfile } from "../../types";

export const PREAUREUM_HANDBAG_PROFILE: SeoStoreProfile = Object.freeze({
  profileId: "preaureum-handbags",
  profileVersion: "2.4.0",
  storeId: "preaureum",
  storeName: "Preaureum",
  locale: "en-US",
  language: "English",
  niche: "Personalized Handbags",
  brandVoice: Object.freeze(["clear", "warm", "design-led"]),
  contentRules: Object.freeze([
    "Ground every product-specific statement in visible image evidence.",
    "The base product is the handbag. A matching wallet is an optional add-on. Keep it out of product and SEO titles, Shopify description, meta description, AEO summary, keywords, and search tags.",
    "Name every handbag listing with 'Handbag' (never 'Purse', 'Satchel', or 'Tote Bag') in both the product title and SEO title, and always include distinctive visible motif words so no listing has a generic title like 'Handbag' or 'Leather Handbag' alone.",
    "Always provide a non-empty product SEO title and motif-grounded SEO meta description.",
    "If the viewed images clearly show a plain fabric/canvas tote bag or a wallet-only item without a handbag, set reviewRequired: true and call job_report_blocker with code PRODUCT_IDENTITY_AMBIGUOUS so it is released cleanly for manual review.",
    "A wallet pictured in the gallery can be described in the relevant image alt text. Use the verified wallet FAQ from job context when clarification helps.",
    "Describe visible artwork, colors, shapes, carrying style, and readable personalization without inferring hidden product details.",
    "Write the Shopify product description only about the visible artwork, distinctive visual details, aesthetic appeal, and grounded reasons the design may interest a shopper.",
    "Do not mention materials, dimensions, care, construction, capacity, compartments, closures, straps, or handbag and wallet formats in the Shopify product description.",
  ]),
  prohibitedClaims: Object.freeze([
    "Do not infer material, size, capacity, compartments, closure, construction, care instructions, or durability from images alone.",
    "Do not infer personalization options, genuine leather, or practical benefits from the image. Never claim the matching wallet is included in the base price.",
  ]),
  productDescriptionPolicy: Object.freeze({
    mode: "visual-design-only" as const,
    excludedTopics: Object.freeze([
      "materials and fabric",
      "sizes, dimensions, and capacity",
      "care and construction",
      "handbag, wallet, purse, tote, and other product formats",
    ]),
  }),
  productTitleIdentityPolicies: Object.freeze([
    {
      policyId: "preaureum-handbag-title-identity-v1",
      applicableProductTypes: Object.freeze(["Leather Handbag", "Handbag", "Handbags", "Bag"]),
      physicalIdentityTerms: Object.freeze([
        "handbag",
        "bag",
        "tote",
        "purse",
        "crossbody",
        "satchel",
      ]),
      acceptedTitleTerms: Object.freeze(["Handbag"]),
      preferredTitleTerm: "Handbag",
      minimumIdentityConfidence: 0.8,
    },
    {
      policyId: "preaureum-wallet-title-identity-v1",
      applicableProductTypes: Object.freeze(["Wallet", "Wallets"]),
      physicalIdentityTerms: Object.freeze(["wallet", "card holder"]),
      acceptedTitleTerms: Object.freeze(["Wallet", "Card Holder"]),
      preferredTitleTerm: "Wallet",
      minimumIdentityConfidence: 0.8,
    },
  ]),
  seoConstraints: Object.freeze({
    maxTitleCharacters: 70,
    maxDescriptionCharacters: 160,
    maxAltCharacters: 125,
  }),
});

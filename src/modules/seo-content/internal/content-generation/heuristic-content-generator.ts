import type {
  ContentFactSheet,
  ContentGenerationInput,
  ContentGenerator,
  GeneratedBullet,
  GeneratedContentDraft,
  GeneratedFaqItem,
  KeywordAllocation,
} from "./content-generation-types";
import { fitSeoDescription, toTitleCase } from "./content-fitters";
import { findUnsupportedClaimsInText } from "./claim-guard";
import {
  buildHeuristicProductTitle,
  fitGroundedProductTitle,
  extractVisionDesignConcept,
} from "./heuristic-title-builder";
import { buildJsonLdSchema } from "./json-ld-builder";

const PLACEHOLDER_PATTERN =
  /^(unknown|none|n\/a|not applicable|unspecified|sample|test|sku.*)[\s.]*$/i;

function isMeaningfulText(text?: string): text is string {
  if (!text) return false;
  const clean = text.trim();
  return clean.length > 0 && !PLACEHOLDER_PATTERN.test(clean);
}

// Offline copy can rely on the observed design, but cannot certify materials or performance.
export function buildHeuristicAiQuickSummary(
  facts: ContentFactSheet,
  productTitle: string,
): string {
  const identity = isMeaningfulText(facts.physicalProductIdentity)
    ? facts.physicalProductIdentity.trim()
    : isMeaningfulText(facts.niche)
      ? facts.niche.trim()
      : "specialty item";
  const entityText = isMeaningfulText(facts.visualEntities)
    ? `featuring ${facts.visualEntities.trim()}`
    : "";
  const audience = facts.targetAudience[0] ?? "shoppers drawn to this motif";
  const useCase = facts.useCases[0] ?? "your collection";
  const design = entityText ? ` The artwork stands out by ${entityText}.` : "";
  return `The ${productTitle} is a ${identity} for ${audience}.${design} When choosing a piece for ${useCase}, compare the colors and placement in the gallery with the look you have in mind. The detail images show how the composition comes together.`;
}

export function buildHeuristicFaq(
  facts: ContentFactSheet,
  productTitle: string,
): readonly GeneratedFaqItem[] {
  const catName = facts.physicalProductIdentity || facts.niche || "item";
  const primaryUseCase = facts.useCases.length > 0
    ? facts.useCases[0]
    : facts.occasions.length > 0
      ? `${facts.occasions[0]} gifting`
      : "daily use";

  const visual = isMeaningfulText(facts.visualEntities) ? facts.visualEntities.trim() : "the featured artwork";
  const q1 = `How do I choose the right ${catName} for ${primaryUseCase}?`;
  const a1 = `Compare the colors and composition of ${productTitle} with the look you want for ${primaryUseCase}.`;
  const q2 = `What is the main design on this ${catName}?`;
  const a2 = `The design features ${visual}.`;
  const q3 = facts.personalizationSupported
    ? `Can I personalize this ${catName}?`
    : `What should I compare before choosing this ${catName}?`;
  const a3 = facts.personalizationSupported
    ? "Use the personalization fields on the product page. Review your entries carefully before ordering."
    : "Compare the overall layout with the detailed images, especially the placement and scale of the artwork.";
  const q4 = `What makes this ${catName} different from similar products?`;
  const a4 = isMeaningfulText(facts.typographyStyleSummary)
    ? `The composition pairs ${visual} with ${facts.typographyStyleSummary.trim()}.`
    : `Look at how ${visual} is arranged across the design, especially the balance of color and space.`;

  return [
    { question: q1, answer: a1 },
    { question: q2, answer: a2 },
    { question: q3, answer: a3 },
    { question: q4, answer: a4 },
  ];
}

/**
 * Builds a Schema.org compliant JSON-LD string combining Product and FAQPage.
 */
export function buildHeuristicJsonLd(
  draft: { readonly productTitle: string; readonly productSeoDescription: string },
  faqItems: readonly GeneratedFaqItem[],
): string {
  return buildJsonLdSchema({
    productTitle: draft.productTitle,
    description: draft.productSeoDescription,
    faq: faqItems,
  });
}


/**
 * Deterministic, offline rule-based copywriting generator.
 * Zero external network calls. Produces clean, highly grounded e-commerce content.
 */
export class HeuristicContentGenerator implements ContentGenerator {
  async generate(input: ContentGenerationInput): Promise<GeneratedContentDraft> {
    const { facts, keywords, constraints } = input;
    const isGroundedKeyword = (keyword: string): boolean =>
      findUnsupportedClaimsInText(keyword, facts).length === 0;
    const groundedKeywords: KeywordAllocation = {
      primary: keywords.primary && isGroundedKeyword(keywords.primary)
        ? keywords.primary
        : undefined,
      secondary: keywords.secondary.filter(isGroundedKeyword),
      supportingKeywords: keywords.supportingKeywords.filter(isGroundedKeyword),
      framingConcepts: keywords.framingConcepts.filter(isGroundedKeyword),
      targetedKeywords: keywords.targetedKeywords.filter(isGroundedKeyword),
    };

    // 1. Build Product Title (Preserve -> Enrich -> Rebuild policy)
    const productTitle = buildHeuristicProductTitle({
      facts,
      keywords: groundedKeywords,
      maxLength: 80,
    });

    // 2. Build Intro
    const category = isMeaningfulText(facts.physicalProductIdentity)
      ? facts.physicalProductIdentity.trim()
      : isMeaningfulText(facts.niche)
        ? facts.niche.trim()
        : "item";
    const entityClause = isMeaningfulText(facts.visualEntities)
      ? ` featuring ${facts.visualEntities.trim()}`
      : "";
    const styleClause = isMeaningfulText(facts.typographyStyleSummary)
      ? ` with ${facts.typographyStyleSummary.trim()}`
      : "";
    const isVisualDesignOnlyDescription =
      facts.storeProfile?.productDescriptionPolicy?.mode === "visual-design-only";

    const intro = isVisualDesignOnlyDescription
      ? `Create a distinctive focal point with artwork${entityClause}${styleClause}, bringing character and visual interest to the room.`
      : `Elevate your collection with this distinctive ${category}${entityClause}${styleClause}. Carefully designed to combine character, visual appeal, and everyday functionality.`;

    // 3. Build Bullets
    const bullets: GeneratedBullet[] = [];

    // Bullet: Design / Art
    const hasMeaningfulVisual = isMeaningfulText(facts.visualEntities);
    const hasMeaningfulStyle = isMeaningfulText(facts.typographyStyleSummary);
    if (hasMeaningfulVisual || hasMeaningfulStyle) {
      const entityText = hasMeaningfulVisual
        ? `showcasing ${facts.visualEntities.trim()}`
        : "with verified design details";
      bullets.push({
        label: "Design",
        text: `Features expressive artwork ${entityText}, crafted to stand out.`,
      });
    } else {
      bullets.push({
        label: "Design",
        text: `Thoughtfully composed visual details and clean proportions tailored for the ${category}.`,
      });
    }

    // Bullet: Style & Fit
    if (isVisualDesignOnlyDescription && bullets.length < constraints.maxBullets) {
      bullets.push({
        label: "Why It Stands Out",
        text: hasMeaningfulStyle
          ? `The ${facts.typographyStyleSummary?.trim()} treatment gives the artwork a recognizable visual identity.`
          : "The focused composition gives the artwork a recognizable visual identity without distracting detail.",
      });
    } else if (bullets.length < constraints.maxBullets) {
      const secondaryClause =
        groundedKeywords.secondary.length > 0
          ? `Ideal choice for ${groundedKeywords.secondary[0]}.`
          : `A versatile statement piece that complements a wide range of settings.`;

      const styleLead = hasMeaningfulStyle
        ? `${toTitleCase(styleClause.trim())}. `
        : "";

      bullets.push({
        label: "Style",
        text: `${styleLead}${secondaryClause}`,
      });
    }

    // Bullet: Personalization (if explicitly supported)
    if (!isVisualDesignOnlyDescription && facts.personalizationSupported && bullets.length < constraints.maxBullets) {
      bullets.push({
        label: "Personalization",
        text: "Customizable with custom details, making it truly unique for yourself or a loved one.",
      });
    }

    // Bullet: Made for / Audience & Occasions
    const audience = facts.targetAudience.length > 0 ? facts.targetAudience[0] : "enthusiasts";
    const occasion = facts.occasions.length > 0 ? ` during ${facts.occasions[0]}` : "";
    if (!isVisualDesignOnlyDescription && bullets.length < constraints.maxBullets) {
      bullets.push({
        label: "Made for",
        text: `A memorable gift or personal accent for ${audience}${occasion}.`,
      });
    }

    // Bullet: Use Case (if space permits)
    if (!isVisualDesignOnlyDescription && facts.useCases.length > 0 && bullets.length < constraints.maxBullets) {
      bullets.push({
        label: "Use",
        text: `Perfect for ${facts.useCases.slice(0, 2).join(" as well as ")}.`,
      });
    }

    // 5. Build Closing
    const closing = isVisualDesignOnlyDescription
      ? "Choose this design for its expressive artwork and the distinctive atmosphere it brings to the room."
      : `Whether buying for yourself or searching for a memorable gift, this ${category} offers the perfect blend of distinctive styling and reliable everyday enjoyment.`;

    let rawSeoTitle: string;
    if (groundedKeywords.primary) {
      const primaryTitle = toTitleCase(groundedKeywords.primary);
      const visionConcept = extractVisionDesignConcept(facts);
      let distinctiveSuffix: string | undefined;
      if (visionConcept) {
        let firstPart = visionConcept.split(/[.;&]/)[0].trim();
        // Remove words already present in primary keyword to avoid "Viking ... Viking"
        const primaryWords = groundedKeywords.primary.toLowerCase().split(/\s+/);
        for (const pw of primaryWords) {
          if (pw.length > 2) {
            const reg = new RegExp(`(^|\\s)${pw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`, "i");
            firstPart = firstPart.replace(reg, " ").replace(/\s{2,}/g, " ").trim();
          }
        }
        firstPart = firstPart.replace(/\s+(with|and|or|for|of|in|at|by|on)$/i, "").trim();
        if (firstPart.length > 28) {
          const sliced = firstPart.slice(0, 28);
          const lastSpace = sliced.lastIndexOf(" ");
          firstPart = lastSpace > 10 ? sliced.slice(0, lastSpace).trim() : sliced.trim();
          firstPart = firstPart.replace(/\s+(with|and|or|for|of|in|at|by|on)$/i, "").trim();
        }
        distinctiveSuffix = firstPart || undefined;
      }
      if (
        distinctiveSuffix &&
        !primaryTitle.toLowerCase().includes(distinctiveSuffix.toLowerCase())
      ) {
        rawSeoTitle = `${primaryTitle} - ${distinctiveSuffix} | Shop Online`;
      } else {
        rawSeoTitle = `${primaryTitle} | Quality & Style`;
      }
    } else {
      rawSeoTitle = `${productTitle} | Shop Online`;
    }
    const productSeoTitle = fitGroundedProductTitle(rawSeoTitle, facts, constraints.maxSeoTitleLength, groundedKeywords.primary, productTitle);

    // 7. Build SEO Description (<= 160 chars)
    const audienceFrag = facts.targetAudience.length > 0 ? ` for ${facts.targetAudience[0]}` : "";
    const primaryFrag = groundedKeywords.primary || productTitle.toLowerCase();
    const rawSeoDesc = `Discover this ${primaryFrag}${audienceFrag}. Distinctive design, premium look, and everyday functionality. Shop now!`;
    const productSeoDescription = fitSeoDescription(rawSeoDesc, constraints.maxSeoDescriptionLength);

    // 8. Build AEO Suite (AI Quick Summary, Strategic FAQ, JSON-LD Schema)
    const aeo_quick_summary = buildHeuristicAiQuickSummary(facts, productTitle);
    const aeo_faq = buildHeuristicFaq(facts, productTitle);
    const aeo_json_ld = buildHeuristicJsonLd(
      { productTitle, productSeoDescription },
      aeo_faq,
    );

    return {
      productTitle,
      intro,
      bullets,
      guidance: [],
      closing,
      productSeoTitle,
      productSeoDescription,
      aeo_quick_summary,
      aeo_faq,
      aeo_json_ld,
    };
  }
}

import type { ProductUnderstanding } from "../domain-types";
import { redactExcludedLiterals } from "../literal-text-guard";
import type { ExistingSeoTarget } from "./seo-conflict-corpus";
import type { SeoConflictSource } from "./product-reference-builder";

// Broad occasions require product evidence. Props in the staging scene and AI search
// suggestions must not turn a plain product into a seasonal design.
const OCCASIONS: readonly (readonly [RegExp, RegExp, string])[] = [
  [/\b(christmas|xmas|noel)\b/i, /\b(christmas|xmas|noel|santa claus|santa|nativity)\b/i, "Christmas"],
  [/\bhalloween\b/i, /\b(halloween|jack[- ]o['’-]?lantern)\b/i, "Halloween"],
  [/\bvalentine['’]?s?\b/i, /\bvalentine['’]?s?\b/i, "Valentine's Day"],
  [/\beaster\b/i, /\beaster\b/i, "Easter"],
  [/\bthanksgiving\b/i, /\bthanksgiving\b/i, "Thanksgiving"],
  [/\bmother['’]?s? day\b/i, /\bmother['’]?s? day\b/i, "Mother's Day"],
  [/\bfather['’]?s? day\b/i, /\bfather['’]?s? day\b/i, "Father's Day"],
];

const CONNECTORS = new Set(["the", "a", "an", "for", "with", "of", "and", "in", "on", "by", "from", "design", "artwork", "print", "style"]);
const COLORS = new Set(["black", "white", "red", "blue", "green", "orange", "yellow", "brown", "purple", "pink", "gold", "silver", "grey", "gray"]);

export function hasUnsupportedOccasion(text: string, supportedOccasions: readonly string[]): boolean {
  return OCCASIONS.some(([name, , label]) => name.test(text) && !supportedOccasions.includes(label));
}

export function excludeLiteralArtworkText(
  visibleTexts: readonly string[],
  customizationSamples: readonly string[],
  visualEntities: string,
): readonly string[] {
  const samples = new Set(customizationSamples.map(sample => sample.toLowerCase()));
  // Evaluate motifs after removing the transcription. A word on the artwork,
  // a staging prop, or a proposed shopping occasion cannot ground itself.
  const motifs = redactExcludedLiterals(visualEntities, [...visibleTexts, ...customizationSamples], " ");
  const supportedOccasionWords = new Set(OCCASIONS
    .filter(([, evidence]) => evidence.test(motifs))
    .map(([, , name]) => name.toLowerCase()));
  return visibleTexts.filter(literal => samples.has(literal.toLowerCase())
    || !supportedOccasionWords.has(literal.toLowerCase()));
}

function terms(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(term => !CONNECTORS.has(term));
}

function withoutOccasions(text: string): string {
  return OCCASIONS.reduce((result, [name]) => result.replace(new RegExp(name.source, "gi"), " "), text);
}

interface ProductAttributeEvidence {
  readonly supportedOccasions: readonly string[];
  isUnsupported(keyword: string): boolean;
  isGrounded(keyword: string): boolean;
  differentGroundedModifiers(left: string, right: string): boolean;
  catalogReason(keyword: string, target: ExistingSeoTarget): "similar_product_target" | "shared_product_attribute";
}

export function buildAttributeEvidence(source: SeoConflictSource, product?: ProductUnderstanding): ProductAttributeEvidence {
  const identity = new Set(terms(product?.physicalProductIdentity ?? source.niche));
  const productFacts = [source.title, source.description, product?.physicalProductIdentity,
    product?.visualEntities, product?.typography.styleSummary].join(" ");
  const occasionEvidence = [productFacts, ...(source.collectionTitles ?? [])].join(" ");
  const factTerms = new Set(terms(productFacts));
  const supportedTerms = new Set(terms(occasionEvidence));
  const verifiedClaims = (source.verifiedClaims ?? []).join(" ");
  const supportedOccasions = OCCASIONS.filter(([, evidence]) => evidence.test(occasionEvidence)).map(([, , label]) => label);
  return {
    supportedOccasions,
    isUnsupported(keyword: string): boolean {
      if (hasUnsupportedOccasion(keyword, supportedOccasions)) return true;
      const genuineLeather = /\b(genuine|real|authentic) leather\b/i;
      return genuineLeather.test(keyword) && !genuineLeather.test(verifiedClaims);
    },
    isGrounded(keyword: string): boolean {
      const attributes = terms(withoutOccasions(keyword));
      return terms(keyword).length > 0 && !hasUnsupportedOccasion(keyword, supportedOccasions)
        && attributes.every(term => supportedTerms.has(term));
    },
    differentGroundedModifiers(left: string, right: string): boolean {
      const leftTerms = new Set(terms(left));
      const rightTerms = new Set(terms(right));
      const distinct = [...new Set([...leftTerms, ...rightTerms])].filter(term => leftTerms.has(term) !== rightTerms.has(term));
      return distinct.some(term => !identity.has(term) && (factTerms.has(term) || OCCASIONS.some(([name]) => name.test(term))));
    },
    catalogReason(keyword, target) {
      const catalogTerms = new Set(terms([target.title, target.keyword ?? target.primaryKeyword].join(" ")));
      const modifiers = terms(withoutOccasions(keyword)).filter(term => !identity.has(term) && !COLORS.has(term));
      return modifiers.some(term => factTerms.has(term) && catalogTerms.has(term))
        ? "similar_product_target"
        : "shared_product_attribute";
    },
  };
}

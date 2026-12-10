import {
  extractDescriptionText,
  findExcludedLiterals,
  formatExcludedLiteralViolations,
} from "../literal-text-guard";
import {
  hasDistinctiveTitleMotif,
  hasProductIdentityInTitle,
  isJeminiseBeddingProduct,
  JEMINISE_BEDDING_DESCRIPTION_PREFIX_HTML,
} from "../store-profiles";
import { checkClaimGrounding, containsPersonalizationClaim } from "./claim-guard";
import { hasUnsupportedOccasion } from "../conflict-control/product-attribute-evidence";
import {
  findPreaureumWalletReferences,
  isPreaureumHandbagProfile,
} from "../store-profiles/preaureum-wallet-policy";
import {
  ContentGenerationSchemaError,
  ContentGroundingViolationError,
  ContentHtmlSafetyError,
  ContentLengthViolationError,
} from "./content-generation-types";

import type {
  ContentConstraints,
  ContentFactSheet,
  ContentResult,
  GeneratedContentDraft,
  GeneratedFaqItem,
  GeneratedStyleOption,
  KeywordAllocation,
} from "./content-generation-types";

const FORBIDDEN_HTML_PATTERNS: readonly RegExp[] = [
  /<script\b/i,
  /<style\b/i,
  /<iframe\b/i,
  /<object\b/i,
  /<embed\b/i,
  /\bon\w+\s*=/i, // inline event handlers (onclick=, onerror=, etc.)
  /javascript\s*:/i,
];

const VISUAL_DESIGN_ONLY_DESCRIPTION_PATTERNS: readonly {
  readonly pattern: RegExp;
  readonly topic: string;
}[] = [
  { pattern: /\b(?:comforter|quilt|duvet(?:\s+cover)?|blanket|throw|handbag|purse|wallet|tote|crossbody|shoulder\s+bag|satchel)\b/i, topic: "product format" },
  { pattern: /\b(?:materials?|fabric|microfiber|polyester|cotton|wool|silk|leather|canvas|nylon)\b/i, topic: "material" },
  { pattern: /\b(?:size|sizing|dimension|measurement|capacity)\b/i, topic: "size or capacity" },
  { pattern: /\b\d+(?:\.\d+)?\s*(?:mm|cm|m|inches?|in|feet|foot|ft)\b/i, topic: "dimension" },
  { pattern: /\b(?:wash|care|tumble\s+dry|zipper|corner\s+ties|batting|compartment|pocket|closure|strap|handle)\b/i, topic: "care or construction" },
  { pattern: /\b(?:all-season|hypoallergenic|breathable|lightweight|plush|warmth|durable|waterproof|water-resistant)\b/i, topic: "performance or feel" },
];

function visualDesignViolations(value: string): string[] {
  return VISUAL_DESIGN_ONLY_DESCRIPTION_PATTERNS.flatMap(({ pattern, topic }) =>
    [...new Set(value.match(new RegExp(pattern.source, "gi")) ?? [])].map(match =>
      `must not mention ${topic} (found ${JSON.stringify(match)})`));
}

function descriptionFields(draft: Partial<GeneratedContentDraft>): readonly (readonly [string, unknown])[] {
  return [
    ["intro", draft.intro], ["closing", draft.closing],
    ...(Array.isArray(draft.bullets) ? draft.bullets.flatMap((bullet, index) =>
      [[`bullets[${index}].label`, bullet?.label], [`bullets[${index}].text`, bullet?.text]] as const) : []),
  ];
}

export function describeVisualDesignDraftViolations(draft: Partial<GeneratedContentDraft>): readonly string[] {
  return descriptionFields(draft).flatMap(([path, value]) => typeof value === "string"
    ? visualDesignViolations(value).map(violation => `draft.${path} ${violation}`) : []);
}

export function describePersonalizationDraftViolations(draft: Partial<GeneratedContentDraft>): readonly string[] {
  const fields: readonly (readonly [string, unknown])[] = [
    ...descriptionFields(draft), ["productTitle", draft.productTitle], ["productSeoTitle", draft.productSeoTitle],
    ["productSeoDescription", draft.productSeoDescription], ["aeo_quick_summary", draft.aeo_quick_summary],
    ...(Array.isArray(draft.guidance) ? draft.guidance.map((value, index) => [`guidance[${index}]`, value] as const) : []),
    ...(Array.isArray(draft.aeo_faq) ? draft.aeo_faq.flatMap((entry, index) =>
      [[`aeo_faq[${index}].question`, entry?.question], [`aeo_faq[${index}].answer`, entry?.answer]] as const) : []),
  ];
  return fields.filter(([, value]) => typeof value === "string" && containsPersonalizationClaim(value))
    .map(([path]) => `draft.${path} makes an unsupported personalization claim`);
}

/**
 * Validates the raw draft structure emitted by Gemini or heuristic generator.
 */
export function validateDraft(raw: unknown): GeneratedContentDraft {
  if (!raw || typeof raw !== "object") {
    throw new ContentGenerationSchemaError("Generated draft must be an object");
  }

  const obj = raw as Record<string, unknown>;

  if (typeof obj.productTitle !== "string" || !obj.productTitle.trim()) {
    throw new ContentGenerationSchemaError("Missing or invalid 'productTitle' in draft");
  }

  if (typeof obj.intro !== "string" || !obj.intro.trim()) {
    throw new ContentGenerationSchemaError("Missing or invalid 'intro' in draft");
  }

  if (!Array.isArray(obj.bullets) || obj.bullets.length < 2) {
    throw new ContentGenerationSchemaError("Draft must contain at least 2 bullets");
  }

  for (const bullet of obj.bullets) {
    if (!bullet || typeof bullet !== "object") {
      throw new ContentGenerationSchemaError("Each bullet in draft must be an object");
    }
    const b = bullet as Record<string, unknown>;
    if (typeof b.label !== "string" || !b.label.trim()) {
      throw new ContentGenerationSchemaError("Bullet missing required 'label'");
    }
    if (typeof b.text !== "string" || !b.text.trim()) {
      throw new ContentGenerationSchemaError("Bullet missing required 'text'");
    }
  }

  if (typeof obj.closing !== "string" || !obj.closing.trim()) {
    throw new ContentGenerationSchemaError("Missing or invalid 'closing' in draft");
  }

  if (typeof obj.productSeoTitle !== "string" || !obj.productSeoTitle.trim()) {
    throw new ContentGenerationSchemaError("Missing or invalid 'productSeoTitle' in draft");
  }

  if (typeof obj.productSeoDescription !== "string" || !obj.productSeoDescription.trim()) {
    throw new ContentGenerationSchemaError("Missing or invalid 'productSeoDescription' in draft");
  }

  const guidance: string[] = [];
  if (Array.isArray(obj.guidance)) {
    for (const g of obj.guidance) {
      if (typeof g === "string" && g.trim()) {
        guidance.push(g.trim());
      }
    }
  }

  const aeo_quick_summary =
    typeof obj.aeo_quick_summary === "string" && obj.aeo_quick_summary.trim().length > 0
      ? obj.aeo_quick_summary.trim()
      : undefined;

  let aeo_faq: GeneratedFaqItem[] | undefined;
  if (Array.isArray(obj.aeo_faq)) {
    const validFaq: GeneratedFaqItem[] = [];
    for (const item of obj.aeo_faq) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).question === "string" &&
        typeof (item as Record<string, unknown>).answer === "string"
      ) {
        const q = ((item as Record<string, unknown>).question as string).trim();
        const a = ((item as Record<string, unknown>).answer as string).trim();
        if (q.length > 0 && a.length > 0) {
          validFaq.push({ question: q, answer: a });
        }
      }
    }
    if (validFaq.length > 0) {
      aeo_faq = validFaq;
    }
  }

  let styleOptions: GeneratedStyleOption[] | undefined;
  if (Array.isArray(obj.styleOptions)) {
    const validOptions: GeneratedStyleOption[] = [];
    for (const opt of obj.styleOptions) {
      if (
        opt &&
        typeof opt === "object" &&
        typeof (opt as Record<string, unknown>).name === "string" &&
        typeof (opt as Record<string, unknown>).description === "string"
      ) {
        const name = ((opt as Record<string, unknown>).name as string).trim();
        const description = ((opt as Record<string, unknown>).description as string).trim();
        if (name.length > 0 && description.length > 0) {
          validOptions.push({ name, description });
        }
      }
    }
    if (validOptions.length > 0) {
      styleOptions = validOptions;
    }
  }

  let aeo_json_ld =
    typeof obj.aeo_json_ld === "string" && obj.aeo_json_ld.trim().length > 0
      ? obj.aeo_json_ld.trim()
      : undefined;

  return {
    productTitle: obj.productTitle.trim(),
    intro: obj.intro.trim(),
    bullets: (obj.bullets as Array<{ label: string; text: string }>).map((b) => ({
      label: b.label.trim(),
      text: b.text.trim(),
    })),
    guidance,
    closing: obj.closing.trim(),
    productSeoTitle: obj.productSeoTitle.trim(),
    productSeoDescription: obj.productSeoDescription.trim(),
    ...(styleOptions ? { styleOptions } : {}),
    ...(aeo_quick_summary ? { aeo_quick_summary } : {}),
    ...(aeo_faq ? { aeo_faq } : {}),
    ...(aeo_json_ld ? { aeo_json_ld } : {}),
  };
}

function jsonLdForLiteralCheck(value: string | undefined): unknown {
  if (!value) return value;
  try { return JSON.parse(value) as unknown; }
  catch { return value; }
}

/**
 * Validates the finalized ContentResult against length, SEO constraints, HTML safety, and grounding.
 */
export function validateFinalContent(
  result: ContentResult,
  draft: GeneratedContentDraft,
  facts: ContentFactSheet,
  keywords: KeywordAllocation,
  constraints: ContentConstraints,
): void {
  const requiresJeminiseBeddingPrefix = isJeminiseBeddingProduct(
    facts.storeProfile?.profileId,
    Boolean(facts.storeProfile?.bedding),
  );
  if (
    requiresJeminiseBeddingPrefix
    && !result.productDescription.startsWith(JEMINISE_BEDDING_DESCRIPTION_PREFIX_HTML)
  ) {
    throw new ContentGenerationSchemaError("Jeminise Bedding description is missing its configured three-style paragraph");
  }
  const descriptionBodyHtml = requiresJeminiseBeddingPrefix
    ? result.productDescription.slice(JEMINISE_BEDDING_DESCRIPTION_PREFIX_HTML.length).trimStart()
    : result.productDescription;
  const descriptionText = extractDescriptionText(descriptionBodyHtml);
  const walletFields = findPreaureumWalletReferences(facts.storeProfile, {
    productTitle: result.productTitle,
    productSeoTitle: result.productSeoTitle,
    productDescription: descriptionText,
    productSeoDescription: result.productSeoDescription,
    aeo_quick_summary: result.aeo_quick_summary,
  });
  if (walletFields.length) {
    throw new ContentGroundingViolationError(
      `Preaureum fields must describe the handbag: ${walletFields.join(", ")}`,
      walletFields,
    );
  }
  if (facts.supportedOccasions) {
    const fields = {
      productTitle: result.productTitle, productSeoTitle: result.productSeoTitle,
      productDescription: descriptionText, productSeoDescription: result.productSeoDescription,
      aeoSummary: result.aeo_quick_summary ?? "",
      aeoFaq: result.aeo_faq?.map(faq => `${faq.question} ${faq.answer}`).join(" ") ?? "",
    };
    const violations = Object.entries(fields)
      .filter(([, value]) => hasUnsupportedOccasion(value, facts.supportedOccasions ?? []))
      .map(([field]) => `${field} mentions an unsupported occasion`);
    if (violations.length) throw new ContentGroundingViolationError(violations.join("; "), violations);
  }
  const literalViolations = findExcludedLiterals(
    { result: { ...result, productDescription: descriptionText, aeo_json_ld: jsonLdForLiteralCheck(result.aeo_json_ld) },
      draft: { ...draft, aeo_json_ld: jsonLdForLiteralCheck(draft.aeo_json_ld) }, keywords },
    facts.excludedLiteralTexts ?? [],
  );
  if (literalViolations.length > 0) {
    throw new ContentGroundingViolationError(
      `Generated SEO content quotes literal artwork text: ${formatExcludedLiteralViolations(literalViolations)}`,
      literalViolations.map(
        ({ path, literal }) => `${path} must not quote ${JSON.stringify(literal)}`,
      ),
    );
  }

  // 1. Length and non-empty SEO metadata constraints
  if (!result.productSeoTitle.trim()) {
    throw new ContentGenerationSchemaError("SEO Title must not be empty");
  }
  if (!result.productSeoDescription.trim()) {
    throw new ContentGenerationSchemaError("SEO Description must not be empty");
  }

  if (result.productSeoTitle.length > constraints.maxSeoTitleLength) {
    throw new ContentLengthViolationError(
      `SEO Title exceeds maximum length of ${constraints.maxSeoTitleLength} chars`,
      "productSeoTitle",
      result.productSeoTitle.length,
      constraints.maxSeoTitleLength,
    );
  }

  if (result.productSeoDescription.length > constraints.maxSeoDescriptionLength) {
    throw new ContentLengthViolationError(
      `SEO Description exceeds maximum length of ${constraints.maxSeoDescriptionLength} chars`,
      "productSeoDescription",
      result.productSeoDescription.length,
      constraints.maxSeoDescriptionLength,
    );
  }

  const titleIdentity = facts.storeProfile?.titleIdentity;
  const titleIdentityConflict = facts.storeProfile?.titleIdentityConflict;
  if (titleIdentityConflict) {
    const violation = `Shopify product type ${JSON.stringify(titleIdentityConflict.productType)} conflicts with image-recognized product ${JSON.stringify(titleIdentityConflict.physicalProductIdentity)}`;
    throw new ContentGroundingViolationError(
      `Product identity requires manual review: ${violation}`,
      [violation],
    );
  }
  if (titleIdentity) {
    const identityViolations = [
      ["Product title", result.productTitle],
      ["SEO title", result.productSeoTitle],
    ].flatMap(([field, value]) => {
      const errors: string[] = [];
      if (!hasProductIdentityInTitle(value, titleIdentity)) {
        errors.push(`${field} must name the physical product using one of: ${titleIdentity.acceptedTerms.join(", ")}`);
      }
      if (isPreaureumHandbagProfile(facts.storeProfile) && !hasDistinctiveTitleMotif(value, titleIdentity)) {
        errors.push(`${field} must include distinctive visible motif wording instead of a generic handbag title`);
      }
      return errors;
    });
    if (identityViolations.length > 0) {
      throw new ContentGroundingViolationError(
        `Product title identity policy violated: ${identityViolations.join("; ")}`,
        identityViolations,
      );
    }
  }

  // 2. HTML safety check
  for (const pattern of FORBIDDEN_HTML_PATTERNS) {
    if (pattern.test(result.productDescription)) {
      throw new ContentHtmlSafetyError(
        "Product description contains forbidden HTML tags, scripts, or event handlers",
      );
    }
  }

  if (facts.storeProfile?.productDescriptionPolicy?.mode === "visual-design-only") {
    const violations = visualDesignViolations(descriptionText).map(violation =>
      `${facts.storeProfile?.storeName ?? "Store"} product description ${violation}`);
    if (violations.length > 0) {
      throw new ContentGroundingViolationError(
        `Product description violates visual-design-only policy: ${violations.join("; ")}`,
        violations,
      );
    }
  }

  // 3. Handle slug format check
  if (result.productHandle && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(result.productHandle.trim())) {
    throw new ContentGenerationSchemaError(
      `Product handle is not a valid kebab-case slug: '${result.productHandle}'`,
    );
  }

  // 4. Grounding and claim guard
  const violations = checkClaimGrounding(draft, facts);
  if (violations.length > 0) {
    throw new ContentGroundingViolationError(
      `Content violates factual grounding: ${violations.join("; ")}`,
      violations,
    );
  }
}

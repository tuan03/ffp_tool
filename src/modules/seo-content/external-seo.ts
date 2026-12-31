import { extractEtsySeoContext } from "./etsy-adapter";
import { createInitialContext, evolveContext, finalizePipelineOutput } from "./internal/pipeline-context";
import { executeB5ContentGeneration } from "./internal/stages/b5-content-generation";
import { createB4ConflictControlStage } from "./internal/stages/b4-conflict-control";
import { DefaultKeywordConflictAnalyzer } from "./internal/conflict-control/keyword-conflict-analyzer";
import { describePersonalizationDraftViolations, describeVisualDesignDraftViolations, validateDraft } from "./internal/content-generation/content-result-validator";
import { buildContentFactSheet } from "./internal/content-generation/content-fact-sheet";
import type { GeneratedContentDraft } from "./internal/content-generation/content-generation-types";
import { FileSeoConflictCorpus } from "./internal/conflict-control/file-seo-conflict-corpus";
import { isSameProduct } from "./internal/conflict-control/seo-conflict-corpus";
import { excludeLiteralArtworkText } from "./internal/conflict-control/product-attribute-evidence";
import {
  findPreaureumWalletSubmissionViolations,
  findPreaureumWalletReferences,
  getPreaureumWalletContext,
  preaureumHandbagIdentity,
} from "./internal/store-profiles/preaureum-wallet-policy";
import { UnofficialGoogleSuggestClient } from "./internal/search-suggestions/google-suggest-client";
import {
  findExcludedLiterals,
  formatExcludedLiteralViolations,
  normalizeExcludedLiterals,
} from "./internal/literal-text-guard";
import type { ConflictResult, ProductUnderstanding, ShoppingContext } from "./internal/domain-types";
import type { ExistingSeoTarget, SeoConflictCorpus } from "./internal/conflict-control/seo-conflict-corpus";
import type { SeoContentDetailedOutput, SeoContentInput, SeoExecutionEnvelope } from "./types";

export interface ExternalSeoOperationalOptions {
  readonly execution: SeoExecutionEnvelope;
  readonly corpus?: SeoConflictCorpus;
  /** Server-selected sold format. Image observations still supply the design evidence. */
  readonly resolvedProductType?: string;
  readonly profileSpecifications?: string;
}

interface ExternalKeywordCheck {
  readonly revision: number;
  readonly previousKeywords: readonly string[];
  readonly conflicts: readonly { keyword: string; matches: readonly ExistingSeoTarget[] }[];
  readonly semanticMode: "local_with_gpt_review";
  readonly autoSeoDecision?: ConflictResult;
}

export function hasBlockingSeoKeywordConflict(check: ExternalKeywordCheck): boolean {
  return check.autoSeoDecision?.approvedKeywords.length === 0 || getBlockingSeoKeywords(check).length > 0;
}

export function getBlockingSeoKeywords(check: ExternalKeywordCheck): readonly string[] {
  const decision = check.autoSeoDecision;
  // Amazon and Etsy designs can legitimately target the same search intent.
  // Catalog matches describe overlap. Only an explicit policy decision can reject a term.
  if (!decision) return [];
  return decision.discardedKeywords.filter(keyword => decision.approvedKeywords.length === 0 ||
    !["exact_duplicate", "semantic_duplicate"].includes(decision.conflictReasons[keyword]));
}

export function checkExternalSeoDraft(
  input: SeoContentInput, rawDraft: unknown, rawAnalysis: unknown, verifiedPersonalization: boolean,
): { readonly description: readonly string[]; readonly personalization: readonly string[]; readonly seoTitle: readonly string[] } {
  const draft = rawDraft && typeof rawDraft === "object" ? rawDraft as Partial<GeneratedContentDraft> : {};
  const description = input.storeProfile.productDescriptionPolicy?.mode === "visual-design-only"
    ? [...describeVisualDesignDraftViolations(draft)] : [];
  const rawTitle = typeof draft.productTitle === "string" ? draft.productTitle.trim() : "";
  const rawSeoTitle = typeof draft.productSeoTitle === "string" ? draft.productSeoTitle.trim() : "";
  const seoTitle = rawTitle && rawSeoTitle && rawTitle.toLowerCase() === rawSeoTitle.toLowerCase()
    ? ["draft.productSeoTitle must differ from draft.productTitle because Shopify clears seo.title when identical to product.title"]
    : [];
  const personalization = describePersonalizationDraftViolations(draft);
  if (!rawAnalysis || !personalization.length) return { description, personalization: [], seoTitle };
  const analysis = validateExternalSeoAnalysis(input, rawAnalysis);
  const facts = buildContentFactSheet(evolveContext(createInitialContext(input), {
    productUnderstanding: analysis.understanding, shoppingContext: analysis.shopping, verifiedPersonalization,
  }));
  return { description, personalization: facts.personalizationSupported ? [] : personalization, seoTitle };
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  return value as Record<string, unknown>;
}
function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 4000) throw new Error(`Missing or invalid ${field}`);
  return value.trim();
}
function strings(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length > 20) throw new Error(`Invalid ${field}`);
  return value.map(entry => text(entry, field));
}
function wordCount(value: string): number {
  return value.trim().split(/\s+/).filter(Boolean).length;
}
function hasVerifiedSubmissionPersonalization(
  submission: Record<string, unknown>,
  execution: SeoExecutionEnvelope,
): boolean {
  const customizerAudit = submission.customizerAudit;
  if (
    customizerAudit
    && typeof customizerAudit === "object"
    && !Array.isArray(customizerAudit)
    && (customizerAudit as Record<string, unknown>).auditStatus === "verified_custom"
  ) {
    return true;
  }
  if (execution.source === "etsy") {
    return extractEtsySeoContext(execution.originalSnapshot)?.personalization.auditStatus === "verified_custom";
  }
  return false;
}
function validateExternalAeo(draft: ReturnType<typeof validateDraft>): void {
  if (!draft.aeo_quick_summary) throw new Error("Missing or empty 'aeo_quick_summary' in external SEO draft");
  const summaryWords = wordCount(draft.aeo_quick_summary);
  if (summaryWords < 40 || summaryWords > 70) throw new Error("'aeo_quick_summary' must contain 40–70 words");
  if (!draft.aeo_faq || draft.aeo_faq.length < 3 || draft.aeo_faq.length > 5) {
    throw new Error("'aeo_faq' must contain 3–5 grounded question and answer items");
  }
}
/**
 * Called only by the trusted pipeline after Shopify resolves the product identity.
 * @deprecated Legacy Custom GPT Actions compatibility only. New providers must
 * use the server-side provider contract and the common B1-B6 pipeline.
 */
export async function bindExternalSeoProduct(binding: { readonly storeId: string; readonly sourceIdentity: string; readonly productId: string; readonly source?: "amazon" | "etsy" | "manual" }, providedCorpus?: SeoConflictCorpus): Promise<void> {
  const productId = binding.productId.replace(/^gid:\/\/shopify\/Product\//, "");
  if (!/^[a-zA-Z0-9_-]+$/.test(binding.storeId) || !binding.sourceIdentity || !/^\d+$/.test(productId)) throw new Error("Invalid product identity binding");
  const corpus = providedCorpus ?? new FileSeoConflictCorpus({ storeId: binding.storeId, maxRegisteredKeywordsPerProduct: 1024 });
  if (!corpus.reassignProduct) throw new Error("SEO conflict corpus does not support identity reassignment");
  const loweredIdentity = binding.sourceIdentity.toLowerCase();
  const sourceCorpusId = loweredIdentity.startsWith("manual:") || loweredIdentity.startsWith("etsy:") || loweredIdentity.startsWith("amazon:")
    ? binding.sourceIdentity
    : `${binding.source === "etsy" ? "etsy" : "amazon"}:${binding.sourceIdentity}`;
  await corpus.reassignProduct({ storeId: binding.storeId, productId: sourceCorpusId }, { storeId: binding.storeId, productId });
}
/** @deprecated Legacy Custom GPT Actions compatibility only. */
export function validateExternalSeoAnalysis(input: SeoContentInput, payload: unknown): { understanding: ProductUnderstanding; shopping: ShoppingContext; evidence: readonly { imageId: string; observation: string }[] } {
  const analysis = object(payload);
  const evidence = Array.isArray(analysis.evidence) ? analysis.evidence.map(entry => {
    const item = object(entry);
    return { imageId: text(item.imageId, "imageId"), observation: text(item.observation, "image observation") };
  }) : [];
  const imageIds = input.images.map((image, index) => image.id || `image-${index + 1}`);
  if (imageIds.length === 0 || imageIds.some(id => !evidence.some(entry => entry.imageId === id)) || evidence.some(entry => !imageIds.includes(entry.imageId))) throw new Error("Image evidence must cover exactly the supplied product images; attach missing images before continuing");
  const typography = object(analysis.typography);
  const visibleTexts = strings(typography.visibleTexts, "visibleTexts");
  const customizationSampleTexts = typography.customizationSampleTexts === undefined
    ? []
    : strings(typography.customizationSampleTexts, "customizationSampleTexts");
  const identityCandidates = analysis.identityCandidates === undefined
    ? undefined
    : strings(analysis.identityCandidates, "identityCandidates");
  const excludedSceneEntities = analysis.excludedSceneEntities === undefined
    ? undefined
    : strings(analysis.excludedSceneEntities, "excludedSceneEntities");
  const confidence = analysis.confidence;
  const reviewRequired = analysis.reviewRequired;
  if (reviewRequired !== undefined && typeof reviewRequired !== "boolean") {
    throw new Error("Invalid reviewRequired");
  }
  const shopping = object(analysis.shoppingContext);
  const visualEntities = text(analysis.visualEntities, "visualEntities");
  const excludedLiteralTexts = excludeLiteralArtworkText(
    normalizeExcludedLiterals([...visibleTexts, ...customizationSampleTexts]),
    normalizeExcludedLiterals(customizationSampleTexts),
    visualEntities,
  );
  return {
    evidence,
    understanding: {
      physicalProductIdentity: preaureumHandbagIdentity(input.storeProfile,
        text(analysis.physicalProductIdentity, "physicalProductIdentity")),
      visualEntities,
      sceneContext: text(analysis.sceneContext, "sceneContext"),
      ...(identityCandidates ? { identityCandidates } : {}),
      ...(excludedSceneEntities ? { excludedSceneEntities } : {}),
      ...(typeof confidence === "number" ? { confidence } : {}),
      ...(typeof reviewRequired === "boolean" ? { reviewRequired } : {}),
      typography: {
        visibleTexts: [],
        excludedLiteralTexts,
        customizationSampleTexts,
        styleSummary: text(typography.styleSummary, "styleSummary"),
      },
    },
    shopping: {
      targetAudience: strings(shopping.targetAudience, "targetAudience"),
      suitableOccasions: strings(shopping.suitableOccasions, "suitableOccasions"),
      useCases: strings(shopping.useCases, "useCases"),
      buyerIntentKeywords: strings(shopping.buyerIntentKeywords, "buyerIntentKeywords"),
    },
  };
}
/** @deprecated Legacy Custom GPT Actions compatibility only. */
export async function researchExternalSeo(seeds: readonly string[], language = "en-US"): Promise<Readonly<Record<string, readonly string[]>>> {
  if (!seeds.length || seeds.length > 5 || seeds.some(seed => !seed.trim() || seed.length > 120)) throw new Error("Provide 1–5 seeds of at most 120 characters");
  const client = new UnofficialGoogleSuggestClient({ language: language.split("-")[0], timeoutMs: 2500, retryDelayMs: 250 });
  const results: Record<string, readonly string[]> = {};
  for (const seed of seeds) results[seed] = await client.getSuggestions(seed, { signal: AbortSignal.timeout(5000) });
  return results;
}
/** @deprecated Legacy Custom GPT Actions compatibility only. */
export async function checkExternalSeoKeywords(keywords: readonly string[], options: ExternalSeoOperationalOptions & {
  readonly input?: SeoContentInput;
  readonly analysis?: unknown;
}): Promise<ExternalKeywordCheck> {
  const { execution } = options;
  if (!execution.storeId || !/^[a-zA-Z0-9_-]+$/.test(execution.storeId)) throw new Error("Valid storeId required");
  if (!keywords.length || keywords.length > 10 || keywords.some(keyword => !keyword.trim() || keyword.length > 120)) throw new Error("Provide 1–10 keywords of at most 120 characters");
  const walletFields = findPreaureumWalletReferences(options.input?.storeProfile, { keywords });
  if (walletFields.length) throw new Error(`Preaureum keywords must describe the handbag: ${walletFields.join(", ")}`);
  const corpus = options.corpus ?? new FileSeoConflictCorpus({ storeId: execution.storeId, maxRegisteredKeywordsPerProduct: 1024 });
  if (!corpus.getSnapshot) throw new Error("Persistent corpus snapshot required");
  const snapshot = await corpus.getSnapshot();
  const owner = { storeId: execution.storeId, productId: execution.productId, url: execution.sourceIdentity };
  const conflicts = await Promise.all(keywords.map(async keyword => ({ keyword, matches: await corpus.findConflicts({ keyword, owner, snapshot }) })));
  const previousKeywords = snapshot.products.filter(product => isSameProduct(product, owner)).flatMap(product => product.keywords.map(keyword => keyword.keyword));
  const check: ExternalKeywordCheck = { revision: snapshot.revision, previousKeywords, conflicts, semanticMode: "local_with_gpt_review" };
  if (execution.source !== "auto_seo") return check;
  if (!options.input || !options.analysis) throw new Error("Auto SEO keyword checks require a saved product analysis");
  const { understanding, shopping } = validateExternalSeoAnalysis(options.input, options.analysis);
  // Pin the version used for decisions to the revision that registration checks.
  const analyzer = new DefaultKeywordConflictAnalyzer({ conflictCorpus: {
    getSnapshot: async () => snapshot, findConflicts: lookup => corpus.findConflicts(lookup),
  } });
  const context = await createB4ConflictControlStage({ analyzer, execution }).execute(evolveContext(createInitialContext(options.input), {
    productUnderstanding: understanding, shoppingContext: shopping,
    searchResearch: { seedKeywords: keywords, suggestedQueries: [], querySources: {} },
  }));
  if (!context.conflictResult) throw new Error("Auto SEO keyword check did not produce a decision");
  const { approvedKeywords, discardedKeywords, conflictReasons, supportedOccasions, keywordDecisions } = context.conflictResult;
  return { ...check, autoSeoDecision: {
    approvedKeywords, discardedKeywords, conflictReasons, supportedOccasions, keywordDecisions, corpusRevision: snapshot.revision,
  } };
}
/**
 * No default provider factories are called: every reasoning result comes from the external draft.
 * @deprecated Legacy Custom GPT Actions compatibility only.
 */
export async function finalizeExternalSeo(input: SeoContentInput, analysisPayload: unknown, keywordPayload: unknown, submission: unknown, options: ExternalSeoOperationalOptions): Promise<SeoContentDetailedOutput> {
  const analysis = validateExternalSeoAnalysis(input, analysisPayload);
  const walletPolicy = getPreaureumWalletContext(input.storeProfile, options.execution.originalSnapshot);
  if (walletPolicy && analysis.understanding.physicalProductIdentity === "unknown") {
    throw new Error("Preaureum requires evidence of the primary handbag in analysis.physicalProductIdentity");
  }
  const walletFields = findPreaureumWalletSubmissionViolations(walletPolicy, submission);
  if (walletFields.length) {
    throw new Error(`Preaureum optional wallet is outside its allowed fields: ${walletFields.join(", ")}`);
  }
  const decision = object(keywordPayload);
  const keywords = strings(decision.keywords, "keywords");
  text(decision.reason, "keyword decision reason");
  const check = await checkExternalSeoKeywords(keywords, { ...options, input, analysis: analysisPayload });
  if (hasBlockingSeoKeywordConflict(check)) throw new Error("Keyword conflict: review discarded keywords and choose supported targets");
  const raw = object(submission);
  const excludedLiteralTexts = analysis.understanding.typography.excludedLiteralTexts ?? [];
  const literalViolations = findExcludedLiterals(
    { draft: raw.draft, alts: raw.alts, keywords },
    excludedLiteralTexts,
  );
  if (literalViolations.length > 0) {
    throw new Error(
      `Generated SEO content quotes literal artwork text: ${formatExcludedLiteralViolations(literalViolations)}`,
    );
  }
  const draft = validateDraft(raw.draft);
  // Arbitrary JSON-LD from an external model must not bypass fact validation.
  if (draft.aeo_json_ld) throw new Error("Submit structured FAQ fields, not arbitrary JSON-LD");
  validateExternalAeo(draft);
  const alts = object(raw.alts);
  const imageOutputs = input.images.map((image, index) => {
    const id = image.id || `image-${index + 1}`;
    const alt = text(alts[id], `alt for ${id}`);
    if (alt.length > 125) throw new Error(`Alt for ${id} exceeds 125 characters`);
    const safeId = id.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || `image-${index + 1}`;
    return { sourceUrl: image.url, alt, webp: { filename: `${safeId}.webp`, url: image.url } };
  });
  const verifiedPersonalization = hasVerifiedSubmissionPersonalization(raw, options.execution);
  let context = evolveContext(createInitialContext(input), {
    productUnderstanding: options.resolvedProductType
      ? { ...analysis.understanding, physicalProductIdentity: options.resolvedProductType }
      : analysis.understanding,
    verifiedPersonalization,
    shoppingContext: analysis.shopping,
    conflictResult: check.autoSeoDecision ?? { approvedKeywords: keywords, discardedKeywords: [], conflictReasons: {}, corpusRevision: check.revision },
  });
  context = await executeB5ContentGeneration(context, {
    profileSpecifications: options.profileSpecifications,
    generator: { generate: async () => options.resolvedProductType ? { ...draft, styleOptions: undefined } : draft },
  });
  context = evolveContext(context, { imageResult: { processedImages: imageOutputs } });
  const corpus = options.corpus ?? new FileSeoConflictCorpus({ storeId: options.execution.storeId, maxRegisteredKeywordsPerProduct: 1024 });
  if (!corpus.upsertProduct) throw new Error("Persistent corpus registration required");
  // Preserve previously committed keywords while a replacement is only a review draft.
  // Replaying after a crash is harmless: upsert replaces this same owner's union.
  const approvedKeywords = check.autoSeoDecision?.approvedKeywords ?? keywords;
  await corpus.upsertProduct({ identity: { storeId: options.execution.storeId, productId: options.execution.productId, url: options.execution.sourceIdentity }, title: context.contentResult?.productTitle, approvedKeywords: [...new Set([...approvedKeywords, ...check.previousKeywords])], expectedRevision: check.revision });
  return { output: finalizePipelineOutput(context), metadata: { engine: "custom_gpt", fieldsApplied: ["title", "description", "seoTitle", "seoDescription", "alt", "aeoQuickSummary", "aeoFaq", "aeoJsonLd"], fallbackStages: [], warnings: ["Image evidence is supplied by an external reasoning provider and must be reviewed. Semantic conflict review uses local retrieval, not Vertex embeddings."], approvedKeywords, corpusRevision: check.revision + 1 } };
}

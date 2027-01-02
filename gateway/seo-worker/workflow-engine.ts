import { createHash, randomUUID } from "node:crypto";

import { canonicalizeJson } from "../canonical-json";

import type { GptSeoJob } from "../../src/modules/custom-gpt-seo";
import {
  checkExternalSeoDraft,
  checkExternalSeoKeywords,
  extractEtsySeoContext,
  findPreaureumWalletReferences,
  findPreaureumWalletSubmissionViolations,
  getBlockingSeoKeywords,
  getPreaureumWalletContext,
  hasBlockingSeoKeywordConflict,
  isPreaureumHandbagProfile,
  researchExternalSeo,
  resolveStoreProfile,
  validateExternalSeoAnalysis,
} from "../../src/modules/seo-content";
import { engravedBibleHints, supportsEngravedBible } from "../product-profiles/engraved-bible-evidence";
import { buildCrawlerKeywordResearch } from "./crawler-keywords";
import { isMat, withRugSizes } from "../product-profiles/rug-specifications";
import { resolveMatSurface } from "../product-profiles/mat-surface";
import { profileCollections, resolvePreaureumChoice } from "../product-profiles/selling-policy";
import { BAG_KEY, COVER_KEY, isFixedPreaureumProfile, isNotebookProfile, NIV_KEY, WALLET_KEY } from "../product-profiles/store-presets";
import { buildProfileSeoInput, summarizeProfileSpecText } from "../product-profiles/seo-input";
import { compileProfileVariants, productProfilePresetKey, toAiCatalogSummary } from "../product-profiles";
import type {
  AiProductProfileDecision,
  NewProductTypeReport,
  ResolvedProductProfileSnapshot,
  StoreProductProfile,
} from "../product-profiles";
import { downloadProductImage } from "../custom-gpt-seo/images";
import type { InlineFinalizationOutcome } from "../custom-gpt-seo/finalizer";
import { assertV2WorkerJob, SEO_WORKER_SCHEMA_VERSION } from "../custom-gpt-seo/input-contract";

import { expandSearchIntentGroups, validateAutoSeoTags } from "./auto-seo-tags";
import type { AutoSeoTagContext, SearchIntentGroupInput } from "./auto-seo-tags";
import { withCategoryEvidence } from "./category-attribute-evidence";
import {
  categoryMetafieldProposalFromReview,
  mergePreResolvedCategoryMetafields,
  preResolveCategoryMetafields,
  validateCategoryMetafieldProposal,
} from "./category-metafields";
import type { CategoryMetafieldContext, CategoryMetafieldDefinition, CategoryMetafieldProposalEntry } from "./category-metafields";
import { describeCollectionAssignment } from "./collection-assignment";
import { buildCustomizerControlDigest, compileCustomizerGraph } from "./customizer-audit";
import type { CustomizerControlDigest, CustomizerSemanticAssessment, ValidatedCustomizerAudit } from "./customizer-audit";
import { requireGalleryChecks } from "./gallery-overlays";
import {
  filterEligibleCollections,
  getSearchIntentVariantContext,
  requireProductClassification,
  requiresProductClassification,
} from "./product-classification";
import type { ClassificationCatalog, FilteredCollectionSummary, ProductClassification, TaxonomyCategoryCandidate } from "./product-classification";
import { compileStageInstructions, WORKFLOW_CONTRACT_VERSION } from "./prompt-compiler";
import type { WorkflowStageName } from "./prompt-compiler";
import { PreaureumWalletContentError, SeoKeywordConflictError, SeoWorkerError, WORKER_DEFAULTS, WORKER_STAGE_LEASE_MS } from "./protocol";
import type { ProductIdentityBlockReason, WorkerLease, WorkerRun } from "./protocol";
import { encodeWorkToken } from "./protocol-handshake";
import type { SeoWorkerRepository } from "./repository";
import { normalizeSizeOptionsDeterministically } from "./size-option-normalization";

const MAX_INLINE_IMAGE_BASE64_BYTES = 4_500_000;
const MAX_PRELOADED_LEAF_CATEGORIES = 3;

function computeMutationKey(op: string, payload: unknown): string {
  return `${op}:${createHash("sha256").update(canonicalizeJson(payload)).digest("hex")}`;
}

export interface LabeledImageBlock {
  readonly imageId: string;
  readonly index: number;
  readonly total: number;
  readonly isMainImage: boolean;
  readonly contentType: string;
  readonly base64: string;
}

export interface StructuredFieldError {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface RunProgressSummary {
  readonly runId: string;
  readonly successful: number;
  readonly target: number;
  readonly remaining: number;
  readonly state: WorkerRun["state"];
  readonly stopReason: string | null;
}

export interface ServerStepEnvelope {
  readonly contractVersion: typeof WORKFLOW_CONTRACT_VERSION;
  readonly stage: WorkflowStageName;
  readonly storeId: string;
  readonly workToken?: string;
  readonly jobId?: string;
  readonly status?: string;
  readonly runProgress?: RunProgressSummary;
  readonly stopReason?: string;
  readonly nextAction: {
    readonly tool: string | null;
    readonly instructions: string;
  };
  readonly workspace?: Record<string, unknown>;
  readonly authoringContext?: Record<string, unknown>;
  readonly repairContext?: {
    readonly repairAttempt: number;
    readonly maxRepairs: number;
    readonly preservedFields: readonly string[];
    readonly fieldErrors: readonly StructuredFieldError[];
  };
}

export interface StepExecutionResult {
  readonly envelope: ServerStepEnvelope;
  readonly images?: readonly LabeledImageBlock[];
}

export interface AnalyzeAndResearchInput {
  readonly analysis: unknown;
  readonly keywordSeeds: readonly string[];
  readonly taxonomyQueries: readonly string[];
  readonly customizerAssessment?: CustomizerSemanticAssessment;
  readonly productProfileDecision?: AiProductProfileDecision;
}

export interface DraftTaxonomyInput {
  readonly taxonomyCategoryId: string;
  readonly reason: string;
  readonly actionableMetafields: readonly CategoryMetafieldProposalEntry[];
}

export interface DraftClassificationInput {
  readonly collections: readonly {
    readonly collectionId: string;
    readonly evidence: {
      readonly imageIds: readonly string[];
      readonly matchBasis: "visual_theme" | "physical_product";
      readonly visualTheme: string;
      readonly collectionTheme: string;
    };
  }[];
  readonly productType?: string;
  readonly reason: string;
  readonly seoTagProfile: {
    readonly product: string;
    readonly theme: string;
    readonly audience: string;
    readonly occasion: string;
  };
}

export interface SubmitDraftInput {
  readonly keywords: {
    readonly selected: readonly string[];
    readonly reason: string;
  };
  readonly taxonomy: DraftTaxonomyInput;
  readonly searchIntentGroups: readonly SearchIntentGroupInput[];
  readonly personalization?: {
    readonly hasVisibleCustomizationEvidence: boolean;
    readonly reason: string;
  };
  readonly classification?: DraftClassificationInput;
  readonly draft: Record<string, unknown>;
  readonly alts: Readonly<Record<string, string>>;
}

export interface PatchDraftInput {
  readonly patch?: {
    readonly keywords?: {
      readonly selected?: readonly string[];
      readonly reason?: string;
    };
    readonly taxonomy?: Partial<DraftTaxonomyInput>;
    readonly searchIntentGroups?: readonly SearchIntentGroupInput[];
    readonly personalization?: {
      readonly hasVisibleCustomizationEvidence: boolean;
      readonly reason: string;
    };
    readonly classification?: Partial<DraftClassificationInput>;
    readonly draft?: Readonly<Record<string, unknown>>;
    readonly alts?: Readonly<Record<string, string>>;
  };
  readonly blocker?: {
    readonly code: string;
    readonly collectionIds?: readonly string[];
  };
}

interface PersistedEngineResearchState {
  readonly suggestions: Readonly<Record<string, readonly string[]>>;
  readonly source: "google_suggest";
  readonly engineMeta?: {
    readonly customizerAudit?: ValidatedCustomizerAudit;
    readonly resolvedProductProfile?: ResolvedProductProfileSnapshot;
    readonly excludedLiteralTexts?: readonly string[];
    readonly preloadedCategories?: Readonly<Record<string, {
      readonly categoryName: string;
      readonly categoryFullName: string;
      readonly sourceHash: string;
      readonly preResolvedFields: readonly CategoryMetafieldProposalEntry[];
      readonly actionableFieldIds: readonly string[];
    }>>;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toRunProgress(run: WorkerRun | null | undefined): RunProgressSummary | undefined {
  if (!run) return undefined;
  return {
    runId: run.id,
    successful: run.successful,
    target: run.target,
    remaining: Math.max(0, run.target - run.successful),
    state: run.state,
    stopReason: run.stopReason,
  };
}

function extractSourceBreadcrumb(job: GptSeoJob): {
  readonly categories: readonly string[];
  readonly fullBreadcrumb: string;
  readonly leafBreadcrumb: string;
} | undefined {
  const snap = job.execution.originalSnapshot;
  if (!isRecord(snap)) return undefined;
  const rawCategories = Array.isArray(snap.categories)
    ? snap.categories.filter((c): c is string => typeof c === "string" && c.trim().length > 0).map(c => c.trim())
    : [];
  const rawLeaf = typeof snap.leafCategory === "string" && snap.leafCategory.trim().length > 0
    ? snap.leafCategory.trim()
    : rawCategories[rawCategories.length - 1];
  if (rawCategories.length === 0 && !rawLeaf) return undefined;
  const categories = rawCategories.length > 0 ? rawCategories : (rawLeaf ? [rawLeaf] : []);
  const leafBreadcrumb = rawLeaf ?? categories[categories.length - 1] ?? "";
  return {
    categories,
    fullBreadcrumb: categories.join(" > "),
    leafBreadcrumb,
  };
}

function pinnedProductProfile(job: GptSeoJob): ResolvedProductProfileSnapshot | undefined {
  const research = job.checkpoints.research;
  if (!isRecord(research) || !isRecord(research.engineMeta)) return undefined;
  return (research.engineMeta as NonNullable<PersistedEngineResearchState["engineMeta"]>).resolvedProductProfile;
}

function categoryVariantEvidence(job: GptSeoJob, profile?: ResolvedProductProfileSnapshot): readonly { readonly id: string; readonly name: string; readonly value: string }[] {
  const options = profile
    ? Object.entries(summarizeProfileOptionValues(profile)).map(([name, values]) => ({ name, values }))
    : getSearchIntentVariantContext(job.execution.originalSnapshot);
  return options.flatMap((option, groupIndex) =>
    option.values.map((value, valueIndex) => ({ id: `variant-${groupIndex}-${valueIndex}`, name: option.name, value })),
  );
}

function walletContext(job: GptSeoJob, matched = pinnedProductProfile(job)) {
  const snapshot = job.execution.originalSnapshot;
  if (isFixedPreaureumProfile(matched?.profileKey)
    || (!matched && isRecord(snapshot) && snapshot.productProfileResolution === "pending_ai")) return undefined;
  return getPreaureumWalletContext(job.input.storeProfile, matched ? { variants: matched.variants } : snapshot);
}

function requireWalletFreeFields(job: GptSeoJob, values: Readonly<Record<string, unknown>>): void {
  const fields = findPreaureumWalletReferences(job.input.storeProfile, values);
  if (fields.length) throw new PreaureumWalletContentError(fields);
}

function parseFinalizerErrorToFieldErrors(errorMessage: string): readonly StructuredFieldError[] {
  const cleaned = errorMessage.replace(/^VALIDATION_FAILED:\s*/i, "").trim();
  if (/literal artwork text/i.test(cleaned)) {
    return [{ path: "draft/alts/keywords", code: "LITERAL_ARTWORK_TEXT_QUOTED", message: cleaned }];
  }
  if (/aeo_quick_summary/i.test(cleaned)) {
    return [{ path: "draft.aeo_quick_summary", code: "INVALID_AEO_SUMMARY_WORDS", message: cleaned }];
  }
  if (/aeo_faq/i.test(cleaned)) {
    return [{ path: "draft.aeo_faq", code: "INVALID_AEO_FAQ", message: cleaned }];
  }
  if (/Alt for /i.test(cleaned)) {
    return [{ path: "alts", code: "INVALID_IMAGE_ALT", message: cleaned }];
  }
  if (/Keyword conflict/i.test(cleaned)) {
    return [{ path: "keywords.selected", code: "KEYWORD_CONFLICT", message: cleaned }];
  }
  if (/Product identity requires manual review/i.test(cleaned)) {
    return [{ path: "analysis.physicalProductIdentity", code: "PRODUCT_IDENTITY_CONFLICT", message: cleaned }];
  }
  if (/Preaureum/i.test(cleaned)) {
    return [{ path: "draft", code: "PREAUREUM_OPTIONAL_WALLET_CONTENT", message: cleaned }];
  }
  return [{ path: "draft", code: "DRAFT_VALIDATION_FAILED", message: cleaned }];
}

export interface WorkerWorkflowEngineDependencies {
  readonly checkSource: (job: GptSeoJob) => Promise<void>;
  readonly research?: typeof researchExternalSeo;
  readonly checkKeywords?: typeof checkExternalSeoKeywords;
  readonly downloadImage?: typeof downloadProductImage;
  readonly classificationCatalog?: (storeId: string) => Promise<ClassificationCatalog>;
  readonly taxonomyCategorySearch?: (storeId: string, query: string) => Promise<readonly TaxonomyCategoryCandidate[]>;
  readonly taxonomyCategoryResolve?: (storeId: string, categoryId: string) => Promise<TaxonomyCategoryCandidate | null>;
  readonly categoryMetafields?: (storeId: string, categoryId: string, productId?: string) => Promise<CategoryMetafieldContext>;
  readonly tagContext?: (storeId: string, productId: string) => Promise<AutoSeoTagContext>;
  readonly loadProductProfiles?: (storeId: string) => Promise<readonly StoreProductProfile[]>;
  readonly inlineFinalize?: (storeId: string, jobId: string) => Promise<InlineFinalizationOutcome>;
}

function summarizeProfileOptionValues(
  profile: ResolvedProductProfileSnapshot,
): Readonly<Record<string, readonly string[]>> {
  const byOption = new Map<string, string[]>();
  for (const name of profile.optionOrder) {
    byOption.set(name, []);
  }
  for (const variant of profile.variants) {
    for (const [key, value] of Object.entries(variant.options)) {
      const list = byOption.get(key) ?? [];
      if (!list.includes(value)) list.push(value);
      byOption.set(key, list);
    }
  }
  return Object.fromEntries(byOption.entries());
}

export function createWorkerWorkflowEngine(
  repository: SeoWorkerRepository,
  dependencies: WorkerWorkflowEngineDependencies,
) {
  function requiresProfile(job: GptSeoJob): boolean {
    return Boolean(dependencies.loadProductProfiles) && job.execution.source !== "auto_seo";
  }

  async function loadStoreProductProfilesForJob(job: GptSeoJob): Promise<readonly StoreProductProfile[]> {
    if (!dependencies.loadProductProfiles || !requiresProfile(job)) return [];
    const profiles = await dependencies.loadProductProfiles(job.storeId);
    return profiles.filter(profile => profile.storeId === job.storeId && profile.isActive);
  }

  async function stopForProfileProblem(
    token: string, lease: WorkerLease, job: GptSeoJob,
    problem?: { code: string; instructions: string; requestId: string; mutationKey: string },
  ): Promise<StepExecutionResult> {
    const code = problem?.code ?? "NEW_PRODUCT_PROFILE_REQUIRED";
    await repository.release(token, lease, {
      code, retryable: false, requestId: problem?.requestId ?? randomUUID(),
    });
    const run = await repository.runStatus(token, lease.runId);
    const result: StepExecutionResult = {
      envelope: {
        contractVersion: WORKFLOW_CONTRACT_VERSION,
        stage: "STOPPED",
        storeId: job.storeId,
        jobId: job.id,
        status: "WAITING_INPUT",
        runProgress: toRunProgress(run),
        stopReason: code,
        nextAction: {
          tool: run.state === "RUNNING" && run.successful < run.target ? "queue_claim_workspace" : null,
          instructions: problem?.instructions ?? "The store needs an active profile with sellable variants for this product. Ask the operator to configure it before retrying.",
        },
      },
    };
    if (problem) await repository.recordLastAttemptMutation?.(token, lease, problem.mutationKey, result);
    return result;
  }

  async function loadTagContext(job: GptSeoJob): Promise<AutoSeoTagContext> {
    if (!dependencies.tagContext) throw new SeoWorkerError("AUTO_SEO_TAGS_UNAVAILABLE");
    try {
      const productId = (job.execution.productId ?? job.execution.sourceIdentity).replace(/^gid:\/\/shopify\/Product\//, "");
      const context = await dependencies.tagContext(job.storeId, productId);
      if (context.storeId !== job.storeId || context.productId !== productId) throw new SeoWorkerError("AUTO_SEO_TAGS_STALE");
      return context;
    } catch (error) {
      if (error instanceof SeoWorkerError) throw error;
      throw new SeoWorkerError("AUTO_SEO_TAGS_UNAVAILABLE");
    }
  }

  async function loadCategoryMetafields(job: GptSeoJob, categoryId: string, profile = pinnedProductProfile(job)): Promise<CategoryMetafieldContext> {
    if (!dependencies.categoryMetafields) throw new SeoWorkerError("CATEGORY_METAFIELDS_UNAVAILABLE");
    try {
      const context = await dependencies.categoryMetafields(job.storeId, categoryId, job.execution.productId);
      if (context.storeId !== job.storeId || context.categoryId !== categoryId) throw new SeoWorkerError("CATEGORY_METAFIELDS_STALE");
      return withCategoryEvidence({
        ...context,
        variantEvidence: profile ? categoryVariantEvidence(job, profile)
          : [...(context.variantEvidence ?? []), ...categoryVariantEvidence(job)],
      }, job.execution.originalSnapshot, profile ? {
        options: summarizeProfileOptionValues(profile),
        specs: [profile.descriptionTemplate.prefixHtml, profile.descriptionTemplate.suffixHtml].join("\n"),
      } : undefined);
    } catch (error) {
      if (error instanceof SeoWorkerError) throw error;
      throw new SeoWorkerError("CATEGORY_METAFIELDS_UNAVAILABLE");
    }
  }

  async function loadBoundedImagesBatch(
    token: string,
    lease: WorkerLease,
    job: GptSeoJob,
  ): Promise<{
    readonly loadedImages: readonly LabeledImageBlock[];
    readonly remainingImageIds: readonly string[];
  }> {
    const alreadyViewed = await repository.viewedImageIds(token, lease);
    const totalImages = job.input.images.length;
    const unviewed = job.input.images
      .map((image, index) => ({ id: image.id || `image-${index + 1}`, url: image.url, index }))
      .filter(entry => !alreadyViewed.has(entry.id));

    if (unviewed.length === 0) {
      return { loadedImages: [], remainingImageIds: [] };
    }

    const downloader = dependencies.downloadImage ?? downloadProductImage;
    const loadedImages: LabeledImageBlock[] = [];
    const receipts: { imageId: string; sha256: string }[] = [];
    let accumulatedBase64Bytes = 0;
    let cursor = 0;

    while (cursor < unviewed.length) {
      const current = unviewed[cursor];
      if (!current) break;
      const downloaded = await downloader(current.url, job.storeId);
      const base64 = downloaded.bytes.toString("base64");
      if (loadedImages.length > 0 && accumulatedBase64Bytes + base64.length > MAX_INLINE_IMAGE_BASE64_BYTES) {
        break;
      }
      accumulatedBase64Bytes += base64.length;
      receipts.push({
        imageId: current.id,
        sha256: createHash("sha256").update(downloaded.bytes).digest("hex"),
      });
      loadedImages.push({
        imageId: current.id,
        index: current.index + 1,
        total: totalImages,
        isMainImage: current.index === 0,
        contentType: downloaded.contentType,
        base64,
      });
      cursor += 1;
    }

    await repository.recordImagesBatch(token, lease, receipts);
    const remainingImageIds = unviewed.slice(cursor).map(entry => entry.id);
    return { loadedImages, remainingImageIds };
  }

  async function buildInitialWorkspaceStep(
    token: string,
    lease: WorkerLease,
    run?: WorkerRun | null,
  ): Promise<StepExecutionResult> {
    const job = await repository.readJob(token, lease);
    assertV2WorkerJob(job);
    await dependencies.checkSource(job);

    const workToken = encodeWorkToken(lease);
    const walletPolicy = walletContext(job);
    const activeProductProfiles = await loadStoreProductProfilesForJob(job);
    const presetKey = productProfilePresetKey(job.execution.source, job.execution.originalSnapshot);
    const needsProfile = requiresProfile(job);
    if (needsProfile && (!activeProductProfiles.length || (presetKey &&
        !activeProductProfiles.some(profile => profile.profileKey === presetKey && profile.variants.length)))) {
      return stopForProfileProblem(token, lease, job);
    }
    const storeProfile = needsProfile ? buildProfileSeoInput(job.input).storeProfile : walletPolicy
      ? resolveStoreProfile({ profileId: job.input.storeProfile.profileId, storeId: job.storeId }) ?? job.input.storeProfile
      : job.input.storeProfile;

    if (job.status === "NEEDS_CHANGES" && job.checkpoints.submission && (!needsProfile || pinnedProductProfile(job))) {
      const workerResult = await repository.jobResult(token, job.id);
      const fieldErrors = parseFinalizerErrorToFieldErrors(workerResult.error ?? "Draft requires revision");
      return {
        envelope: {
          contractVersion: WORKFLOW_CONTRACT_VERSION,
          stage: "REPAIR_FIELDS",
          storeId: job.storeId,
          workToken,
          jobId: job.id,
          status: job.status,
          ...(run ? { runProgress: toRunProgress(run) } : {}),
          nextAction: {
            tool: "job_patch_draft",
            instructions: compileStageInstructions({
              stage: "REPAIR_FIELDS",
              source: job.execution.source,
              hasCustomizerAudit: Boolean(buildCustomizerControlDigest(job)),
              hasWalletPolicy: Boolean(walletPolicy),
            }),
          },
          repairContext: {
            repairAttempt: workerResult.repairCount + 1,
            maxRepairs: WORKER_DEFAULTS.maxRepairs,
            preservedFields: ["analysis", "research", "keywords", "submission"],
            fieldErrors,
          },
        },
      };
    }

    await repository.resetImageReceiptsForLease?.(token, lease);
    const { loadedImages, remainingImageIds } = await loadBoundedImagesBatch(token, lease, job);
    const customizerDigest: CustomizerControlDigest | undefined = buildCustomizerControlDigest(job);
    const etsySource = job.execution.source === "etsy"
      ? extractEtsySeoContext(job.execution.originalSnapshot)
      : undefined;
    const productProfileCatalog = activeProductProfiles.length && !presetKey ? toAiCatalogSummary(activeProductProfiles) : undefined;
    const sourceBreadcrumb = productProfileCatalog ? extractSourceBreadcrumb(job) : undefined;
    const nivBibleHints = productProfileCatalog?.some(profile => profile.profileKey === NIV_KEY)
      ? engravedBibleHints(job.execution.originalSnapshot) : undefined;
    const variantOptions = needsProfile ? [] : getSearchIntentVariantContext(job.execution.originalSnapshot)
      .filter(option => !findPreaureumWalletReferences(job.input.storeProfile, option).length);
    const autoSeoTagSummary = job.execution.source === "auto_seo"
      ? await loadTagContext(job)
      : undefined;

    const stage = remainingImageIds.length > 0 ? "LOAD_REMAINING_IMAGES" : "OBSERVE_AND_ANALYZE";
    await repository.renewLeaseActivity?.(
      token,
      lease,
      stage === "LOAD_REMAINING_IMAGES" ? WORKER_STAGE_LEASE_MS.loadImages : WORKER_STAGE_LEASE_MS.reasoning,
    );
    return {
      images: loadedImages,
      envelope: {
        contractVersion: WORKFLOW_CONTRACT_VERSION,
        stage,
        storeId: job.storeId,
        workToken,
        jobId: job.id,
        status: job.status,
        ...(run ? { runProgress: toRunProgress(run) } : {}),
        nextAction: {
          tool: remainingImageIds.length > 0 ? "job_read_images" : "job_analyze_and_research",
          instructions: compileStageInstructions({
            stage,
            source: job.execution.source,
            hasCustomizerAudit: Boolean(customizerDigest),
            hasPurchasedDesignForm: customizerDigest?.hasPurchasedDesignForm,
            hasWalletPolicy: Boolean(walletPolicy),
            hasEtsySource: Boolean(etsySource),
            remainingImagesCount: remainingImageIds.length,
            hasProductProfileCatalog: Boolean(productProfileCatalog),
            hasDoormatProfiles: activeProductProfiles.some(profile => isMat(profile.profileKey)),
            hasNotebookProfiles: activeProductProfiles.some(profile => isNotebookProfile(profile.profileKey)),
            hasNivBibleProfile: Boolean(nivBibleHints),
          }),
        },
        workspace: {
          schemaVersion: SEO_WORKER_SCHEMA_VERSION,
          source: job.execution.source,
          niche: needsProfile || walletPolicy ? storeProfile.niche : job.input.niche,
          storeProfile,
          imageIds: job.input.images.map((image, idx) => image.id || `image-${idx + 1}`),
          firstImageId: job.input.images[0]?.id || "image-1",
          remainingImageIds,
          ...(variantOptions.length > 0 ? { variantOptions } : {}),
          ...(job.execution.source === "manual" && isRecord(job.execution.originalSnapshot) ? {
            designBrief: job.execution.originalSnapshot.designBrief,
            selectedProfile: activeProductProfiles.find(profile => profile.profileKey === presetKey)?.displayName,
          } : {}),
          ...(productProfileCatalog ? { productProfileCatalog } : {}),
          ...(sourceBreadcrumb ? { sourceBreadcrumb } : {}),
          ...(nivBibleHints ? { nivBibleHints } : {}),
          ...(walletPolicy ? { walletPolicy } : {}),
          ...(etsySource ? { etsySource } : {}),
          ...(customizerDigest ? { customizerDigest } : {}),
          ...(autoSeoTagSummary ? {
            tagSummary: {
              variantOptions: autoSeoTagSummary.variantOptions,
              protectedTagsPreservedAutomatically: autoSeoTagSummary.protectedTags,
            },
          } : {}),
        },
      },
    };
  }

  async function finalizeAndBuildSubmissionResponse(
    token: string,
    lease: WorkerLease,
    job: GptSeoJob,
    repairCount: number,
  ): Promise<StepExecutionResult> {
    const workToken = encodeWorkToken(lease);
    const walletPolicy = walletContext(job);
    if (!dependencies.inlineFinalize) {
      const currentRun = await repository.runStatus(token, lease.runId);
      return {
        envelope: {
          contractVersion: WORKFLOW_CONTRACT_VERSION,
          stage: "COMPLETED",
          storeId: job.storeId,
          workToken,
          jobId: job.id,
          status: "VALIDATING",
          runProgress: toRunProgress(currentRun),
          nextAction: {
            tool: null,
            instructions: "Submission recorded for validation.",
          },
        },
      };
    }

    const outcome = await dependencies.inlineFinalize(job.storeId, job.id);
    if (outcome.status === "REVIEW_READY") {
      const settledRun = await repository.markInlineFinalized(token, lease);
      const hasMoreTarget = settledRun.state === "RUNNING" && settledRun.successful < settledRun.target;
      return {
        envelope: {
          contractVersion: WORKFLOW_CONTRACT_VERSION,
          stage: "COMPLETED",
          storeId: job.storeId,
          jobId: job.id,
          status: "REVIEW_READY",
          runProgress: toRunProgress(settledRun),
          nextAction: {
            tool: hasMoreTarget ? "queue_claim_workspace" : null,
            instructions: hasMoreTarget
              ? "Draft delivered to Review. Start a clean isolated context for the next product with queue_claim_workspace."
              : "Target reached; all requested drafts are confirmed in Review.",
          },
        },
      };
    }

    if (outcome.status === "NEEDS_CHANGES") {
      await repository.renewLeaseActivity?.(token, lease, WORKER_STAGE_LEASE_MS.repair);
      const exhausted = repairCount >= WORKER_DEFAULTS.maxRepairs;
      return {
        envelope: {
          contractVersion: WORKFLOW_CONTRACT_VERSION,
          stage: "REPAIR_FIELDS",
          storeId: job.storeId,
          workToken,
          jobId: job.id,
          status: "NEEDS_CHANGES",
          nextAction: {
            tool: "job_patch_draft",
            instructions: exhausted
              ? "Maximum repairs reached. Call job_patch_draft with blocker { code: 'VALIDATION_REPAIR_EXHAUSTED' } to release safely for operator review."
              : compileStageInstructions({
                  stage: "REPAIR_FIELDS",
                  source: job.execution.source,
                  hasCustomizerAudit: Boolean(buildCustomizerControlDigest(job)),
                  hasWalletPolicy: Boolean(walletPolicy),
                }),
          },
          repairContext: {
            repairAttempt: repairCount + 1,
            maxRepairs: WORKER_DEFAULTS.maxRepairs,
            preservedFields: ["analysis", "research", "keywords", "submission"],
            fieldErrors: parseFinalizerErrorToFieldErrors(outcome.error),
          },
        },
      };
    }

    const run = await repository.runStatus(token, lease.runId);
    return {
      envelope: {
        contractVersion: WORKFLOW_CONTRACT_VERSION,
        stage: "COMPLETED",
        storeId: job.storeId,
        workToken,
        jobId: job.id,
        status: "VALIDATING",
        runProgress: toRunProgress(run),
        nextAction: {
          tool: null,
          instructions: "Draft committed durably; background finalizer is completing corpus registration.",
        },
      },
    };
  }

  async function buildValidatedSubmissionCheckpoints(
    job: GptSeoJob,
    input: SubmitDraftInput,
  ): Promise<{ readonly keywordsCheckpoint: Record<string, unknown>; readonly submissionCheckpoint: Record<string, unknown> }> {
    await dependencies.checkSource(job);
    const researchState = isRecord(job.checkpoints.research)
      ? job.checkpoints.research as unknown as PersistedEngineResearchState
      : undefined;
    if (!job.checkpoints.analysis || !researchState) {
      throw new SeoWorkerError("CHECKPOINT_REQUIRED");
    }

    const resolvedProductProfile = researchState.engineMeta?.resolvedProductProfile;
    if (requiresProfile(job) && !resolvedProductProfile) throw new SeoWorkerError("PRODUCT_PROFILE_REQUIRED");
    const seoInput = resolvedProductProfile ? buildProfileSeoInput(job.input, resolvedProductProfile) : job.input;
    requireWalletFreeFields(job, { keywords: input.keywords.selected });
    const keywordCheck = await (dependencies.checkKeywords ?? checkExternalSeoKeywords)(
      [...input.keywords.selected],
      { execution: job.execution, input: seoInput, analysis: job.checkpoints.analysis },
    );
    if (hasBlockingSeoKeywordConflict(keywordCheck)) {
      const rejectedKeywords = getBlockingSeoKeywords(keywordCheck);
      throw new SeoKeywordConflictError(rejectedKeywords.length ? rejectedKeywords : input.keywords.selected);
    }
    const keywordsCheckpoint = {
      keywords: [...input.keywords.selected],
      reason: input.keywords.reason.trim(),
      check: keywordCheck,
    };

    const imageIds = job.input.images.map((image, idx) => image.id || `image-${idx + 1}`);
    const expandedSearchIntents = expandSearchIntentGroups(input.searchIntentGroups);
    const sizeOptions = resolvedProductProfile ? undefined : normalizeSizeOptionsDeterministically(job);
    const lockedCustomizerAudit = researchState.engineMeta?.customizerAudit;
    if (buildCustomizerControlDigest(job) && !lockedCustomizerAudit) {
      throw new SeoWorkerError("CUSTOMIZER_AUDIT_REQUIRED");
    }
    const etsySource = job.execution.source === "etsy" ? extractEtsySeoContext(job.execution.originalSnapshot) : undefined;
    const verifiedPersonalization = (lockedCustomizerAudit?.auditStatus ?? etsySource?.personalization.auditStatus) === "verified_custom";
    const violations = checkExternalSeoDraft(seoInput, input.draft, job.checkpoints.analysis, verifiedPersonalization);
    if (violations.seoTitle.length) throw new SeoWorkerError("SEO_TITLE_SAME_AS_PRODUCT_TITLE", violations.seoTitle.slice(0, 5));
    if (violations.description.length) throw new SeoWorkerError("SEO_DESCRIPTION_POLICY", violations.description.slice(0, 20));
    if (violations.personalization.length) throw new SeoWorkerError("SEO_PERSONALIZATION_UNVERIFIED", violations.personalization.slice(0, 20));

    if (!dependencies.taxonomyCategoryResolve) {
      throw new SeoWorkerError("CLASSIFICATION_TAXONOMY_UNAVAILABLE");
    }
    let resolvedCategory: TaxonomyCategoryCandidate | null;
    try {
      resolvedCategory = await dependencies.taxonomyCategoryResolve(job.storeId, input.taxonomy.taxonomyCategoryId);
    } catch {
      throw new SeoWorkerError("CLASSIFICATION_TAXONOMY_UNAVAILABLE");
    }
    if (!resolvedCategory?.isLeaf || resolvedCategory.id !== input.taxonomy.taxonomyCategoryId
        || (resolvedProductProfile?.salesPolicy && resolvedCategory.id !== resolvedProductProfile.salesPolicy.categoryId)) {
      throw new SeoWorkerError("CLASSIFICATION_TAXONOMY_INVALID");
    }

    const categoryContext = await loadCategoryMetafields(job, resolvedCategory.id, resolvedProductProfile);
    const preResolved = preResolveCategoryMetafields(categoryContext);
    const mergedMetafieldProposal = mergePreResolvedCategoryMetafields(
      categoryContext,
      preResolved.preResolvedFields,
      input.taxonomy.actionableMetafields,
    );
    const validatedCategoryMetafields = validateCategoryMetafieldProposal(mergedMetafieldProposal, categoryContext, {
      imageIds,
      variantIds: (categoryContext.variantEvidence ?? []).map(entry => entry.id),
    });

    const baseSubmission: Record<string, unknown> = {
      draft: input.draft,
      alts: input.alts,
      ...(sizeOptions ? { sizeOptions } : {}),
      ...(lockedCustomizerAudit ? { customizerAudit: lockedCustomizerAudit } : {}),
      ...(resolvedProductProfile ? { productProfile: resolvedProductProfile } : {}),
    };

    if (job.execution.source === "auto_seo") {
      requireWalletFreeFields(job, { "category.taxonomyCategoryId": resolvedCategory.name });
      const liveTagContext = await loadTagContext(job);
      const firstImageId = imageIds[0] ?? "image-1";
      const personalization = input.personalization ?? {
        hasVisibleCustomizationEvidence: false,
        reason: "No editable buyer placeholder detected on main image.",
      };
      const rawTagging = {
        version: 1 as const,
        sourceHash: liveTagContext.sourceHash,
        personalization: {
          hasVisibleCustomizationEvidence: personalization.hasVisibleCustomizationEvidence,
          imageIds: [firstImageId],
          reason: personalization.reason.trim(),
        },
        searchIntents: expandedSearchIntents,
      };
      const candidateSubmission = {
        ...baseSubmission,
        tagging: rawTagging,
        category: {
          taxonomyCategoryId: resolvedCategory.id,
          reason: input.taxonomy.reason.trim(),
          categoryName: resolvedCategory.name,
          categoryFullName: resolvedCategory.fullName,
          categoryMetafields: validatedCategoryMetafields,
        },
      };
      const walletPolicy = walletContext(job);
      const walletViolations = findPreaureumWalletSubmissionViolations(walletPolicy, candidateSubmission);
      if (walletViolations.length) throw new PreaureumWalletContentError(walletViolations);
      const validatedTagging = validateAutoSeoTags(rawTagging, liveTagContext, imageIds);
      return {
        keywordsCheckpoint,
        submissionCheckpoint: {
          ...candidateSubmission,
          tagging: validatedTagging,
        },
      };
    }

    if (requiresProductClassification(job)) {
      if (!input.classification) throw new SeoWorkerError("CLASSIFICATION_REQUIRED");
      requireWalletFreeFields(job, { "classification.taxonomyCategoryId": resolvedCategory.name });
      let catalog: ClassificationCatalog | undefined;
      try {
        catalog = await dependencies.classificationCatalog?.(job.storeId);
      } catch {
        throw new SeoWorkerError("CLASSIFICATION_CATALOG_UNAVAILABLE");
      }
      if (!catalog) throw new SeoWorkerError("CLASSIFICATION_CATALOG_UNAVAILABLE");

      const effectiveAuditStatus = job.execution.source === "manual" ? "verified_static" : lockedCustomizerAudit?.auditStatus ?? etsySource?.personalization.auditStatus;
      const fixedProductType = resolvedProductProfile?.shopifyProductType;
      const isPersonalized = effectiveAuditStatus === "verified_custom";

      let collections = input.classification.collections;
      if (resolvedProductProfile?.salesPolicy) {
        const eligible = profileCollections(filterEligibleCollections(catalog, fixedProductType).eligibleCollections, resolvedProductProfile.salesPolicy);
        const primary = eligible[0];
        if (!primary) throw new SeoWorkerError("PROFILE_COLLECTION_REQUIRED");
        collections = [{
          collectionId: primary.id,
          evidence: { matchBasis: "physical_product" as const, imageIds: [...resolvedProductProfile.imageIds],
            visualTheme: resolvedProductProfile.visualReason.slice(0, 1000), collectionTheme: primary.title },
        }, ...collections.filter(c => c.collectionId !== primary.id && c.evidence.matchBasis === "visual_theme"
          && eligible.some(entry => entry.id === c.collectionId))];
      }
      const rawClassification = {
        status: "ready" as const,
        collections,
        ...(fixedProductType
          ? { productType: fixedProductType }
          : input.classification.productType
            ? { productType: input.classification.productType.trim() }
            : {}),
        taxonomyCategoryId: resolvedCategory.id,
        reason: input.classification.reason.trim(),
        seoTagProfile: {
          ...input.classification.seoTagProfile,
          isPersonalized,
        },
        searchIntents: expandedSearchIntents,
      };

      const walletPolicy = walletContext(job);
      const walletViolations = findPreaureumWalletSubmissionViolations(walletPolicy, {
        ...baseSubmission,
        classification: rawClassification,
      });
      if (walletViolations.length) throw new PreaureumWalletContentError(walletViolations);

      const validatedClassification: ProductClassification = requireProductClassification(rawClassification, catalog, {
        imageIds,
        requireProductType: true,
        fixedProductType,
        requireTaxonomyCategory: true,
        taxonomyCategory: resolvedCategory,
        customizerAuditStatus: effectiveAuditStatus,
      });

      return {
        keywordsCheckpoint,
        submissionCheckpoint: {
          ...baseSubmission,
          classification: {
            ...validatedClassification,
            categoryMetafields: validatedCategoryMetafields,
          },
        },
      };
    }

    const walletPolicy = walletContext(job);
    const walletViolations = findPreaureumWalletSubmissionViolations(walletPolicy, baseSubmission);
    if (walletViolations.length) throw new PreaureumWalletContentError(walletViolations);
    return {
      keywordsCheckpoint,
      submissionCheckpoint: baseSubmission,
    };
  }

  return {
    async claimWorkspace(
      token: string,
      requestId: string | undefined,
      input: {
        readonly storeId?: string;
        readonly targetCount?: number;
        readonly resumeRunId?: string;
        readonly finishCurrentRun?: boolean;
      },
    ): Promise<StepExecutionResult> {
      const claimed = await repository.claimWorkspace(token, {
        ...(requestId ? { requestId } : {}),
        ...input,
      });
      if (!claimed.lease) {
        const isCompleted = claimed.run?.state === "COMPLETED" || claimed.stopReason === "TARGET_REACHED";
        return {
          envelope: {
            contractVersion: WORKFLOW_CONTRACT_VERSION,
            stage: isCompleted ? "COMPLETED" : "STOPPED",
            storeId: claimed.principal.storeId,
            ...(claimed.run ? { runProgress: toRunProgress(claimed.run) } : {}),
            ...(claimed.stopReason ? { stopReason: claimed.stopReason } : {}),
            nextAction: {
              tool: null,
              instructions: isCompleted
                ? "Run target completed and confirmed in Review."
                : `Queue processing stopped (${claimed.stopReason ?? "STOPPED"}). Report runId and progress for later resume.`,
            },
          },
        };
      }
      return buildInitialWorkspaceStep(token, claimed.lease, claimed.run);
    },

    async beginAssignedJob(token: string, lease: WorkerLease): Promise<StepExecutionResult> {
      const run = await repository.runStatus(token, lease.runId);
      return buildInitialWorkspaceStep(token, lease, run);
    },

    async readRemainingImages(token: string, workToken: string): Promise<StepExecutionResult> {
      const { lease, job } = await repository.resolveWorkToken(token, workToken);
      assertV2WorkerJob(job);
      const { loadedImages, remainingImageIds } = await loadBoundedImagesBatch(token, lease, job);
      const customizerDigest = buildCustomizerControlDigest(job);
      const walletPolicy = walletContext(job);
      const activeProductProfiles = await loadStoreProductProfilesForJob(job);
      const stage = remainingImageIds.length > 0 ? "LOAD_REMAINING_IMAGES" : "OBSERVE_AND_ANALYZE";
      await repository.renewLeaseActivity?.(
        token,
        lease,
        stage === "LOAD_REMAINING_IMAGES" ? WORKER_STAGE_LEASE_MS.loadImages : WORKER_STAGE_LEASE_MS.reasoning,
      );
      return {
        images: loadedImages,
        envelope: {
          contractVersion: WORKFLOW_CONTRACT_VERSION,
          stage,
          storeId: job.storeId,
          workToken: encodeWorkToken(lease),
          jobId: job.id,
          status: job.status,
          nextAction: {
            tool: remainingImageIds.length > 0 ? "job_read_images" : "job_analyze_and_research",
            instructions: compileStageInstructions({
              stage,
              source: job.execution.source,
              hasCustomizerAudit: Boolean(customizerDigest),
              hasPurchasedDesignForm: customizerDigest?.hasPurchasedDesignForm,
              hasWalletPolicy: Boolean(walletPolicy),
              remainingImagesCount: remainingImageIds.length,
              hasProductProfileCatalog: activeProductProfiles.length > 0
                && !productProfilePresetKey(job.execution.source, job.execution.originalSnapshot),
              hasDoormatProfiles: activeProductProfiles.some(profile => isMat(profile.profileKey)),
              hasNotebookProfiles: activeProductProfiles.some(profile => isNotebookProfile(profile.profileKey)),
              hasNivBibleProfile: activeProductProfiles.some(profile => profile.profileKey === NIV_KEY),
            }),
          },
          workspace: { remainingImageIds },
        },
      };
    },

    async analyzeAndResearch(
      token: string,
      workToken: string,
      requestId: string | undefined,
      input: AnalyzeAndResearchInput,
    ): Promise<StepExecutionResult> {
      const mutationKey = computeMutationKey("analyze_and_research", input);
      const previousResult = await repository.readLastAttemptMutation?.(token, workToken, mutationKey);
      if (previousResult) return previousResult as StepExecutionResult;
      const effectiveRequestId = requestId ?? randomUUID();
      const { lease, job } = await repository.resolveWorkToken(token, workToken);
      await repository.renewLeaseActivity?.(token, lease, WORKER_STAGE_LEASE_MS.reasoning);
      assertV2WorkerJob(job);
      const requestPayload = { op: "analyze_and_research", input };
      const replay = await repository.checkpointReceipt(token, lease, effectiveRequestId, requestPayload);
      const latestJob = replay ? await repository.readJob(token, lease) : job;

      let validatedUnderstanding: ReturnType<typeof validateExternalSeoAnalysis>;
      let preparedAnalysis: unknown;
      try {
        validatedUnderstanding = validateExternalSeoAnalysis(latestJob.input, input.analysis);
        const candidate = isRecord(input.analysis) ? input.analysis : {};
        requireGalleryChecks(latestJob.execution.originalSnapshot, candidate.evidence,
          latestJob.input.images.map((image, index) => image.id || `image-${index + 1}`));
        const reasons: ProductIdentityBlockReason[] = [];
        if (candidate.reviewRequired !== false) reasons.push("IDENTITY_REVIEW_REQUIRED");
        if (typeof candidate.confidence !== "number" || !Number.isFinite(candidate.confidence)
          || candidate.confidence < 0 || candidate.confidence > 1) reasons.push("INVALID_IDENTITY_CONFIDENCE");
        else if (candidate.confidence < 0.6) reasons.push("LOW_IDENTITY_CONFIDENCE");
        if (!Array.isArray(candidate.identityCandidates)) reasons.push("MISSING_IDENTITY_CANDIDATES");
        if (!Array.isArray(candidate.excludedSceneEntities)) reasons.push("MISSING_SCENE_EXCLUSIONS");
        const identity = validatedUnderstanding.understanding.physicalProductIdentity.trim();
        if (!identity || identity.toLowerCase() === "unknown") reasons.push("UNKNOWN_PRODUCT_IDENTITY");
        if (reasons.length > 0) throw new SeoWorkerError("PRODUCT_IDENTITY_AMBIGUOUS", reasons);
        preparedAnalysis = isPreaureumHandbagProfile(latestJob.input.storeProfile)
          ? { ...candidate, physicalProductIdentity: identity }
          : input.analysis;
      } catch (error) {
        if (error instanceof SeoWorkerError) throw error;
        throw new SeoWorkerError("INVALID_ANALYSIS");
      }

      requireWalletFreeFields(latestJob, { seeds: input.keywordSeeds });
      const snapshot = latestJob.execution.originalSnapshot;
      const imageEvidenceIds = latestJob.input.images.map((image, idx) => image.id || `image-${idx + 1}`);
      const presetKey = productProfilePresetKey(latestJob.execution.source, snapshot, preparedAnalysis, imageEvidenceIds);
      const activeProductProfiles = await loadStoreProductProfilesForJob(latestJob);
      const lockedPreset = activeProductProfiles.find(profile => profile.profileKey === presetKey);
      if (requiresProfile(latestJob) && (!activeProductProfiles.length || (presetKey && !lockedPreset))) {
        return stopForProfileProblem(token, lease, latestJob);
      }
      let resolvedProductProfile: ResolvedProductProfileSnapshot | undefined;
      if (activeProductProfiles.length > 0) {
        const decision = lockedPreset ? {
          status: "matched" as const, profileKey: lockedPreset.profileKey, confidence: 1,
          imageIds: imageEvidenceIds, usedBreadcrumbFallback: false,
          visualReason: "Store preset selected by the crawler and confirmed gallery options.",
        } : input.productProfileDecision;
        if (!decision) throw new SeoWorkerError("PRODUCT_PROFILE_REQUIRED");
        const allowedImageIds = new Set(imageEvidenceIds);
        if (decision.imageIds.some(id => !allowedImageIds.has(id))) {
          throw new SeoWorkerError("PRODUCT_PROFILE_INVALID");
        }
        if (decision.status === "new_product_type") {
          const breadcrumb = extractSourceBreadcrumb(latestJob);
          const report: NewProductTypeReport = {
            suggestedProductType: decision.suggestedProductType,
            visualReason: decision.visualReason,
            observedBreadcrumb: decision.observedBreadcrumb || breadcrumb?.fullBreadcrumb,
            imageIds: decision.imageIds,
            reportedAt: Date.now(),
          };
          await repository.release(token, lease, {
            code: "NEW_PRODUCT_PROFILE_REQUIRED",
            retryable: false,
            requestId: effectiveRequestId,
          });
          const run = await repository.runStatus(token, lease.runId);
          const hasMoreTarget = run.state === "RUNNING" && run.successful < run.target;
          const stoppedResult: StepExecutionResult = {
            envelope: {
              contractVersion: WORKFLOW_CONTRACT_VERSION,
              stage: "STOPPED",
              storeId: latestJob.storeId,
              jobId: latestJob.id,
              status: "WAITING_INPUT",
              runProgress: toRunProgress(run),
              stopReason: "NEW_PRODUCT_PROFILE_REQUIRED",
              nextAction: {
                tool: hasMoreTarget ? "queue_claim_workspace" : null,
                instructions: `New product type detected (${report.suggestedProductType}) not in store '${latestJob.storeId}' product profiles. Released safely for operator to add a new profile.`,
              },
              workspace: { newProductTypeReport: report },
            },
          };
          await repository.recordLastAttemptMutation?.(token, lease, mutationKey, stoppedResult);
          return stoppedResult;
        }
        if (decision.status === "ambiguous") {
          await repository.release(token, lease, {
            code: "PRODUCT_PROFILE_AMBIGUOUS",
            retryable: false,
            requestId: effectiveRequestId,
          });
          const run = await repository.runStatus(token, lease.runId);
          const hasMoreTarget = run.state === "RUNNING" && run.successful < run.target;
          const stoppedResult: StepExecutionResult = {
            envelope: {
              contractVersion: WORKFLOW_CONTRACT_VERSION,
              stage: "STOPPED",
              storeId: latestJob.storeId,
              jobId: latestJob.id,
              status: "WAITING_INPUT",
              runProgress: toRunProgress(run),
              stopReason: "PRODUCT_PROFILE_AMBIGUOUS",
              nextAction: {
                tool: hasMoreTarget ? "queue_claim_workspace" : null,
                instructions: "Product type could not be disambiguated from images and breadcrumb. Released safely for operator review.",
              },
            },
          };
          await repository.recordLastAttemptMutation?.(token, lease, mutationKey, stoppedResult);
          return stoppedResult;
        }
        const surface = resolveMatSurface(decision.profileKey, latestJob.execution.source, snapshot, preparedAnalysis, imageEvidenceIds);
        if (!surface) return stopForProfileProblem(token, lease, latestJob, {
          code: "PRODUCT_PROFILE_AMBIGUOUS", mutationKey, requestId: effectiveRequestId,
          instructions: "Doormat material conflicts with gallery evidence. Select Regular or Coir Doormat.",
        });
        const selectedKey = isMat(decision.profileKey) ? surface : resolvePreaureumChoice(decision.profileKey, latestJob.execution.source, snapshot, preparedAnalysis, imageEvidenceIds);
        if (!selectedKey) return stopForProfileProblem(token, lease, latestJob, {
          code: "NOTEBOOK_SET_UNCERTAIN", mutationKey, requestId: effectiveRequestId,
          instructions: "Check whether the main product image shows a notebook and pen together in a presentation box.",
        });
        const matchedProfile = activeProductProfiles.find(p => p.profileKey === selectedKey);
        if (!matchedProfile && selectedKey !== decision.profileKey) return stopForProfileProblem(token, lease, latestJob);
        if (!matchedProfile || decision.confidence < 0.75) {
          throw new SeoWorkerError("PRODUCT_PROFILE_INVALID");
        }
        if (!matchedProfile.variants.length) return stopForProfileProblem(token, lease, latestJob);
        resolvedProductProfile = {
          storeId: matchedProfile.storeId,
          profileKey: matchedProfile.profileKey,
          displayName: matchedProfile.displayName,
          shopifyProductType: matchedProfile.shopifyProductType,
          version: matchedProfile.version,
          confidence: decision.confidence,
          imageIds: decision.imageIds,
          visualReason: decision.visualReason,
          usedBreadcrumbFallback: decision.usedBreadcrumbFallback,
          ...(matchedProfile.salesPolicy ? { salesPolicy: matchedProfile.salesPolicy } : {}),
          optionOrder: matchedProfile.optionOrder,
          variants: compileProfileVariants(matchedProfile, latestJob.execution.sourceIdentity),
          descriptionTemplate: withRugSizes(matchedProfile),
        };
      }

      const isCover = resolvedProductProfile?.profileKey === COVER_KEY;
      const isNiv = resolvedProductProfile?.profileKey === NIV_KEY;
      if (isNiv && latestJob.execution.source === "manual") {
        return stopForProfileProblem(token, lease, latestJob, {
          code: "PROFILE_PERSONALIZATION_CONFLICT", mutationKey, requestId: effectiveRequestId,
          instructions: "NIV engraving requires a personalization form. Manual uploads do not yet support it.",
        });
      }
      if (isNiv && !supportsEngravedBible(snapshot, preparedAnalysis)) {
        return stopForProfileProblem(token, lease, latestJob, {
          code: "NIV_EDITION_UNCERTAIN", mutationKey, requestId: effectiveRequestId,
          instructions: "Verify that the sold item is a personalized New International Version Bible and resolve conflicting edition evidence.",
        });
      }
      const isHandbag = resolvedProductProfile?.profileKey === BAG_KEY || resolvedProductProfile?.profileKey === WALLET_KEY;
      if (isRecord(snapshot) && isHandbag && snapshot.handbagBackgroundUnsupported) {
        return stopForProfileProblem(token, lease, latestJob, {
          code: "PREAUREUM_BACKGROUND_UNSUPPORTED", mutationKey, requestId: effectiveRequestId,
          instructions: "Review the background customization before retrying.",
        });
      }
      let customizerAudit: ReturnType<typeof compileCustomizerGraph>;
      try {
        if (isCover && isRecord(snapshot) && snapshot.coverFormIssue
          && !isRecord(snapshot.customizationAuditSource)) {
          throw new Error("PROFILE_PERSONALIZATION_CONFLICT");
        }
        customizerAudit = latestJob.execution.source === "manual" ? undefined : compileCustomizerGraph(latestJob, input.customizerAssessment, resolvedProductProfile ?? false);
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        if (code !== "PROFILE_PERSONALIZATION_CONFLICT" && code !== "NIV_ENGRAVING_OPTIONS_UNSUPPORTED") throw error;
        return stopForProfileProblem(token, lease, latestJob, {
          code, mutationKey, requestId: effectiveRequestId,
          instructions: "Review unresolved choices or dependent personalization fields against the selected profile.",
        });
      }

      const suggestions = await (dependencies.research ?? researchExternalSeo)(
        [...input.keywordSeeds],
        latestJob.settings.language,
      );
      const crawlerResearch = latestJob.execution.source === "auto_seo" ? undefined : buildCrawlerKeywordResearch(
        input.keywordSeeds, suggestions,
        query => findPreaureumWalletReferences(latestJob.input.storeProfile, { query }).length === 0,
      );
      // Keep one bounded lookup against the store corpus, even with a large suggestion pool.
      const candidateQueries = crawlerResearch?.candidates.slice(0, 10) ?? [...new Set([
        ...input.keywordSeeds.map(seed => seed.trim()),
        ...Object.values(suggestions).flatMap(list => list.slice(0, 6).map(item => item.trim())),
      ])].filter(item => item.length > 0 && item.length <= 120).slice(0, 10);

      let blockedKeywords = new Set<string>();
      let usedKeywords: Set<string> | undefined;
      if (candidateQueries.length > 0) {
        try {
          const filteredForWallet = candidateQueries.filter(
            query => findPreaureumWalletReferences(latestJob.input.storeProfile, { query }).length === 0,
          );
          if (filteredForWallet.length > 0) {
            const screen = await (dependencies.checkKeywords ?? checkExternalSeoKeywords)(filteredForWallet, {
              execution: latestJob.execution,
              input: resolvedProductProfile ? buildProfileSeoInput(latestJob.input, resolvedProductProfile) : latestJob.input,
              analysis: preparedAnalysis,
            });
            blockedKeywords = new Set((screen.autoSeoDecision?.discardedKeywords ?? []).map(k => k.toLowerCase()));
            usedKeywords = new Set(screen.conflicts.filter(entry => entry.matches.length > 0).map(entry => entry.keyword.toLowerCase()));
          }
        } catch {
          // Final keyword check still runs strictly at submission.
        }
      }

      if (!dependencies.taxonomyCategorySearch) {
        throw new SeoWorkerError("CLASSIFICATION_TAXONOMY_UNAVAILABLE");
      }
      const seenCategoryIds = new Set<string>();
      const leafCandidates: TaxonomyCategoryCandidate[] = [];
      const policy = resolvedProductProfile?.salesPolicy;
      for (const rawQuery of policy ? [policy.categorySearch] : input.taxonomyQueries) {
        const found = await dependencies.taxonomyCategorySearch(latestJob.storeId, rawQuery);
        for (const cat of found) {
          if (cat.isLeaf && (!policy || cat.id === policy.categoryId) && !seenCategoryIds.has(cat.id)) {
            seenCategoryIds.add(cat.id);
            leafCandidates.push(cat);
          }
        }
      }

      if (policy && !leafCandidates.length) {
        const exact = await dependencies.taxonomyCategoryResolve?.(latestJob.storeId, policy.categoryId);
        if (!exact?.isLeaf || exact.id !== policy.categoryId) throw new SeoWorkerError("CLASSIFICATION_TAXONOMY_UNAVAILABLE");
        leafCandidates.push(exact);
      }
      const preloadedCategoriesMeta: Record<string, {
        readonly categoryName: string;
        readonly categoryFullName: string;
        readonly sourceHash: string;
        readonly preResolvedFields: readonly CategoryMetafieldProposalEntry[];
        readonly actionableFieldIds: readonly string[];
      }> = {};
      const leafCategoriesWithFields: {
        readonly id: string;
        readonly name: string;
        readonly fullName: string;
        readonly metafieldsPreloaded: boolean;
        readonly actionableMetafields?: readonly CategoryMetafieldDefinition[];
        readonly variantEvidence?: CategoryMetafieldContext["variantEvidence"];
        readonly attributeEvidence?: CategoryMetafieldContext["attributeEvidence"];
      }[] = [];

      for (let idx = 0; idx < leafCandidates.length; idx += 1) {
        const leaf = leafCandidates[idx];
        if (!leaf) continue;
        if (idx < MAX_PRELOADED_LEAF_CATEGORIES && dependencies.categoryMetafields) {
          try {
            const mfContext = await loadCategoryMetafields(latestJob, leaf.id, resolvedProductProfile);
            const pre = preResolveCategoryMetafields(mfContext);
            preloadedCategoriesMeta[leaf.id] = {
              categoryName: leaf.name,
              categoryFullName: leaf.fullName,
              sourceHash: mfContext.sourceHash,
              preResolvedFields: pre.preResolvedFields,
              actionableFieldIds: pre.actionableFields.map(field => field.id),
            };
            leafCategoriesWithFields.push({
              id: leaf.id,
              name: leaf.name,
              fullName: leaf.fullName,
              metafieldsPreloaded: true,
              actionableMetafields: pre.actionableFields,
              ...(mfContext.attributeEvidence ? { attributeEvidence: mfContext.attributeEvidence } : {}),
              ...(mfContext.variantEvidence?.length ? { variantEvidence: mfContext.variantEvidence } : {}),
            });
            continue;
          } catch {
            // Fall through to un-preloaded entry; job_inspect_category can retry on demand.
          }
        }
        leafCategoriesWithFields.push({
          id: leaf.id,
          name: leaf.name,
          fullName: leaf.fullName,
          metafieldsPreloaded: false,
        });
      }

      const fixedProductType = resolvedProductProfile?.shopifyProductType;
      let eligibleCollections: readonly FilteredCollectionSummary[] | undefined;
      let existingProductTypes: readonly string[] | undefined;
      if (requiresProductClassification(latestJob)) {
        try {
          const catalog = await dependencies.classificationCatalog?.(latestJob.storeId);
          if (catalog) {
            const filtered = filterEligibleCollections(catalog, fixedProductType).eligibleCollections;
            eligibleCollections = profileCollections(filtered, policy);
            existingProductTypes = catalog.productTypes;
          }
        } catch (error) {
          if (error instanceof Error && error.message === "PROFILE_COLLECTION_REQUIRED") {
            return stopForProfileProblem(token, lease, latestJob, {
              code: "PROFILE_COLLECTION_REQUIRED", mutationKey, requestId: effectiveRequestId,
              instructions: "Check the required collection for the selected product profile before retrying.",
            });
          }
          // Submission will re-verify live catalog availability.
        }
      }

      const excludedLiteralTexts = validatedUnderstanding.understanding.typography.excludedLiteralTexts ?? [];
      const researchCheckpoint: PersistedEngineResearchState = {
        suggestions,
        source: "google_suggest",
        engineMeta: {
          ...(customizerAudit ? { customizerAudit } : {}),
          ...(resolvedProductProfile ? { resolvedProductProfile } : {}),
          excludedLiteralTexts,
          preloadedCategories: preloadedCategoriesMeta,
        },
      };

      if (!replay) {
        await repository.saveCombinedCheckpoints(token, lease, {
          requestId: effectiveRequestId,
          stages: { analysis: preparedAnalysis, research: researchCheckpoint },
          expectedCheckpoints: latestJob.checkpoints,
          requestPayload,
        });
      }

      const etsySource = latestJob.execution.source === "etsy"
        ? extractEtsySeoContext(latestJob.execution.originalSnapshot)
        : undefined;
      const personalizationVerdict = latestJob.execution.source === "manual" ? "verified_static" : customizerAudit?.auditStatus ?? etsySource?.personalization.auditStatus;
      const walletPolicy = walletContext(latestJob, resolvedProductProfile);

      const stepResult: StepExecutionResult = {
        envelope: {
          contractVersion: WORKFLOW_CONTRACT_VERSION,
          stage: "AUTHOR_AND_SUBMIT",
          storeId: latestJob.storeId,
          workToken: encodeWorkToken(lease),
          jobId: latestJob.id,
          status: "IN_PROGRESS",
          nextAction: {
            tool: "job_submit_draft",
            instructions: compileStageInstructions({
              stage: "AUTHOR_AND_SUBMIT",
              source: latestJob.execution.source,
              hasCustomizerAudit: Boolean(customizerAudit),
              hasWalletPolicy: Boolean(walletPolicy),
              personalizationVerdict,
              fixedProductType,
              hasResolvedProductProfile: Boolean(resolvedProductProfile),
              productProfileCopyRules: resolvedProductProfile?.descriptionTemplate.aiCopyRules,
            }),
          },
          authoringContext: {
            ...(latestJob.execution.source === "manual" && isRecord(snapshot) ? { designBrief: snapshot.designBrief } : {}),
            excludedLiteralTexts,
            ...(personalizationVerdict ? { personalizationVerdict } : {}),
            ...(resolvedProductProfile ? {
              resolvedProductProfile: {
                profileKey: resolvedProductProfile.profileKey,
                ...(policy ? { requiredCollectionHandle: policy.requiredCollectionHandle, categoryId: policy.categoryId } : {}),
                displayName: resolvedProductProfile.displayName,
                shopifyProductType: resolvedProductProfile.shopifyProductType,
                variantCount: resolvedProductProfile.variants.length,
                optionValues: summarizeProfileOptionValues(resolvedProductProfile),
                specSummary: summarizeProfileSpecText(resolvedProductProfile).slice(0, 1200),
                aiCopyRules: resolvedProductProfile.descriptionTemplate.aiCopyRules,
                hasPrefixHtml: Boolean(resolvedProductProfile.descriptionTemplate.prefixHtml.trim()),
                hasSuffixHtml: Boolean(resolvedProductProfile.descriptionTemplate.suffixHtml.trim()),
              },
            } : {}),
            keywordResearch: {
              suggestionsBySeed: crawlerResearch?.suggestionsBySeed ?? suggestions,
              screenedCandidates: candidateQueries.map(keyword => ({
                keyword,
                conflict: blockedKeywords.has(keyword.toLowerCase()),
                ...(crawlerResearch && usedKeywords ? { alreadyUsed: usedKeywords.has(keyword.toLowerCase()) } : {}),
              })),
            },
            leafCategories: leafCategoriesWithFields,
            ...(requiresProductClassification(latestJob)
              ? {
                  classificationContext: {
                    ...(fixedProductType ? { fixedProductType } : { existingProductTypes: existingProductTypes ?? [] }),
                    eligibleCollections: eligibleCollections ?? [],
                  },
                }
              : {}),
          },
        },
      };
      await repository.recordLastAttemptMutation?.(token, lease, mutationKey, stepResult);
      return stepResult;
    },

    async inspectCategory(
      token: string,
      workToken: string,
      taxonomyCategoryId: string,
    ): Promise<{
      readonly category: TaxonomyCategoryCandidate;
      readonly actionableMetafields: readonly CategoryMetafieldDefinition[];
      readonly preResolvedCount: number;
      readonly variantEvidence: CategoryMetafieldContext["variantEvidence"];
      readonly attributeEvidence?: CategoryMetafieldContext["attributeEvidence"];
    }> {
      const { lease, job } = await repository.resolveWorkToken(token, workToken);
      assertV2WorkerJob(job);
      await repository.renewLeaseActivity?.(token, lease, WORKER_STAGE_LEASE_MS.reasoning);
      if (!requiresProductClassification(job) && job.execution.source !== "auto_seo") {
        throw new SeoWorkerError("CLASSIFICATION_TAXONOMY_NOT_AVAILABLE");
      }
      const category = await dependencies.taxonomyCategoryResolve?.(job.storeId, taxonomyCategoryId);
      if (!category?.isLeaf || category.id !== taxonomyCategoryId) {
        throw new SeoWorkerError("CLASSIFICATION_TAXONOMY_INVALID");
      }
      const context = await loadCategoryMetafields(job, taxonomyCategoryId);
      const pre = preResolveCategoryMetafields(context);
      return {
        category,
        actionableMetafields: pre.actionableFields,
        preResolvedCount: pre.preResolvedFields.length,
        variantEvidence: context.variantEvidence,
        ...(context.attributeEvidence ? { attributeEvidence: context.attributeEvidence } : {}),
      };
    },

    async submitDraft(
      token: string,
      workToken: string,
      requestId: string | undefined,
      input: SubmitDraftInput,
    ): Promise<StepExecutionResult> {
      const mutationKey = computeMutationKey("submit_draft", input);
      const previousResult = await repository.readLastAttemptMutation?.(token, workToken, mutationKey);
      if (previousResult) return previousResult as StepExecutionResult;
      const effectiveRequestId = requestId ?? randomUUID();
      const { lease, job } = await repository.resolveWorkToken(token, workToken);
      await repository.renewLeaseActivity?.(token, lease, WORKER_STAGE_LEASE_MS.reasoning);
      assertV2WorkerJob(job);
      const requestPayload = { op: "submit_draft", input };
      const replay = await repository.checkpointReceipt(token, lease, effectiveRequestId, requestPayload);
      if (replay) {
        const refreshed = await repository.resolveWorkToken(token, workToken);
        return finalizeAndBuildSubmissionResponse(token, lease, refreshed.job, refreshed.repairCount);
      }

      const { keywordsCheckpoint, submissionCheckpoint } = await buildValidatedSubmissionCheckpoints(job, input);
      const saved = await repository.saveCombinedCheckpoints(token, lease, {
        requestId: effectiveRequestId,
        stages: {
          keywords: keywordsCheckpoint,
          submission: submissionCheckpoint,
        },
        expectedCheckpoints: job.checkpoints,
        requestPayload,
      });

      const updatedJob = await repository.readJob(token, lease);
      const stepResult = await finalizeAndBuildSubmissionResponse(token, lease, updatedJob, saved.repairCount);
      await repository.recordLastAttemptMutation?.(token, lease, mutationKey, stepResult);
      return stepResult;
    },

    async patchDraft(
      token: string,
      workToken: string,
      requestId: string | undefined,
      input: PatchDraftInput,
    ): Promise<StepExecutionResult> {
      const mutationKey = computeMutationKey("patch_draft", input);
      const previousResult = await repository.readLastAttemptMutation?.(token, workToken, mutationKey);
      if (previousResult) return previousResult as StepExecutionResult;
      const effectiveRequestId = requestId ?? randomUUID();
      const { lease, job } = await repository.resolveWorkToken(token, workToken);
      await repository.renewLeaseActivity?.(token, lease, WORKER_STAGE_LEASE_MS.repair);
      assertV2WorkerJob(job);

      if (input.blocker) {
        const code = input.blocker.code.trim();
        if (code === "KEYWORD_CONFLICT" && job.execution.source !== "auto_seo") {
          throw new SeoWorkerError("KEYWORD_REUSE_ALLOWED");
        }
        const collectionIds = [...new Set(input.blocker.collectionIds ?? [])];
        if ((code === "CLASSIFICATION_AMBIGUOUS" && collectionIds.length < 2)
          || (["CLASSIFICATION_RULES_NOT_MET", "CLASSIFICATION_RULES_UNSUPPORTED"].includes(code) && collectionIds.length === 0)) {
          throw new SeoWorkerError("CLASSIFICATION_CANDIDATES_REQUIRED");
        }
        let collectionDetails: { titles: string[]; rules: string[] } | undefined;
        if (code.startsWith("CLASSIFICATION_") && collectionIds.length > 0) {
          try {
            const catalog = await dependencies.classificationCatalog?.(job.storeId);
            const matched = (catalog?.collections ?? []).filter(entry => collectionIds.includes(entry.id));
            collectionDetails = {
              titles: matched.map(entry => entry.title.slice(0, 160)),
              rules: matched.flatMap(entry => {
                const rule = describeCollectionAssignment(entry.assignment);
                return rule ? [`${entry.title.slice(0, 160)} â€” ${rule.slice(0, 300)}`] : [];
              }),
            };
          } catch {
            collectionDetails = { titles: [], rules: [] };
          }
        }
        await repository.release(
          token,
          lease,
          { code, retryable: false, requestId: effectiveRequestId, ...(collectionIds.length > 0 ? { collectionIds } : {}) },
          collectionDetails,
        );
        const run = await repository.runStatus(token, lease.runId);
        const blockerResult: StepExecutionResult = {
          envelope: {
            contractVersion: WORKFLOW_CONTRACT_VERSION,
            stage: "STOPPED",
            storeId: job.storeId,
            jobId: job.id,
            status: "WAITING_INPUT",
            runProgress: toRunProgress(run),
            stopReason: code,
            nextAction: {
              tool: run.state === "RUNNING" && run.successful < run.target ? "queue_claim_workspace" : null,
              instructions: `Product released for operator review (${code}).`,
            },
          },
        };
        await repository.recordLastAttemptMutation?.(token, lease, mutationKey, blockerResult);
        return blockerResult;
      }

      if (!input.patch) throw new SeoWorkerError("PATCH_OR_BLOCKER_REQUIRED");
      const existingKeywords = isRecord(job.checkpoints.keywords) ? job.checkpoints.keywords : undefined;
      const existingSubmission = isRecord(job.checkpoints.submission) ? job.checkpoints.submission : undefined;
      if (!existingKeywords || !existingSubmission) {
        throw new SeoWorkerError("CHECKPOINT_REQUIRED");
      }

      const requestPayload = { op: "patch_draft", input };
      const replay = await repository.checkpointReceipt(token, lease, effectiveRequestId, requestPayload);
      if (replay) {
        const refreshed = await repository.resolveWorkToken(token, workToken);
        return finalizeAndBuildSubmissionResponse(token, lease, refreshed.job, refreshed.repairCount);
      }

      const mergedKeywords = {
        selected: input.patch.keywords?.selected ?? (Array.isArray(existingKeywords.keywords) ? existingKeywords.keywords as string[] : []),
        reason: input.patch.keywords?.reason ?? (typeof existingKeywords.reason === "string" ? existingKeywords.reason : "Preserved keywords"),
      };
      const mergedDraft = {
        ...(isRecord(existingSubmission.draft) ? existingSubmission.draft : {}),
        ...(input.patch.draft ?? {}),
      };
      const mergedAlts = {
        ...(isRecord(existingSubmission.alts) ? existingSubmission.alts as Record<string, string> : {}),
        ...(input.patch.alts ?? {}),
      };

      let existingCategoryId = "";
      let existingCategoryReason = "Preserved category";
      let existingActionableFields: readonly CategoryMetafieldProposalEntry[] = [];
      let existingSearchIntents: readonly SearchIntentGroupInput[] = [];
      let existingPersonalization: SubmitDraftInput["personalization"];
      let existingClassificationInput: DraftClassificationInput | undefined;

      if (job.execution.source === "auto_seo") {
        const savedCat = isRecord(existingSubmission.category) ? existingSubmission.category : {};
        existingCategoryId = typeof savedCat.taxonomyCategoryId === "string" ? savedCat.taxonomyCategoryId : "";
        existingCategoryReason = typeof savedCat.reason === "string" ? savedCat.reason : existingCategoryReason;
        if (isRecord(savedCat.categoryMetafields) && Array.isArray(savedCat.categoryMetafields.fields)) {
          existingActionableFields = categoryMetafieldProposalFromReview(
            savedCat.categoryMetafields as unknown as Parameters<typeof categoryMetafieldProposalFromReview>[0],
          ).fields;
        }
        const savedTagging = isRecord(existingSubmission.tagging) ? existingSubmission.tagging : {};
        if (isRecord(savedTagging.personalization)) {
          existingPersonalization = {
            hasVisibleCustomizationEvidence: Boolean(savedTagging.personalization.hasVisibleCustomizationEvidence),
            reason: typeof savedTagging.personalization.reason === "string" ? savedTagging.personalization.reason : "Preserved verdict",
          };
        }
        if (Array.isArray(savedTagging.searchIntents)) {
          existingSearchIntents = (savedTagging.searchIntents as readonly Record<string, unknown>[]).map(item => ({
            intent: item.intent as SearchIntentGroupInput["intent"],
            imageIds: Array.isArray(item.imageIds) ? item.imageIds as string[] : [],
            reason: String(item.reason ?? ""),
            tags: [String(item.tag ?? "")],
          }));
        }
      } else if (requiresProductClassification(job) && isRecord(existingSubmission.classification)) {
        const savedCls = existingSubmission.classification;
        existingCategoryId = typeof savedCls.taxonomyCategoryId === "string" ? savedCls.taxonomyCategoryId : "";
        existingCategoryReason = typeof savedCls.reason === "string" ? savedCls.reason : existingCategoryReason;
        if (isRecord(savedCls.categoryMetafields) && Array.isArray(savedCls.categoryMetafields.fields)) {
          existingActionableFields = categoryMetafieldProposalFromReview(
            savedCls.categoryMetafields as unknown as Parameters<typeof categoryMetafieldProposalFromReview>[0],
          ).fields;
        }
        if (Array.isArray(savedCls.searchIntents)) {
          existingSearchIntents = (savedCls.searchIntents as readonly Record<string, unknown>[]).map(item => ({
            intent: item.intent as SearchIntentGroupInput["intent"],
            imageIds: Array.isArray(item.imageIds) ? item.imageIds as string[] : [],
            reason: String(item.reason ?? ""),
            tags: [String(item.tag ?? "")],
          }));
        }
        const savedProfile = isRecord(savedCls.seoTagProfile) ? savedCls.seoTagProfile : {};
        existingClassificationInput = {
          collections: Array.isArray(savedCls.collections)
            ? savedCls.collections as DraftClassificationInput["collections"]
            : [],
          ...(typeof savedCls.productType === "string" ? { productType: savedCls.productType } : {}),
          reason: typeof savedCls.reason === "string" ? savedCls.reason : "Preserved classification",
          seoTagProfile: {
            product: String(savedProfile.product ?? ""),
            theme: String(savedProfile.theme ?? ""),
            audience: String(savedProfile.audience ?? ""),
            occasion: String(savedProfile.occasion ?? ""),
          },
        };
      }

      const mergedTaxonomy: DraftTaxonomyInput = {
        taxonomyCategoryId: input.patch.taxonomy?.taxonomyCategoryId ?? existingCategoryId,
        reason: input.patch.taxonomy?.reason ?? existingCategoryReason,
        actionableMetafields: input.patch.taxonomy?.actionableMetafields ?? existingActionableFields,
      };
      const mergedClassification: DraftClassificationInput | undefined = existingClassificationInput || input.patch.classification
        ? {
            collections: input.patch.classification?.collections ?? existingClassificationInput?.collections ?? [],
            ...((input.patch.classification?.productType ?? existingClassificationInput?.productType)
              ? { productType: input.patch.classification?.productType ?? existingClassificationInput?.productType }
              : {}),
            reason: input.patch.classification?.reason ?? existingClassificationInput?.reason ?? "Classification",
            seoTagProfile: input.patch.classification?.seoTagProfile ?? existingClassificationInput?.seoTagProfile ?? {
              product: "",
              theme: "",
              audience: "",
              occasion: "",
            },
          }
        : undefined;

      const reconstructedInput: SubmitDraftInput = {
        keywords: mergedKeywords,
        taxonomy: mergedTaxonomy,
        searchIntentGroups: input.patch.searchIntentGroups ?? existingSearchIntents,
        personalization: input.patch.personalization ?? existingPersonalization,
        ...(mergedClassification ? { classification: mergedClassification } : {}),
        draft: mergedDraft,
        alts: mergedAlts,
      };

      const { keywordsCheckpoint, submissionCheckpoint } = await buildValidatedSubmissionCheckpoints(job, reconstructedInput);
      const saved = await repository.saveCombinedCheckpoints(token, lease, {
        requestId: effectiveRequestId,
        stages: {
          keywords: keywordsCheckpoint,
          submission: submissionCheckpoint,
        },
        expectedCheckpoints: job.checkpoints,
        requestPayload,
      });

      const updatedJob = await repository.readJob(token, lease);
      const stepResult = await finalizeAndBuildSubmissionResponse(token, lease, updatedJob, saved.repairCount);
      await repository.recordLastAttemptMutation?.(token, lease, mutationKey, stepResult);
      return stepResult;
    },
  };
}

export type WorkerWorkflowEngine = ReturnType<typeof createWorkerWorkflowEngine>;

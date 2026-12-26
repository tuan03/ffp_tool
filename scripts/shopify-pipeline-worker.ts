import { createHash } from "node:crypto";
import { setDefaultResultOrder } from "node:dns";
import { hostname } from "node:os";

import { buildClassificationSyncFields, createClassificationCatalogLoader, createTaxonomyCategoryService, manualClassificationCollectionIds, validateLiveProductClassification, validateProductClassification } from "../gateway/seo-worker/product-classification";
import type { StoreConfig } from "../gateway/types";
import type { ProductClassification } from "../gateway/seo-worker/product-classification";
import { createCategoryMetafieldService } from "../gateway/seo-worker/category-metafield-service";
import { buildCategoryMetafieldWrites, revalidateCategoryMetafields } from "../gateway/seo-worker/category-metafields";
import { buildGoogleShoppingMetafields, mergeMetafieldWrites } from "../gateway/seo-worker/google-shopping-metafields";
import { syncGoogleShoppingVariantMetafields } from "../gateway/seo-worker/google-shopping-variant-metafields";
import { applySizeOptionNormalization } from "../gateway/seo-worker/size-option-normalization";
import { applyCustomizerAudit } from "../gateway/seo-worker/customizer-audit";
import { startReviewImageUploadWorker } from "./review-image-upload-worker";
import { createPipelineHealth, shutdownPipeline, waitForCoordinator } from "./pipeline-worker-lifecycle";
import { acquireCustomGptSync, finishFailedCustomGptSync } from "./custom-gpt-sync-guard";
import { createDuplicateCheckGuard, resolvePipelineStoreProfile } from "./pipeline-store-profile";
import { resolvePipelineVendor } from "./pipeline-vendor";
import { SeoGatewayRequestError, isRetryableSeoGatewayError, settleSeoEnqueueConflict, recoverUncertainSeoEnqueue } from "./pipeline-seo-handoff";
import { findExistingAmazonProducts, verifyAmazonAsinSearchable } from "./pipeline-amazon-duplicates";
import { applyEtsyGalleryCatalog, etsyCrawlEvidenceBlockers } from "./pipeline-etsy-evidence";
import { findExistingEtsyProducts, verifyEtsyListingSearchable } from "./pipeline-etsy-duplicates";
import type { GptSeoJob } from "../src/modules/custom-gpt-seo";
import type { SeoContentDetailedOutput } from "../src/modules/seo-content";
import { bindExternalSeoProduct } from "../src/modules/seo-content";
import { PostgresSeoContentRuntime } from "../src/modules/seo-content/server";

import {
  loadLocalEnv,
  loadRuntimeStores,
  startGatewayServer,
  ShopifyGraphqlClient,
  CompositeTokenProvider,
  InMemoryThrottleManager,
} from "../gateway/index";
import { getAutoSeoDatabaseUrl } from "../gateway/auto-seo-database-url";
import { productProfilePresetKey } from "../gateway/product-profiles";
import {
  normalizeCustomizationProduct,
  type CrawlProduct,
} from "../src/modules/customization-normalizer";
import {
  createShopifyGatewayAdapter,
  createModuleApiRunner,
  resolveShopifyProductForSync,
  type ShopifyFilesStageBinaryResponse,
} from "../src/modules/module-api";
import {
  fromCustomizationNormalizerProduct,
  prepareShopifySyncProduct,
  validateEtsyVariantLimits,
  syncSingleProduct,
  type ShopifyManagedResources,
  type ShopifySyncProductInput,
  type ShopifySyncProductResult,
} from "../src/modules/shopify-sync";
import {
  applySeoContentToCustomizationProduct,
  createSeoContentPipelineSummary,
  fromCustomizationProduct,
  fromEtsyCustomizationProduct,
  resolveStoreProfile,
} from "../src/modules/seo-content";

interface PipelineClaim {
  readonly id: string;
  readonly jobId: string;
  readonly taskId: string;
  readonly sourceKey: string;
  readonly productId: string;
  readonly checksum: string;
  readonly seoSourceRevision?: string;
  readonly isRecovery?: boolean;
  readonly attempt: number;
  readonly stage?: "prepare" | "sync" | "publish";
  readonly shopifyResult?: ShopifySyncProductResult;
  readonly externalSeo?: { readonly jobId: string; readonly provider?: "custom_gpt" | "codex_mcp" } | null;
  readonly inputAsin: string;
  readonly product: CrawlProduct;
  readonly review?: {
    readonly seo?: ReturnType<typeof createSeoContentPipelineSummary>;
    readonly imageProcessing?: {
      readonly status: "completed";
      readonly profileSlug: string;
      readonly profileRevision: string;
      readonly processedImages: number;
    };
    readonly assetsNormalized?: number;
    readonly syncGeneration?: number;
    readonly [key: string]: unknown;
  } | null;
  readonly assetsNormalized?: number;
  readonly settings: {
    readonly imageProfileSlug?: string;
    readonly imageProfileRevision?: string | null;
    readonly [key: string]: unknown;
  };
  readonly existingShopify: {
    readonly productId: string;
    readonly productHandle?: string;
    readonly normalizedChecksum: string;
    readonly managedResources?: ShopifyManagedResources;
  } | null;
}

interface ClaimResponse {
  readonly items: readonly PipelineClaim[];
}

const env = {
  ...loadLocalEnv("src/modules/seo-content"),
  ...loadLocalEnv(),
};
const seoEnvironmentKeys = [
  "AI_PROVIDER",
  "AI_MAX_OUTPUT_TOKENS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_GENAI_USE_ENTERPRISE",
  "GEMINI_ANALYSIS_MODEL",
  "GEMINI_MODEL",
  "GEMINI_VISION_CONCURRENCY",
  "GEMINI_REQUEST_CONCURRENCY",
  "SEO_EMBEDDING_CONCURRENCY",
  "SEO_SUGGEST_CONCURRENCY",
  "GEMINI_RETRY_INITIAL_DELAY_MS",
  "GEMINI_MAX_RETRIES",
  "SEO_SEARCH_PROVIDER",
  "SEO_SEARCH_LANGUAGE",
  "SEO_SEARCH_COUNTRY",
  "SEO_EMBEDDING_PROVIDER",
  "SEO_EMBEDDING_MODEL",
  "SEO_CONFLICT_CORPUS_PATH",
  "AUTO_SEO_DATABASE_URL",
  "DATABASE_URL",
  "SEO_CONTENT_PROVIDER",
] as const;
for (const key of seoEnvironmentKeys) {
  if (env[key]) process.env[key] = env[key];
}
if (env.GATEWAY_AUTH_TOKEN) {
  process.env.GATEWAY_AUTH_TOKEN = env.GATEWAY_AUTH_TOKEN;
}
let storeId = env.GATEWAY_STORE_ID?.trim();
process.env.SEO_CONFLICT_CORPUS_PATH = process.env.SEO_CONFLICT_CORPUS_PATH
  || (storeId ? `.runtime/seo-conflict-corpus-${storeId}.json` : ".runtime/seo-conflict-corpus.json");
if (env.SHOPIFY_PROXY_CONFIG || env.AMAZON_CRAWLER_PROXY_CONFIG) {
  env.SHOPIFY_PROXY_CONFIG = env.SHOPIFY_PROXY_CONFIG || env.AMAZON_CRAWLER_PROXY_CONFIG;
  process.env.SHOPIFY_PROXY_CONFIG = env.SHOPIFY_PROXY_CONFIG;
}
const coordinatorUrl = (env.SHOPIFY_PIPELINE_COORDINATOR_URL || "http://127.0.0.1:8766").replace(/\/+$/, "");
const pipelineToken = env.SHOPIFY_PIPELINE_TOKEN?.trim();
const workerCount = Math.max(1, Math.min(16, Number(env.SHOPIFY_PIPELINE_WORKERS || 8)));
const amazonAsinSearchabilityChecks = new Map<string, Promise<void>>();
const etsyListingSearchabilityChecks = new Map<string, Promise<void>>();

async function ensureAmazonAsinSearchable(storeConfig: StoreConfig): Promise<void> {
  const targetStore = storeConfig.storeId;
  const existingCheck = amazonAsinSearchabilityChecks.get(targetStore);
  if (existingCheck) return existingCheck;
  const check = verifyAmazonAsinSearchable(<T>(document: string, variables?: Record<string, unknown>) =>
    duplicateCheckClient.query<T>(storeConfig, document, variables, { skipAuthRetry: true }));
  amazonAsinSearchabilityChecks.set(targetStore, check);
  try {
    await check;
  } catch (error: unknown) {
    amazonAsinSearchabilityChecks.delete(targetStore);
    throw error;
  }
}

async function ensureEtsyListingSearchable(storeConfig: StoreConfig): Promise<void> {
  const targetStore = storeConfig.storeId;
  const existingCheck = etsyListingSearchabilityChecks.get(targetStore);
  if (existingCheck) return existingCheck;
  const check = verifyEtsyListingSearchable(<T>(document: string, variables?: Record<string, unknown>) =>
    duplicateCheckClient.query<T>(storeConfig, document, variables, { skipAuthRetry: true }));
  etsyListingSearchabilityChecks.set(targetStore, check);
  try {
    await check;
  } catch (error: unknown) {
    etsyListingSearchabilityChecks.delete(targetStore);
    throw error;
  }
}
const gatewayPort = Math.max(1, Number(env.GATEWAY_PORT || 3001));
const gatewayUrl = (env.SHOPIFY_GATEWAY_URL || `http://127.0.0.1:${gatewayPort}/api/shopify`).replace(/\/+$/, "");
const proxyCooldownUntil = new Map<string, number>();
const AMAZON_METAFIELD_SCHEMA_VERSION = 3;
let seoPersistence: PostgresSeoContentRuntime | undefined;
let reviewImageWorker: AbortController | undefined;

function getSeoPersistence(): PostgresSeoContentRuntime {
  if (!seoPersistence) throw new Error("SEO Content PostgreSQL runtime is not initialized");
  return seoPersistence;
}

interface PipelineTimings {
  normalizationMs?: number;
  shopifyResolveMs?: number;
  seoInitialMs?: number;
  seoQueueWaitMs?: number;
  seoRebaseMs?: number;
  seoRegistrationMs?: number;
  seoTotalMs?: number;
  imageProcessingMs?: number;
  imageUploadMs?: number;
  shopifySyncMs?: number;
  totalMs?: number;
}

let configuredStores = loadRuntimeStores({ env });
let baseStore = storeId ? configuredStores.find((store) => store.storeId === storeId) : (configuredStores.length > 0 ? configuredStores[0] : undefined);
if (!storeId && baseStore) {
  storeId = baseStore.storeId;
}
const shopAdminHandle = baseStore ? baseStore.shopDomain.replace(/\.myshopify\.com$/i, "") : "";
let proxyStores = storeId
  ? configuredStores.filter(
      (store) => store.storeId.startsWith(`${storeId}--`) && store.proxy?.url && store.proxy.failClosed !== false,
    )
  : [];
let effectiveStores = proxyStores.length > 0 ? proxyStores : (baseStore ? [baseStore] : []);

let gatewayServer: ReturnType<typeof startGatewayServer> | undefined;
const pipelineTokens = new CompositeTokenProvider();
const duplicateGuard = createDuplicateCheckGuard(invalidateShopifyConnection);

function invalidateShopifyConnection(id: string): void {
  pipelineTokens.invalidate(id);
  amazonAsinSearchabilityChecks.delete(id);
  etsyListingSearchabilityChecks.delete(id);
}

const duplicateCheckClient = new ShopifyGraphqlClient({
  tokenProvider: pipelineTokens,
  throttleManager: new InMemoryThrottleManager(),
});
const loadClassificationCatalog = createClassificationCatalogLoader(duplicateCheckClient, id => getPipelineStoreProfile(id).storeConfig);
const taxonomyCategories = createTaxonomyCategoryService(duplicateCheckClient, id => getPipelineStoreProfile(id).storeConfig);
const categoryMetafields = createCategoryMetafieldService(duplicateCheckClient, id => getPipelineStoreProfile(id).storeConfig);

function getPipelineStoreProfile(targetStoreId: string): ReturnType<typeof resolvePipelineStoreProfile> {
  const resolved = resolvePipelineStoreProfile({
    storeId: targetStoreId,
    stores: configuredStores,
    reloadStores: () => loadRuntimeStores({ env: loadLocalEnv() }),
    resolveProfile: resolveStoreProfile,
  });
  for (const previous of configuredStores) {
    const next = resolved.stores.find(store => store.storeId === previous.storeId);
    if (JSON.stringify(previous) !== JSON.stringify(next)) {
      invalidateShopifyConnection(previous.storeId);
      duplicateGuard.reset(previous.storeId);
    }
  }
  configuredStores = [...resolved.stores];
  return resolved;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined).map(
    (key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`,
  ).join(",")}}`;
}

function checksum(value: unknown): string {
  return createHash("sha256").update(canonicalize(value)).digest("hex");
}

function pipelineHeaders(): Record<string, string> {
  return {
    "Content-Type": "application/json",
    ...(pipelineToken ? { "X-Pipeline-Key": pipelineToken } : {}),
  };
}

async function postJson<TResponse>(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<TResponse> {
  const isActivityRequest = path === "/api/v1/internal/product-pipeline/claim" || path.endsWith("/heartbeat");
  const requestSignal = isActivityRequest
    ? signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000)
    : signal;
  const response = await fetch(`${coordinatorUrl}${path}`, {
    method: "POST",
    headers: pipelineHeaders(),
    body: JSON.stringify(body),
    signal: requestSignal,
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message = payload && typeof payload === "object" && "detail" in payload
      ? String((payload as { detail?: unknown }).detail)
      : `Coordinator returned HTTP ${response.status}.`;
    throw new CoordinatorRequestError(message, response.status);
  }
  if (isActivityRequest && isRecord(payload) && (Array.isArray(payload.items) || typeof payload.status === "string")) pipelineHealth.activity();
  return payload as TResponse;
}

async function getJson<TResponse>(path: string): Promise<TResponse> {
  const response = await fetch(`${coordinatorUrl}${path}`, {
    headers: pipelineToken ? { "X-Pipeline-Key": pipelineToken } : {},
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new CoordinatorRequestError(`Coordinator returned HTTP ${response.status}.`, response.status);
  return payload as TResponse;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function replaySeoReviewOutbox(workerId: string): Promise<void> {
  const persistence = getSeoPersistence();
  const deliveries = await persistence.completion.claimPending(workerId, 5);
  for (const delivery of deliveries) {
    const claimPrefix = "seo-review-ready:";
    const claimId = delivery.eventId.startsWith(claimPrefix)
      ? delivery.eventId.slice(claimPrefix.length)
      : "";
    if (!claimId || !delivery.handoffId || !isRecord(delivery.payload)) {
      await persistence.completion.recordDeliveryFailure(
        delivery.eventId,
        workerId,
        "SEO review outbox event is missing its claim ID, handoff ID, or object payload",
        60_000,
      );
      continue;
    }
    try {
      await postJson(
        `/api/v1/internal/product-pipeline/${encodeURIComponent(claimId)}/review-ready`,
        delivery.payload,
      );
      await persistence.completion.markPublished(delivery.handoffId, delivery.eventId);
      console.log(`[Shopify pipeline] Replayed SEO review handoff ${delivery.handoffId}.`);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof CoordinatorRequestError && error.status === 409) {
        const reviews = await getJson<{ readonly items?: readonly { readonly id?: string }[] }>(
          "/api/v1/product-reviews",
        ).catch(() => null);
        if (reviews?.items?.some(item => item.id === claimId)) {
          await persistence.completion.markPublished(delivery.handoffId, delivery.eventId);
          continue;
        }
      }
      const retryDelayMs = Math.min(60_000, 1_000 * (2 ** Math.min(6, delivery.attemptCount)));
      await persistence.completion.recordDeliveryFailure(
        delivery.eventId,
        workerId,
        error instanceof CoordinatorRequestError && error.status === 409
          ? `Coordinator rejected replay because the review-ready endpoint is not idempotent or the claim is stale: ${message}`
          : message,
        retryDelayMs,
      );
    }
  }
}

class CoordinatorRequestError extends Error {
  public constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "CoordinatorRequestError";
  }
}

class PipelineCancelledError extends Error {
  public constructor() {
    super("Product pipeline claim was cancelled.");
    this.name = "PipelineCancelledError";
  }
}

interface ProcessedImageMedia {
  readonly url: string;
  readonly kind?: string;
  readonly sourceAsin?: string;
  readonly alt?: string;
  readonly processedFileToken?: string;
  readonly processedContentType?: string;
  readonly processedUrl?: string;
  readonly [key: string]: unknown;
}

interface ImageProcessingResponse {
  readonly product: CrawlProduct;
  readonly profile: { readonly slug: string; readonly enabled: boolean; readonly revision: string };
  readonly processed: number;
}

async function loadProcessedImage(token: string, signal: AbortSignal): Promise<Buffer> {
  const response = await fetch(
    `${coordinatorUrl}/api/v1/internal/image-processing/files/${encodeURIComponent(token)}`,
    { headers: pipelineToken ? { "X-Pipeline-Key": pipelineToken } : {}, signal },
  );
  if (!response.ok) {
    throw new Error(`Coordinator processed image download failed with HTTP ${response.status}.`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function stageProcessedMedia(
  product: CrawlProduct,
  runner: ReturnType<typeof createModuleApiRunner>,
  proxyStoreId: string,
  requestPrefix: string,
  signal: AbortSignal,
): Promise<CrawlProduct> {
  const stagedMedia: ProcessedImageMedia[] = [];
  for (const [index, rawMedia] of (product.media ?? []).entries()) {
    if (signal.aborted) throw new PipelineCancelledError();
    const media = rawMedia as ProcessedImageMedia;
    if (!media.processedFileToken) {
      stagedMedia.push(media);
      continue;
    }
    const content = await loadProcessedImage(media.processedFileToken, signal);
    const response = await runner({
      storeId: proxyStoreId,
      operation: "files.stageBinary",
      mode: "apply",
      requestId: `${requestPrefix}-image-${index + 1}-${media.processedFileToken.slice(0, 12)}`,
      payload: {
        filename: `${media.processedFileToken}.jpg`,
        mimeType: media.processedContentType || "image/jpeg",
        contentBase64: content.toString("base64"),
      },
    }) as ShopifyFilesStageBinaryResponse;
    if (signal.aborted) throw new PipelineCancelledError();
    stagedMedia.push({
      ...media,
      processedUrl: response.data.resourceUrl,
      processedFileToken: undefined,
      processedContentType: undefined,
    });
  }
  const firstImageByAsin = new Map<string, string>();
  const firstImageByVariantId = new Map<string, string>();
  const processedUrlByOriginalUrl = new Map<string, string>();
  for (const media of stagedMedia) {
    const sourceAsin = typeof media.sourceAsin === "string" ? media.sourceAsin : "";
    const mediaRecord = media as unknown as Record<string, unknown>;
    const sourceVariantId = typeof mediaRecord.sourceVariantId === "string" ? mediaRecord.sourceVariantId : "";
    const originalUrl = typeof media.url === "string" ? media.url.trim() : "";
    const processedUrl = typeof media.processedUrl === "string" ? media.processedUrl : "";
    if (originalUrl && processedUrl && !processedUrlByOriginalUrl.has(originalUrl)) {
      processedUrlByOriginalUrl.set(originalUrl, processedUrl);
    }
    if (sourceAsin && processedUrl && !firstImageByAsin.has(sourceAsin)) {
      firstImageByAsin.set(sourceAsin, processedUrl);
    }
    if (sourceVariantId && processedUrl && !firstImageByVariantId.has(sourceVariantId)) {
      firstImageByVariantId.set(sourceVariantId, processedUrl);
    }
  }
  const variants = Array.isArray(product.variants)
    ? product.variants.map((rawVariant) => {
        if (!rawVariant || typeof rawVariant !== "object") return rawVariant;
        const variant = rawVariant as Record<string, unknown>;
        const sourceAsin = typeof variant.sourceAsin === "string" ? variant.sourceAsin : "";
        if (sourceAsin && firstImageByAsin.has(sourceAsin)) {
          return { ...variant, mediaUrl: firstImageByAsin.get(sourceAsin) };
        }
        const mediaUrl = typeof variant.mediaUrl === "string" ? variant.mediaUrl.trim() : "";
        if (mediaUrl && processedUrlByOriginalUrl.has(mediaUrl)) {
          return { ...variant, mediaUrl: processedUrlByOriginalUrl.get(mediaUrl) };
        }
        const sourceVariantId = typeof variant.sourceVariantId === "string" ? variant.sourceVariantId : "";
        if (sourceVariantId && firstImageByVariantId.has(sourceVariantId)) {
          return { ...variant, mediaUrl: firstImageByVariantId.get(sourceVariantId) };
        }
        return variant;
      })
    : product.variants;
  return { ...product, media: stagedMedia, variants };
}

function stripProcessingTokens(product: CrawlProduct): CrawlProduct {
  return {
    ...product,
    media: (product.media ?? []).map((rawMedia) => {
      const media = { ...rawMedia } as Record<string, unknown>;
      delete media.processedFileToken;
      delete media.processedContentType;
      return media as ProcessedImageMedia;
    }),
  };
}

function productBlockers(product: CrawlProduct): string[] {
  const blockers: string[] = [];
  const sourceVariants = Array.isArray(product.sourceVariants) ? product.sourceVariants : [];
  const failedAsins = sourceVariants.filter((variant) => variant?.diagnostics?.fetchMode === "failed")
    .map((variant) => variant.asin);
  if (failedAsins.length > 0) {
    return [`Amazon crawler could not load child ASIN ${failedAsins.join(", ")} (CAPTCHA or network failure). Retry the crawl after checking the direct browser or proxy connection.`];
  }
  const matrix = product.variantMatrix && typeof product.variantMatrix === "object"
    ? product.variantMatrix as Record<string, unknown>
    : {};
  if (matrix.complete !== true) blockers.push("Variant matrix is incomplete.");
  if (sourceVariants.length === 0) blockers.push("Product has no source variants.");
  if (sourceVariants.some((variant) => {
    if (!variant || typeof variant !== "object") return true;
    return (variant as Record<string, unknown>).price == null;
  })) {
    blockers.push("At least one source variant has no Amazon selling price.");
  }
  const isPendingAiProfile = product.productProfileResolution === "pending_ai";
  const finalVariants = Array.isArray(product.variants) ? product.variants : [];
  if (!isPendingAiProfile && (finalVariants.length === 0 || finalVariants.some((variant) => {
    if (!variant || typeof variant !== "object") return true;
    return (variant as Record<string, unknown>).price == null;
  }))) {
    blockers.push("At least one final variant has no selling price.");
  }
  const warnings = Array.isArray(product.warnings) ? product.warnings : [];
  if (warnings.some((warning) => /customiz.*(?:failed|incomplete|omitted|missing)/i.test(String(warning)))) {
    blockers.push("Amazon Customize data is incomplete.");
  }
  return blockers;
}

async function failClaim(
  claim: PipelineClaim,
  workerId: string,
  error: unknown,
  options?: {
    readonly retryable?: boolean;
    readonly reconciliationRequired?: boolean;
    readonly phase?: "normalization" | "seo" | "image_processing" | "shopify" | "shopify_duplicate_check" | "classification";
    readonly timings?: PipelineTimings;
    readonly createdProductId?: string;
  },
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  const effectiveStoreId = typeof claim.settings?.storeId === "string" && claim.settings.storeId.trim()
    ? claim.settings.storeId.trim()
    : storeId;
  await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/fail`, {
    workerId,
    storeId: effectiveStoreId,
    error: { message, phase: options?.phase, timings: options?.timings },
    retryable: options?.retryable ?? false,
    reconciliationRequired: options?.reconciliationRequired ?? false,
    ...(options?.createdProductId ? { createdProductId: options.createdProductId } : {}),
  });
}

function logPhase(sourceKey: string, phase: string, elapsedMs: number): void {
  console.info(`[Shopify pipeline] ${sourceKey} ${phase} ${elapsedMs}ms`);
}

function isProxyOrNetworkFailure(message: string): boolean {
  return /proxy|network|fetch failed|socket|connect|econn|etimedout|timeout|tunnell?/i.test(message);
}

async function processClaim(
  claim: PipelineClaim,
  workerId: string,
  proxyStoreId: string,
  proxyProfile: string,
): Promise<void> {
  const pipelineStartedAt = Date.now();
  const timings: PipelineTimings = {};
  const cancellationController = new AbortController();
  const throwIfCancelled = (): void => {
    if (cancellationController.signal.aborted) throw new PipelineCancelledError();
  };
  const isSyncStage = claim.stage === "sync" || claim.stage === "publish";
  const isEtsyClaim = claim.sourceKey.toLowerCase().startsWith("etsy:") || claim.product.sourcePlatform === "etsy";
  const targetStore = typeof claim.settings.storeId === "string" ? claim.settings.storeId : storeId;
  const gptBase = new URL("/api/v1/gpt-seo/admin/", gatewayUrl);
  async function gptRequest<T>(route: string, body?: unknown): Promise<T> {
    const url = new URL(route, gptBase);
    url.searchParams.set("storeId", targetStore || "");
    const response = await fetch(url, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", "x-gateway-key": env.GATEWAY_AUTH_TOKEN || "" }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000) });
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const message = isRecord(payload) && isRecord(payload.error) && typeof payload.error.message === "string"
        ? payload.error.message
        : `GPT SEO gateway returned ${response.status}`;
      const code = isRecord(payload) && isRecord(payload.error) && typeof payload.error.code === "string"
        ? payload.error.code : "GPT_SEO_REQUEST_FAILED";
      throw new SeoGatewayRequestError(code, response.status, message);
    }
    return payload as T;
  }
  let gptSyncToken: string | undefined;
  let externalSeoExecution: SeoContentDetailedOutput | undefined;
  let externalClassification: unknown;
  let externalSizeOptions: unknown;
  let galleryJob: GptSeoJob | undefined;
  let externalCustomizerAudit: unknown;
  let baseNormalizedProduct = claim.product;
  let assetsNormalized = Number(claim.review?.assetsNormalized ?? claim.assetsNormalized ?? 0);
  const skipExistingSeoProduct = async (): Promise<boolean> => {
    const response = await postJson<{ readonly status: string }>(
      `/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/skip-existing-seo`, { workerId },
    );
    return response.status === "skipped";
  };
  const recoverExternalSeo = async (): Promise<boolean> => {
    const response = await postJson<{ readonly status: string }>(
      `/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/recover-external-seo`,
      { workerId }, AbortSignal.timeout(2_000),
    );
    return response.status === "recovered";
  };
  if (!isSyncStage) {
    if (!claim.externalSeo) {
      try {
        if (claim.attempt > 1 && await recoverExternalSeo()) return;
        if (await skipExistingSeoProduct()) return;
      } catch (error: unknown) {
        await failClaim(claim, workerId, error, { retryable: true, phase: "seo", timings });
        return;
      }
    }
    if (claim.externalSeo) {
      try {
        if (!env.GATEWAY_AUTH_TOKEN) throw new Error("GATEWAY_AUTH_TOKEN_REQUIRED_FOR_CRAWLER_CODEX_QUEUE");
        const externalJob = await gptRequest<GptSeoJob>(`job?jobId=${encodeURIComponent(claim.externalSeo.jobId)}`);
        if (externalJob.status === "CANCELLED" || externalJob.status === "FAILED") {
          await failClaim(claim, workerId, new Error(`GPT SEO job ${externalJob.status.toLowerCase()}: ${externalJob.error || "operator action required"}`), { retryable: false, phase: "seo", timings });
          return;
        }
        if (externalJob.status !== "REVIEW_READY") {
          await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/external-seo`, {
            workerId,
            externalJobId: externalJob.id,
            provider: externalJob.settings.provider,
          });
          return;
        }
        galleryJob = externalJob;
        externalSeoExecution = externalJob.result as SeoContentDetailedOutput;
        externalClassification = (externalJob.checkpoints.submission as Record<string, unknown> | undefined)?.classification;
        externalSizeOptions = (externalJob.checkpoints.submission as Record<string, unknown> | undefined)?.sizeOptions;
        externalCustomizerAudit = (externalJob.checkpoints.submission as Record<string, unknown> | undefined)?.customizerAudit;
      } catch (error) {
        await failClaim(claim, workerId, error, { retryable: isRetryableSeoGatewayError(error), phase: "seo", timings });
        return;
      }
    } else if (!claim.isRecovery && claim.sourceKey.startsWith("amazon:")) {
      const duplicateCheckHeartbeat = setInterval(() => {
        void postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/heartbeat`, { workerId })
          .then((response: unknown) => {
            if (isRecord(response) && response.status === "cancelled") cancellationController.abort();
          }).catch(() => cancellationController.abort());
      }, 20_000);
      try {
        const initial = getPipelineStoreProfile(targetStore);
        const matches = await duplicateGuard.run(targetStore, async isRetry => {
          const { storeConfig } = isRetry ? getPipelineStoreProfile(targetStore) : initial;
          if (!storeConfig) throw new Error(`STORE_REQUIRED:${targetStore}`);
          await ensureAmazonAsinSearchable(storeConfig);
          return findExistingAmazonProducts({
            product: claim.product,
            isSearchabilityVerified: true,
            query: <T>(document: string, variables?: Record<string, unknown>) =>
              duplicateCheckClient.query<T>(storeConfig, document, variables, { skipAuthRetry: true }),
          });
        });
        throwIfCancelled();
        if (matches.length > 0) {
          await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/skip-existing-shopify`, {
            workerId, matches,
          });
          return;
        }
      } catch (error: unknown) {
        await failClaim(claim, workerId, error, { retryable: !(error instanceof Error && error.message === "SHOPIFY_AUTH_HOLD"), phase: "shopify_duplicate_check", timings });
        return;
      } finally {
        clearInterval(duplicateCheckHeartbeat);
      }
    } else if (!claim.isRecovery && isEtsyClaim) {
      const duplicateCheckHeartbeat = setInterval(() => {
        void postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/heartbeat`, { workerId })
          .then((response: unknown) => {
            if (isRecord(response) && response.status === "cancelled") cancellationController.abort();
          }).catch(() => cancellationController.abort());
      }, 20_000);
      try {
        const initial = getPipelineStoreProfile(targetStore);
        const matches = await duplicateGuard.run(targetStore, async isRetry => {
          const { storeConfig } = isRetry ? getPipelineStoreProfile(targetStore) : initial;
          if (!storeConfig) throw new Error(`STORE_REQUIRED:${targetStore}`);
          await ensureEtsyListingSearchable(storeConfig);
          return findExistingEtsyProducts({
            product: claim.product,
            isSearchabilityVerified: true,
            query: <T>(document: string, variables?: Record<string, unknown>) =>
              duplicateCheckClient.query<T>(storeConfig, document, variables, { skipAuthRetry: true }),
          });
        });
        throwIfCancelled();
        if (matches.length > 0) {
          await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/skip-existing-shopify`, {
            workerId, matches,
          });
          return;
        }
      } catch (error: unknown) {
        await failClaim(claim, workerId, error, { retryable: !(error instanceof Error && error.message === "SHOPIFY_AUTH_HOLD"), phase: "shopify_duplicate_check", timings });
        return;
      } finally {
        clearInterval(duplicateCheckHeartbeat);
      }
    }
    if (!claim.externalSeo) {
      const evidenceBlockers = isEtsyClaim ? etsyCrawlEvidenceBlockers(claim.product, claim.settings.etsyPriceProfile)
        : !claim.product.variants?.length && Array.isArray(claim.product.syncBlockers)
          ? claim.product.syncBlockers.filter((reason): reason is string => typeof reason === "string" && !!reason.trim()) : [];
      if (evidenceBlockers.length > 0) {
        await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/attention-review`, {
          workerId, blockers: evidenceBlockers, normalizedProduct: claim.product,
        });
        return;
      }
      if (!isEtsyClaim) {
        const blockers = productBlockers(claim.product);
        if (blockers.length > 0) {
          await failClaim(claim, workerId, new Error(blockers.join(" ")), {
            phase: "normalization",
            timings: { totalMs: Date.now() - pipelineStartedAt },
          });
          return;
        }
      }

      let normalization: ReturnType<typeof normalizeCustomizationProduct>;
      const normalizationStartedAt = Date.now();
      try {
        normalization = normalizeCustomizationProduct(claim.product);
      } catch (error: unknown) {
        timings.normalizationMs = Date.now() - normalizationStartedAt;
        timings.totalMs = Date.now() - pipelineStartedAt;
        await failClaim(claim, workerId, error, { phase: "normalization", timings });
        return;
      }
      timings.normalizationMs = Date.now() - normalizationStartedAt;
      logPhase(claim.sourceKey, "normalization", timings.normalizationMs);
      baseNormalizedProduct = {
        ...normalization.normalizedProduct,
        sourceKey: claim.sourceKey,
      };
      assetsNormalized = normalization.assetsNormalized;
      await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/seo`, {
        workerId,
        normalizedProduct: baseNormalizedProduct,
        seo: { status: "running", assetsNormalized },
      });
      try {
        if (!env.GATEWAY_AUTH_TOKEN) throw new Error("GATEWAY_AUTH_TOKEN_REQUIRED_FOR_CRAWLER_CODEX_QUEUE");
        const { storeProfile } = getPipelineStoreProfile(targetStore);
        if (!storeProfile) throw new Error(`STORE_PROFILE_REQUIRED:${targetStore}`);
        if (claim.existingShopify?.productId) {
          await gptRequest("bind-product", {
            source: isEtsyClaim ? "etsy" : "amazon",
            sourceIdentity: claim.sourceKey,
            productId: claim.existingShopify.productId,
          });
        }
        const externalJob = await gptRequest<GptSeoJob>("enqueue", {
            provider: "codex_mcp",
            source: isEtsyClaim ? "etsy" : "amazon",
            sourceIdentity: claim.sourceKey,
            sourceRevision: claim.seoSourceRevision ?? claim.checksum,
            ...(claim.existingShopify?.productId ? { productId: claim.existingShopify.productId } : {}),
            input: isEtsyClaim
              ? fromEtsyCustomizationProduct(baseNormalizedProduct, storeProfile.niche, storeProfile)
              : fromCustomizationProduct(baseNormalizedProduct, storeProfile.niche, storeProfile),
            original: {
              ...baseNormalizedProduct,
              crawlerPipelineItemId: claim.id,
              ...(typeof claim.settings.useProductProfiles === "boolean"
                ? { crawlerUseProductProfiles: claim.settings.useProductProfiles } : {}),
              crawlerProfileSlug: claim.settings.profileSlug ?? "default",
              ...(baseNormalizedProduct.productProfileResolution === "pending_ai"
                ? {}
                : (!isEtsyClaim && targetStore.toLowerCase().startsWith("jeminise")) || String(baseNormalizedProduct.preset ?? "").startsWith("jeminise_")
                ? {
                    crawlerConfiguredProductType:
                      String(baseNormalizedProduct.preset ?? "").startsWith("jeminise_bedding_")
                        ? "Bedding"
                        : String(baseNormalizedProduct.preset ?? "").startsWith("jeminise_blanket_")
                        ? "Blanket"
                        : claim.settings.productType === "Bedding" || claim.settings.productType === "Blanket"
                        ? claim.settings.productType : baseNormalizedProduct.productType,
                  }
                : (
                    (!isEtsyClaim && targetStore.toLowerCase().startsWith("preaureum"))
                    || claim.settings.profileSlug === "preaurem"
                    || claim.settings.profileSlug === "preaureum"
                    || String(baseNormalizedProduct.preset ?? "").startsWith("preaureum_handbag_")
                  )
                ? {
                    crawlerConfiguredProductType: "Leather Handbag",
                  }
                : String(baseNormalizedProduct.preset ?? "").startsWith("chillgen_")
                ? {
                    crawlerConfiguredProductType:
                      baseNormalizedProduct.preset === "chillgen_doormat_v1"
                        ? "Doormat"
                        : baseNormalizedProduct.preset === "chillgen_kitchen_runner_v1"
                          || baseNormalizedProduct.preset === "chillgen_hallway_runner_v1"
                        ? "Runner Rug"
                        : "Area Rug",
                  }
                : {}),
              ...(!isEtsyClaim ? { crawlerCustomizerAuditVersion: 2 } : {}),
              ...(baseNormalizedProduct.etsyCatalogOnly !== true && (claim.settings.profileSlug ?? "default") === "default" ? { crawlerSizeOptionsVersion: 1 } : {}),
              crawlerClassificationMode: claim.settings.classificationMode ?? (isEtsyClaim ? "automatic" : "manual"),
            },
        });
        if (externalJob.settings.provider !== "codex_mcp") {
          throw new Error("CRAWLER_CODEX_PROVIDER_MISMATCH");
        }
        if (externalJob.status === "CANCELLED" || externalJob.status === "FAILED") {
          await failClaim(claim, workerId, new Error(`GPT SEO job ${externalJob.status.toLowerCase()}: ${externalJob.error || "operator action required"}`), { retryable: false, phase: "seo", timings });
          return;
        }
        if (externalJob.status !== "REVIEW_READY") {
          await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/external-seo`, {
            workerId,
            externalJobId: externalJob.id,
            provider: externalJob.settings.provider,
          });
          return;
        }
        galleryJob = externalJob;
        externalSeoExecution = externalJob.result as SeoContentDetailedOutput;
        externalClassification = (externalJob.checkpoints.submission as Record<string, unknown> | undefined)?.classification;
        externalSizeOptions = (externalJob.checkpoints.submission as Record<string, unknown> | undefined)?.sizeOptions;
        externalCustomizerAudit = (externalJob.checkpoints.submission as Record<string, unknown> | undefined)?.customizerAudit;
      } catch (error) {
        if (await recoverUncertainSeoEnqueue({ error, recover: recoverExternalSeo,
          delay: milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
        })) return;
        try {
          if (await settleSeoEnqueueConflict({ error, verifyAndSkip: skipExistingSeoProduct })) return;
        } catch (conflict: unknown) {
          await failClaim(claim, workerId, conflict, {
            retryable: isRetryableSeoGatewayError(conflict),
            phase: "seo", timings,
          });
          return;
        }
        await failClaim(claim, workerId, error, {
          retryable: isRetryableSeoGatewayError(error),
          phase: "seo", timings,
        });
        return;
      }
    }
  }

  let hasStartedShopifyWrite = false;
  let hasUnresolvedPriorWrite = false;
  const settleFailedSyncPermit = async (): Promise<void> => {
    if (!claim.externalSeo || !gptSyncToken) return;
    hasUnresolvedPriorWrite = await finishFailedCustomGptSync({
      hasStartedWrite: hasStartedShopifyWrite,
      hasUnresolvedPriorWrite,
      finishSync: status => gptRequest("finish-sync", { jobId: claim.externalSeo?.jobId, token: gptSyncToken, status }),
    });
    gptSyncToken = undefined;
  };
  let isDrainingAfterWrite = false;
  const heartbeat = setInterval(() => {
    void postJson<{ status: string }>(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/heartbeat`, {
      workerId,
    }).then((response) => {
      if (response.status === "cancelled") cancellationController.abort();
      if (response.status === "draining") isDrainingAfterWrite = true;
    }).catch((error: unknown) => {
      if (error instanceof CoordinatorRequestError && [404, 409].includes(error.status)) {
        cancellationController.abort();
      }
    });
  }, 2_000);
  heartbeat.unref();

  const claimStoreId = typeof claim.settings?.storeId === "string" && claim.settings.storeId.trim()
    ? claim.settings.storeId.trim()
    : storeId;
  let existingProductId: string | undefined;
  let existingProductHandle: string | undefined;
  let existingManagedResources: ShopifyManagedResources | undefined;
  let finalChecksum: string | undefined;

  try {
    throwIfCancelled();
    const { storeConfig: claimStoreConfig, storeProfile } = getPipelineStoreProfile(claimStoreId);
    if (!storeProfile) throw new Error(`STORE_PROFILE_REQUIRED:${claimStoreId}`);
    const claimAdminHandle = claimStoreConfig?.shopDomain
      ? claimStoreConfig.shopDomain.replace(/\.myshopify\.com$/i, "")
      : claimStoreId;
    const targetProxyStores = configuredStores.filter(
      (store) => store.storeId.startsWith(`${claimStoreId}--`) && store.proxy?.url && store.proxy.failClosed !== false,
    );
    const assignedProxyStore = targetProxyStores.find(
      (store) => store.storeId === proxyStoreId || store.storeId.endsWith(`--${proxyProfile}`),
    );
    const effectiveProxyStoreId = assignedProxyStore?.storeId
      ?? targetProxyStores[0]?.storeId
      ?? claimStoreId;

    const priceAddition = Number(claim.settings?.priceAddition ?? 0);
    const discountPercent = Number(claim.settings?.discountPercent ?? 0);
    const rawCollectionIds = Array.isArray(claim.settings?.collectionIds)
      ? (claim.settings.collectionIds as unknown[]).map(String).map((s) => s.trim()).filter(Boolean)
      : [];
    const legacyCollectionId = typeof claim.settings?.collectionId === "string" && claim.settings.collectionId.trim()
      ? claim.settings.collectionId.trim()
      : undefined;
    if (legacyCollectionId && !rawCollectionIds.includes(legacyCollectionId)) {
      rawCollectionIds.unshift(legacyCollectionId);
    }
    let collectionIds = Array.from(new Set(rawCollectionIds));
    let customProductType = typeof claim.settings?.productType === "string" && claim.settings.productType.trim()
      ? claim.settings.productType.trim()
      : undefined;

    let classification: ProductClassification | undefined;
    if (claim.stage !== "publish" && (claim.settings.classificationMode === "automatic"
      || externalClassification != null || (isSyncStage && claim.review?.classification))) {
      const candidate = isSyncStage ? claim.review?.classification : externalClassification;
      try {
        const catalog = await loadClassificationCatalog(claimStoreId);
        if (isSyncStage && !claimStoreConfig) throw new Error("CLASSIFICATION_STORE_REQUIRED");
        const candidateCategoryId = candidate && typeof candidate === "object" && !Array.isArray(candidate)
          && typeof (candidate as Record<string, unknown>).taxonomyCategoryId === "string"
          ? (candidate as Record<string, unknown>).taxonomyCategoryId as string : undefined;
        const taxonomyCategory = isSyncStage && candidateCategoryId
          ? await taxonomyCategories.resolve(claimStoreId, candidateCategoryId) : undefined;
        classification = isSyncStage && claimStoreConfig
          ? await validateLiveProductClassification({ client: duplicateCheckClient, store: claimStoreConfig, candidate, catalog, taxonomyCategory })
          : validateProductClassification(candidate, catalog);
      } catch {
        classification = { status: "needs_review", reason: "KhÃ´ng táº£i Ä‘Æ°á»£c danh má»¥c store. Kiá»ƒm tra phÃ¢n loáº¡i trÆ°á»›c khi sync." };
      }
      // Shopify computes smart membership from the outgoing product fields.
      collectionIds = [...manualClassificationCollectionIds(classification)];
      customProductType = classification.productType;
      if (isSyncStage && classification.status !== "ready") {
        await failClaim(claim, workerId, new Error(classification.reason), { retryable: false, phase: "classification", timings });
        return;
      }
    }

    const runner = createModuleApiRunner({
      gatewayUrl,
      timeoutMs: 180_000,
      gatewayAuthToken: env.GATEWAY_AUTH_TOKEN,
    });
    if (claim.stage === "publish") {
      const saved = claim.shopifyResult;
      const productId = saved?.productId;
      if (!saved?.success || !productId || !claim.existingShopify) throw new Error("Publication retry requires an existing Shopify checkpoint.");
      await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/complete`, {
        workerId, storeId: claimStoreId, normalizedChecksum: claim.existingShopify.normalizedChecksum,
        normalizedProduct: claim.product, shopify: { ...saved, publication: undefined },
      });
      return;
    }
    const reconciliationWarnings: string[] = [];
    let lastSyncedChecksum: string | undefined;
    if (isSyncStage) {
      const resolveStartedAt = Date.now();
      const resolvedProduct = await resolveShopifyProductForSync({
        runner,
        storeId: effectiveProxyStoreId,
        sourceKey: claim.sourceKey,
        mappedProductId: claim.existingShopify?.productId,
      });
      throwIfCancelled();
      timings.shopifyResolveMs = Date.now() - resolveStartedAt;
      logPhase(claim.sourceKey, "shopify-resolve", timings.shopifyResolveMs);
      if (resolvedProduct.staleMappedProductId && resolvedProduct.match === "source_tag") {
        reconciliationWarnings.push(
          `Stored Shopify product ${resolvedProduct.staleMappedProductId} was missing; recovered source product as ${resolvedProduct.product?.id ?? "unknown"}.`,
        );
      } else if (resolvedProduct.staleMappedProductId && resolvedProduct.match === "none") {
        reconciliationWarnings.push(
          `Stored Shopify product ${resolvedProduct.staleMappedProductId} was missing; created a replacement product.`,
        );
      }
      existingProductId = resolvedProduct.product?.id;
      existingProductHandle = resolvedProduct.product?.handle;
      existingManagedResources = resolvedProduct.match === "mapping"
        ? claim.existingShopify?.managedResources
        : resolvedProduct.product
          ? {
              tags: resolvedProduct.product.tags,
              mediaIds: resolvedProduct.product.images?.flatMap((media) => media.id ? [media.id] : []) ?? [],
              variantIds: resolvedProduct.product.variants.map((variant) => variant.id),
            }
          : undefined;
      lastSyncedChecksum = existingProductId
        ? claim.existingShopify?.normalizedChecksum
        : undefined;
    }

      const storeVendor = resolvePipelineVendor(claim.settings, claimStoreId);
    let seoSummary: ReturnType<typeof createSeoContentPipelineSummary>;
    let imageProcessingSummary: {
      readonly status: "completed";
      readonly profileSlug: string;
      readonly profileRevision: string;
      readonly processedImages: number;
    };
    let shopifyProduct: CrawlProduct;

    if (isSyncStage) {
      if (!claim.review?.seo || !claim.review.imageProcessing) {
        throw new Error("Approved review claim is missing its SEO or image-processing summary.");
      }
      seoSummary = claim.review.seo;
      imageProcessingSummary = claim.review.imageProcessing;
      shopifyProduct = claim.product;
    } else {
      if (!externalSeoExecution) throw new Error("CODEX_SEO_RESULT_REQUIRED");
      const seoExecution = externalSeoExecution;
      let seoProduct: CrawlProduct;
      try {
        const submissionRecord = galleryJob?.checkpoints.submission && typeof galleryJob.checkpoints.submission === "object"
          ? galleryJob.checkpoints.submission as Record<string, unknown>
          : undefined;
        const resolvedProfile = submissionRecord?.productProfile && typeof submissionRecord.productProfile === "object"
          ? submissionRecord.productProfile as {
              readonly profileKey?: string;
              readonly shopifyProductType?: string;
              readonly optionOrder?: readonly string[];
              readonly variants?: CrawlProduct["variants"];
            }
          : undefined;
        // Gallery evidence selects the handbag table first. Only apply the price snapshot
        // for that table, never an inferred wallet option from a different product.
        const catalogProduct = isEtsyClaim && baseNormalizedProduct.etsyCatalogOnly === true
          ? applyEtsyGalleryCatalog(baseNormalizedProduct, galleryJob?.checkpoints.analysis,
              galleryJob?.input.images.map(image => image.id) ?? [])
          : baseNormalizedProduct;
        if (catalogProduct.productProfileResolution === "pending_ai" && !resolvedProfile?.variants?.length) {
          throw new Error("PRODUCT_PROFILE_VARIANTS_REQUIRED");
        }
        const source = isEtsyClaim ? "etsy" : "amazon";
        const lockedPreset = productProfilePresetKey(source, catalogProduct);
        const profilePreset = productProfilePresetKey(source, { preset: resolvedProfile?.profileKey });
        if (resolvedProfile?.variants?.length && lockedPreset !== profilePreset) {
          throw new Error("PRODUCT_PROFILE_PRESET_MISMATCH");
        }
        const firstVariant = resolvedProfile?.variants?.[0];
        const preset = isRecord(firstVariant) && isRecord(firstVariant.metadata)
          ? firstVariant.metadata.preset : undefined;
        const profileAppliedProduct: CrawlProduct = resolvedProfile?.variants?.length
          ? {
              ...catalogProduct,
              variants: resolvedProfile.variants,
              preset: lockedPreset ?? preset ?? catalogProduct.preset,
              productType: resolvedProfile.shopifyProductType ?? catalogProduct.productType,
              ...(resolvedProfile.optionOrder?.length ? { optionOrder: resolvedProfile.optionOrder } : {}),
            }
          : catalogProduct;
        if (resolvedProfile?.shopifyProductType && !customProductType) {
          customProductType = resolvedProfile.shopifyProductType;
        }
        const sizeNormalizedProduct = isEtsyClaim && profileAppliedProduct.etsyCatalogOnly === true
          ? profileAppliedProduct
          : applySizeOptionNormalization(
              profileAppliedProduct,
              (claim.settings.profileSlug ?? "default") === "default" && !resolvedProfile?.variants?.length ? externalSizeOptions : undefined,
            );
        const auditedProduct = isEtsyClaim
          ? sizeNormalizedProduct
          : applyCustomizerAudit(sizeNormalizedProduct, externalCustomizerAudit);
        seoProduct = applySeoContentToCustomizationProduct(
          auditedProduct,
          seoExecution.output,
          { ensureUniqueHandle: true, existingShopifyHandle: existingProductHandle },
        );
        throwIfCancelled();
      } catch (error: unknown) {
        if (cancellationController.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw new PipelineCancelledError();
        }
        timings.totalMs = Date.now() - pipelineStartedAt;
        await failClaim(claim, workerId, error, { retryable: true, phase: "seo", timings });
        return;
      }
      timings.seoInitialMs = 0;
      timings.seoQueueWaitMs = 0;
      timings.seoRebaseMs = 0;
      timings.seoRegistrationMs = 0;
      timings.seoTotalMs = 0;
      logPhase(claim.sourceKey, "seo-and-corpus", timings.seoTotalMs);

      seoSummary = {
        ...createSeoContentPipelineSummary(seoExecution),
        performance: {
          ...seoExecution.metadata.performance,
          stageDurationsMs: seoExecution.metadata.performance?.stageDurationsMs ?? {},
          revisionRetries: 0,
          commitQueueMs: 0,
          commitMs: 0,
        },
      };
      console.log(JSON.stringify({ taskId: claim.id, step: "seo-performance", ...seoSummary.performance }));
      const imageProfileSlug = claim.settings.imageProfileSlug || "default";
      await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/image-processing`, {
        workerId,
        normalizedProduct: seoProduct,
        imageProcessing: { status: "running", profileSlug: imageProfileSlug },
      });

      const imageStartedAt = Date.now();
      let imageResponse: ImageProcessingResponse;
      try {
        imageResponse = await postJson<ImageProcessingResponse>("/api/v1/internal/image-processing/process", {
          product: seoProduct,
          profileSlug: imageProfileSlug,
          profileRevision: claim.settings.imageProfileRevision,
        }, cancellationController.signal);
      } catch (error: unknown) {
        if (cancellationController.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw new PipelineCancelledError();
        }
        timings.imageProcessingMs = Date.now() - imageStartedAt;
        timings.totalMs = Date.now() - pipelineStartedAt;
        await failClaim(claim, workerId, error, { retryable: true, phase: "image_processing", timings });
        return;
      }
      timings.imageProcessingMs = Date.now() - imageStartedAt;
      throwIfCancelled();
      imageProcessingSummary = {
        status: "completed",
        profileSlug: imageResponse.profile.slug,
        profileRevision: imageResponse.profile.revision,
        processedImages: imageResponse.processed,
      };
      shopifyProduct = imageResponse.product;
      await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/image-processing`, {
        workerId,
        normalizedProduct: shopifyProduct,
        imageProcessing: imageProcessingSummary,
      });
      logPhase(claim.sourceKey, "image-processing", timings.imageProcessingMs);
      const reviewPayload = {
        workerId,
        normalizedProduct: shopifyProduct,
        seo: seoSummary,
        imageProcessing: imageProcessingSummary,
        review: {
          ...(classification ? { classification } : {}),
          storeId: claimStoreId,
          assetsNormalized,
          seo: seoSummary,
          imageProcessing: imageProcessingSummary,
        },
      };
      await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/review-ready`, reviewPayload);
      logPhase(claim.sourceKey, "review-ready", Date.now() - pipelineStartedAt);
      return;
    }

    // Validate the actual source identity before computing the no-op checkpoint.
    const preflightInput = prepareShopifySyncProduct(fromCustomizationNormalizerProduct(shopifyProduct, {
      vendor: storeVendor, productType: customProductType,
    }));
    if (preflightInput.etsyVariantProjection) {
      const limits = await runner({ storeId: effectiveProxyStoreId, operation: "products.variantLimits" });
      validateEtsyVariantLimits(preflightInput, limits.data);
    }
    if (classification?.categoryMetafields) {
      try {
        const context = await categoryMetafields.load(claimStoreId, classification.taxonomyCategoryId ?? "", existingProductId);
        classification = { ...classification, categoryMetafields: revalidateCategoryMetafields(classification.categoryMetafields, context) };
      } catch {
        await failClaim(claim, workerId, new Error("Category metafields Ä‘Ã£ thay Ä‘á»•i hoáº·c khÃ´ng thá»ƒ xÃ¡c minh. Kiá»ƒm tra láº¡i báº£n Review trÆ°á»›c khi sync."),
          { retryable: false, phase: "classification", timings });
        return;
      }
    }
    const googleShoppingPlan = buildGoogleShoppingMetafields({
      categoryId: classification?.taxonomyCategoryId,
      categoryMetafields: classification?.categoryMetafields,
      storeProfileId: storeProfile?.profileId,
      storeId: claimStoreId,
      title: shopifyProduct.title,
    });
    finalChecksum = checksum({
      product: shopifyProduct,
      imageProfileRevision: imageProcessingSummary.profileRevision,
      customProductType: customProductType ?? null,
      collectionIds: [...collectionIds].sort(),
      classificationTags: [...(classification?.collectionTags ?? [])].sort(),
      classificationSeoTags: [...(classification?.derivedSeoTags ?? [])].sort(),
      taxonomyCategoryId: classification?.taxonomyCategoryId ?? null,
      categoryMetafields: classification?.categoryMetafields ?? null,
      ...(googleShoppingPlan.variantMetafields.length > 0 ? { googleShoppingPlan } : {}),
      priceAddition,
      discountPercent,
      storeVendor,
      ...(isEtsyClaim
        ? {
            etsyMetafieldSchemaVersion: 1,
            etsyPersonalizationProjection: preflightInput.etsyVariantProjection ?? null,
            etsyListingId: preflightInput.etsyListingId,
          }
        : {
            amazonMetafieldSchemaVersion: AMAZON_METAFIELD_SCHEMA_VERSION,
            amazonParentAsin: preflightInput.amazonParentAsin,
          }),
    });
    // A SKU policy change must not be skipped merely because the crawl payload is unchanged.
    finalChecksum = checksum({
      sourceChecksum: finalChecksum,
      variantSkus: preflightInput.variants?.map(variant => variant.sku) ?? [],
    });
    if (preflightInput.options?.length === 3) {
      finalChecksum = checksum({ sourceChecksum: finalChecksum, shopifyOptionProjectionVersion: 1 });
    }
    finalChecksum = checksum({ sourceChecksum: finalChecksum, shopifyStatus: "DRAFT" });
    const isNoOp = Boolean(existingProductId && lastSyncedChecksum === finalChecksum);
    const parsedSyncGeneration = Number(claim.review?.syncGeneration ?? 0);
    const syncGeneration = Number.isSafeInteger(parsedSyncGeneration) && parsedSyncGeneration >= 0
      ? parsedSyncGeneration
      : 0;
    const syncRequestPrefix = `pipeline-${claim.id}-r${syncGeneration}-${finalChecksum}`;
    if (isNoOp) {
      shopifyProduct = stripProcessingTokens(shopifyProduct);
    }
    if (claim.externalSeo) {
      const jobId = claim.externalSeo.jobId;
      gptSyncToken = await acquireCustomGptSync({
        isApproved: claim.review?.decision === "approved", isCheckpointUnchanged: isNoOp,
        isExplicitReconciliation: syncGeneration > 0,
        readState: async () => {
          const state = await gptRequest<{ token?: string; status: string } | null>(`sync-state?jobId=${encodeURIComponent(jobId)}`);
          hasUnresolvedPriorWrite = Boolean(state && ["UNKNOWN", "SYNCING"].includes(state.status));
          return state;
        },
        saveApproval: () => gptRequest("review-state", { jobId, state: { reviewDecision: "approved", updatedAt: Date.now() } }),
        beginSync: () => gptRequest<{ token: string }>("begin-sync", { jobId }),
      });
    }
    if (!isNoOp && shopifyProduct.media?.some((media) => Boolean((media as ProcessedImageMedia).processedFileToken))) {
      const uploadStartedAt = Date.now();
      try {
        shopifyProduct = await stageProcessedMedia(
          shopifyProduct,
          runner,
          effectiveProxyStoreId,
          syncRequestPrefix,
          cancellationController.signal,
        );
      } catch (error: unknown) {
        if (cancellationController.signal.aborted || error instanceof PipelineCancelledError) throw error;
        timings.imageUploadMs = Date.now() - uploadStartedAt;
        timings.totalMs = Date.now() - pipelineStartedAt;
        await settleFailedSyncPermit();
        await failClaim(claim, workerId, error, { retryable: !hasUnresolvedPriorWrite, reconciliationRequired: hasUnresolvedPriorWrite, phase: "image_processing", timings });
        return;
      }
      timings.imageUploadMs = Date.now() - uploadStartedAt;
      throwIfCancelled();
    }
    logPhase(claim.sourceKey, "image-upload", timings.imageUploadMs ?? 0);
    await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/syncing`, {
      workerId,
      normalizedProduct: shopifyProduct,
      proxyProfile,
      seo: seoSummary,
    });

    let syncResult: ShopifySyncProductResult;
    const syncStartedAt = Date.now();
    if (isNoOp) {
      syncResult = {
        success: true,
        sourceId: shopifyProduct.id,
        productId: existingProductId,
        productHandle: existingProductHandle,
        title: shopifyProduct.title || shopifyProduct.sourceTitle || "Custom Product",
        variantsCount: Array.isArray(shopifyProduct.variants) ? shopifyProduct.variants.length : 0,
        mediaCount: Array.isArray(shopifyProduct.media) ? shopifyProduct.media.length : 0,
        assetsUploadedCount: 0,
        metafieldSet: Boolean(shopifyProduct.customization),
        dryRun: false,
        warnings: [],
        managedResources: existingManagedResources,
        timings: {
          productWriteMs: 0,
          variantsMs: 0,
          assetUploadMs: 0,
          metafieldMs: 0,
          totalMs: 0,
        },
      };
    } else {
      const gateway = createShopifyGatewayAdapter(effectiveProxyStoreId, {
        runner,
        mode: "apply",
        getRequestId: (operation) => `${syncRequestPrefix}-${operation}`,
      });
      const baseInput = fromCustomizationNormalizerProduct(shopifyProduct, {
        vendor: storeVendor,
        productType: customProductType,
      });
      const mergedProductMetafields = mergeMetafieldWrites(
        classification?.categoryMetafields ? buildCategoryMetafieldWrites(classification.categoryMetafields) : [],
        googleShoppingPlan.fallbackCategoryMetafields,
        googleShoppingPlan.productMetafields,
      );
      let syncInput: ShopifySyncProductInput = {
        ...baseInput,
        vendor: storeVendor,
        ...buildClassificationSyncFields({ classification, collectionIds, tags: baseInput.tags ?? [] }),
        ...(mergedProductMetafields.length > 0 ? { metafields: mergedProductMetafields } : {}),
        // With a live store the batched writer below owns all variant fields, including verified category values.
        ...(!claimStoreConfig && googleShoppingPlan.variantMetafields.length > 0 ? { variantMetafields: googleShoppingPlan.variantMetafields } : {}),
        ...(customProductType ? { productType: customProductType } : {}),
      };

      if ((priceAddition > 0 || discountPercent > 0) && baseInput.variants && baseInput.variants.length > 0) {
        const adjustedVariants = baseInput.variants.map((v) => {
          const rawPrice = Number.parseFloat(v.price);
          if (!Number.isFinite(rawPrice)) return v;
          const sellingPrice = rawPrice + priceAddition;
          let compareAtPrice: string | undefined = v.compareAtPrice;
          if (discountPercent > 0 && discountPercent < 100) {
            const calcCompare = sellingPrice / (1 - discountPercent / 100);
            compareAtPrice = calcCompare.toFixed(2);
          }
          return {
            ...v,
            price: sellingPrice.toFixed(2),
            compareAtPrice,
          };
        });
        syncInput = {
          ...syncInput,
          variants: adjustedVariants,
        };
      }

      await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/shopify-write-started`, {
        workerId,
      }, cancellationController.signal);
      hasStartedShopifyWrite = true;

      syncResult = await syncSingleProduct(syncInput, {
        gateway,
        existingProductId,
        existingManagedResources,
      });
      if (!syncResult.success && syncResult.productWriteNotStarted === true) {
        hasStartedShopifyWrite = false;
      }
    }

    if (!isNoOp && syncResult.success && syncResult.productId && claimStoreConfig) {
      try {
        const gsResult = await syncGoogleShoppingVariantMetafields(
          duplicateCheckClient,
          claimStoreConfig,
          syncResult.productId,
          {
            title: shopifyProduct.title,
            preferredFields: googleShoppingPlan.variantMetafields,
            inferAudience: googleShoppingPlan.variantMetafields.length > 0
              || /\b(blankets?|bedding|duvet|quilts?|comforters?)\b/i.test(customProductType ?? (typeof shopifyProduct.productType === "string" ? shopifyProduct.productType : "")),
            audience: classification?.seoTagProfile?.audience,
            tags: classification?.derivedSeoTags ?? shopifyProduct.tags,
          },
        );
        console.log(
          `[Shopify pipeline] Set ${String(gsResult.metafieldsWritten)} Google Shopping variant metafields across ${String(gsResult.variantsCount)} variants for ${syncResult.productId}`,
        );
      } catch (gsError: unknown) {
        const msg = gsError instanceof Error ? gsError.message : String(gsError);
        if (googleShoppingPlan.variantMetafields.length > 0) {
          // Keep the existing partial-write checkpoint path for required apparel fields.
          syncResult = { ...syncResult, success: false, error: msg };
        } else {
          console.warn(`[Shopify pipeline] Optional Google Shopping fields failed for ${syncResult.productId}: ${msg}`);
        }
      }
    }

    if (!isNoOp && syncResult.success && syncResult.productId && collectionIds.length > 0) {
      for (const colId of collectionIds) {
        try {
          await runner({
            storeId: effectiveProxyStoreId,
            operation: "collections.updateMembership",
            payload: {
              collectionId: colId,
              productIdsToAdd: [syncResult.productId],
            },
            mode: "apply",
            requestId: `${syncRequestPrefix}-collection-${colId}`,
          });
          console.log(`[Shopify pipeline] Attached product ${syncResult.productId} to collection ${colId}`);
        } catch (collectionError: unknown) {
          const msg = collectionError instanceof Error ? collectionError.message : String(collectionError);
          console.warn(`[Shopify pipeline] Non-fatal: Failed to attach product to collection ${colId}: ${msg}`);
        }
      }
    }

      if (!syncResult.success) {
        await settleFailedSyncPermit();
        const createdProductId = syncResult.productId;
        if (createdProductId) {
          try {
            // Preserve the Shopify mapping without allowing a retry to no-op after a partial write.
            await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/shopify-checkpoint`, {
              workerId,
              storeId: claimStoreId,
              normalizedChecksum: checksum({ state: "incomplete", finalChecksum }),
              shopify: {
                productId: createdProductId,
                productHandle: syncResult.productHandle,
                managedResources: syncResult.managedResources ?? existingManagedResources ?? {},
              },
            });
          } catch (checkpointErr: unknown) {
            console.warn(`[Shopify pipeline] Failed to post checkpoint for partially created product ${createdProductId}:`, checkpointErr);
          }
        }
        if (isProxyOrNetworkFailure(syncResult.error || "")) {
          proxyCooldownUntil.set(effectiveProxyStoreId, Date.now() + 30_000);
        }
        timings.shopifySyncMs = Date.now() - syncStartedAt;
        timings.totalMs = Date.now() - pipelineStartedAt;
        await failClaim(claim, workerId, new Error(syncResult.error || "Shopify sync failed."), {
          retryable: !(syncResult.reconciliationRequired || hasUnresolvedPriorWrite),
          reconciliationRequired: syncResult.reconciliationRequired || hasUnresolvedPriorWrite,
          phase: "shopify",
          timings,
          createdProductId,
        });
        return;
      }
    timings.shopifySyncMs = Date.now() - syncStartedAt;
    logPhase(claim.sourceKey, "shopify-sync", timings.shopifySyncMs);

    let stopRequested = isDrainingAfterWrite;
    if (syncResult.productId) {
      const checkpoint = await postJson<{ status: string; stopRequested: boolean }>(
        `/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/shopify-checkpoint`, {
        workerId,
        storeId: claimStoreId,
        normalizedChecksum: finalChecksum,
        shopify: {
          productId: syncResult.productId,
          productHandle: syncResult.productHandle,
          managedResources: syncResult.managedResources ?? existingManagedResources ?? {},
        },
      });
      stopRequested = stopRequested || checkpoint.stopRequested;
    }
    if (claim.externalSeo && gptSyncToken) {
      await gptRequest("finish-sync", { jobId: claim.externalSeo.jobId, token: gptSyncToken, status: "SYNCED" });
      gptSyncToken = undefined;
    }
    existingProductId = syncResult.productId ?? existingProductId;
    if (claim.externalSeo && existingProductId && claimStoreId) {
      await bindExternalSeoProduct(
        {
          storeId: claimStoreId,
          source: isEtsyClaim ? "etsy" : "amazon",
          sourceIdentity: claim.sourceKey,
          productId: existingProductId,
        },
        getSeoPersistence().conflictCorpus(claimStoreId),
      );
    }
    existingProductHandle = syncResult.productHandle ?? existingProductHandle;
    existingManagedResources = syncResult.managedResources ?? existingManagedResources;
    timings.totalMs = Date.now() - pipelineStartedAt;

    if (stopRequested) {
      await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/cancelled`, {
        workerId,
      });
      return;
    }

    throwIfCancelled();
    await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/complete`, {
      workerId,
      storeId: claimStoreId,
      normalizedChecksum: finalChecksum,
      normalizedProduct: shopifyProduct,
      shopify: {
        ...syncResult,
        seo: seoSummary,
        imageProcessing: imageProcessingSummary,
        noOp: isNoOp,
        warnings: [...syncResult.warnings, ...reconciliationWarnings],
        storeId: claimStoreId,
        adminUrl: existingProductId
          ? `https://admin.shopify.com/store/${claimAdminHandle}/products/${existingProductId.split("/").pop() ?? ""}`
          : undefined,
        attempts: claim.attempt,
        proxyProfile,
        assetsNormalized,
        timings: { pipeline: timings, shopify: syncResult.timings },
        managedResources: existingManagedResources ?? {},
      },
    });
    logPhase(claim.sourceKey, "total", timings.totalMs);
  } catch (error: unknown) {
    const wasStoppedByCoordinator = error instanceof CoordinatorRequestError && error.status === 409;
    let shouldAcknowledgeStop = error instanceof PipelineCancelledError
      || cancellationController.signal.aborted
      || wasStoppedByCoordinator;
    if (!shouldAcknowledgeStop && hasStartedShopifyWrite) {
      const cancellationState = await postJson<{ status: string }>(
        `/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/heartbeat`,
        { workerId },
      ).catch(() => null);
      shouldAcknowledgeStop = cancellationState?.status === "draining";
    }
    if (shouldAcknowledgeStop) {
      await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/cancelled`, {
        workerId,
      }).catch(() => undefined);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const errObj = (error && typeof error === "object") ? (error as Record<string, unknown>) : undefined;
    const details = (errObj?.details && typeof errObj.details === "object") ? (errObj.details as Record<string, unknown>) : undefined;
    const extractedProductId =
      existingProductId ??
      (typeof details?.createdProductId === "string" ? details.createdProductId : undefined) ??
      (typeof details?.updatedProductId === "string" ? details.updatedProductId : undefined) ??
      (typeof details?.productId === "string" ? details.productId : undefined) ??
      (typeof errObj?.createdProductId === "string" ? errObj.createdProductId : undefined) ??
      (typeof errObj?.productId === "string" ? errObj.productId : undefined) ??
      (() => {
        const match = typeof message === "string" ? message.match(/Product (?:created|updated) \((gid:\/\/shopify\/Product\/[^)]+)\)/) : null;
        return match ? match[1] : undefined;
      })();

    if (isProxyOrNetworkFailure(message)) {
      proxyCooldownUntil.set(proxyStoreId, Date.now() + 30_000);
    }
    const isPartialWrite =
      errObj?.code === "SHOPIFY_PARTIAL_WRITE" ||
      errObj?.code === "SHOPIFY_UNKNOWN_WRITE_STATE" ||
      details?.reconciliationRequired === true ||
      errObj?.reconciliationRequired === true ||
      Boolean(extractedProductId);
    await settleFailedSyncPermit();
    const reconciliationRequired = hasUnresolvedPriorWrite || isPartialWrite || /unknown write state|partial write|reconciliation/i.test(message);
    if (extractedProductId) {
      try {
        await postJson(`/api/v1/internal/product-pipeline/${encodeURIComponent(claim.id)}/shopify-checkpoint`, {
          workerId,
          storeId: claimStoreId,
          normalizedChecksum: checksum({ state: "incomplete", finalChecksum: finalChecksum ?? checksum(claim.product) }),
          shopify: {
            productId: extractedProductId,
            productHandle: existingProductHandle,
            managedResources: existingManagedResources ?? {},
          },
        });
      } catch (checkpointErr: unknown) {
        console.warn(`[Shopify pipeline] Failed to post checkpoint in outer catch for ${extractedProductId}:`, checkpointErr);
      }
    }
    timings.totalMs = Date.now() - pipelineStartedAt;
    await failClaim(claim, workerId, error, {
      retryable: !reconciliationRequired && !message.includes("ETSY_PERSONALIZATION"),
      reconciliationRequired,
      phase: "shopify",
      timings,
      createdProductId: extractedProductId,
    });
  } finally {
    if (claim.externalSeo && gptSyncToken) {
      await gptRequest("finish-sync", { jobId: claim.externalSeo.jobId, token: gptSyncToken, status: hasStartedShopifyWrite || hasUnresolvedPriorWrite ? "UNKNOWN" : "NOT_STARTED" }).catch(() => {
        console.warn("GPT SEO sync state requires reconciliation");
      });
    }
    clearInterval(heartbeat);
  }
}

async function workerLoop(workerIndex: number): Promise<void> {
  const proxyStore = effectiveStores[workerIndex % effectiveStores.length];
  const proxyProfile = storeId && proxyStore.storeId.startsWith(`${storeId}--`)
    ? proxyStore.storeId.slice(`${storeId}--`.length)
    : "direct";
  // Stable across process restarts so a durable review-ready outbox event can
  // finish the Coordinator claim that was created by this worker slot.
  const workerId = `${hostname()}-${workerIndex + 1}`;
  for (;;) {
    try {
      const cooldownRemaining = (proxyCooldownUntil.get(proxyStore.storeId) ?? 0) - Date.now();
      if (cooldownRemaining > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(cooldownRemaining, 5_000)));
        continue;
      }
      await replaySeoReviewOutbox(workerId);
      const claimed = await postJson<ClaimResponse>("/api/v1/internal/product-pipeline/claim", {
        workerId,
        storeId,
        limit: 1,
      });
      const claim = claimed.items[0];
      if (!claim) {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        continue;
      }
      await processClaim(claim, workerId, proxyStore.storeId, proxyProfile);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[Shopify pipeline ${workerIndex + 1}] ${message}`);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  }
}

async function stop(code = 0): Promise<void> {
  await shutdownPipeline({ code,
    abortUploads: () => { try { pipelineHealth.stop(); } finally { reviewImageWorker?.abort(); } },
    closeGateway: () => { gatewayServer?.close(); },
    closePersistence: async () => { await seoPersistence?.close(); },
    exit: code => process.exit(code),
  });
}

process.on("SIGINT", () => { void stop(); });
process.on("SIGTERM", () => { void stop(); });

async function main(): Promise<void> {
  // Amazon image CDN IPv6 connections can reset on Windows while IPv4 succeeds.
  setDefaultResultOrder("ipv4first");
  const databaseUrl = getAutoSeoDatabaseUrl(env);
  if (!databaseUrl) {
    throw new Error("AUTO_SEO_DATABASE_URL or DATABASE_URL is required; SEO Content refuses file or memory fallback in the Pipeline Worker");
  }
  seoPersistence = await PostgresSeoContentRuntime.create({ databaseUrl });
  if (!env.SHOPIFY_GATEWAY_URL) {
    gatewayServer = startGatewayServer({
      port: gatewayPort,
      host: "127.0.0.1",
      authToken: env.GATEWAY_AUTH_TOKEN,
    });
  }
  if (!storeId || !baseStore) {
    console.warn(
      `[Shopify pipeline] ${!storeId ? "GATEWAY_STORE_ID is not configured" : `Shopify store '${storeId}' was not found in server configuration`}. Waiting for store configuration...`,
    );
    while (!storeId || !baseStore) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const freshEnv = loadLocalEnv();
      configuredStores = loadRuntimeStores({ env: freshEnv });
      storeId = (freshEnv.GATEWAY_STORE_ID || process.env.GATEWAY_STORE_ID || (configuredStores.length > 0 ? configuredStores[0].storeId : ""))?.trim();
      baseStore = storeId ? configuredStores.find((store) => store.storeId === storeId) : undefined;
      if (storeId && baseStore) {
        proxyStores = configuredStores.filter(
          (store) => store.storeId.startsWith(`${storeId}--`) && store.proxy?.url && store.proxy.failClosed !== false,
        );
        effectiveStores = proxyStores.length > 0 ? proxyStores : [baseStore];
        console.log(`[Shopify pipeline] Store '${storeId}' detected and configured.`);
        break;
      }
    }
  }
  await waitForCoordinator({ url: coordinatorUrl });
  if (env.REVIEW_IMAGE_DURABLE_UPLOADS === "true") {
    reviewImageWorker = startReviewImageUploadWorker({
      coordinatorUrl, gatewayUrl, pipelineToken: pipelineToken || "", gatewayToken: env.GATEWAY_AUTH_TOKEN || "",
      outputRoot: env.REVIEW_IMAGE_OUTPUT_DIR || ".runtime/review-image/outputs",
    });
  }
  console.log(
    proxyStores.length > 0
      ? `[Shopify pipeline] ${workerCount} workers, ${proxyStores.length} fail-closed proxy profiles, store ${storeId}.`
      : `[Shopify pipeline] ${workerCount} workers running in direct mode (no proxy profiles configured), store ${storeId}.`,
  );
  const workers = Array.from({ length: workerCount }, (_, index) => workerLoop(index));
  await Promise.all(workers);
}

const pipelineHealth = createPipelineHealth({ file: env.FFP_PIPELINE_HEALTH_FILE });

void main().catch(async (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[Shopify pipeline] ${message}`);
  await stop(1);
});

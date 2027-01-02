import { useSyncExternalStore } from "react";

import type {
  AmazonCrawlerHydratedJob,
  AmazonCrawlerJobController,
  AmazonCrawlerJobSnapshot,
  AmazonCrawlerSeoQueueHandoffSummary,
  AmazonCrawlerOutput,
  AmazonCrawlerProduct,
  AmazonCrawlerProgress,
  AmazonCrawlerRunner,
  AmazonCrawlerSettings,
  AmazonCrawlerBatchSkippedInput,
} from "../types";
import { DEFAULT_AMAZON_CRAWLER_SETTINGS } from "../types";
import { firstProductMediaUrl, resolveSelectedProduct } from "./product-selection";
import { watchCrawlerMonitor } from "./crawler-monitor";
import { summarizeInputStops } from "./crawl-status";
import { resolveCrawlerSeoHandoffSummary, resolveInlineCrawlerHandoff } from "./pipeline-status";
import { notifyUser } from "../../../shared/utils";

export type ResultTab = "overview" | "source" | "final" | "customize" | "json";
export type JeminiseProductType = "" | "Bedding" | "Blanket";
export type ChillgenProductType =
  | ""
  | "Rectangular Area Rug"
  | "Round Area Rug"
  | "Shaped Area Rug"
  | "Kitchen Runner"
  | "Hallway Runner"
  | "Doormat"
  | "Coir Doormat";

const VALID_CHILLGEN_PRODUCT_TYPES: ReadonlySet<string> = new Set([
  "Rectangular Area Rug",
  "Round Area Rug",
  "Shaped Area Rug",
  "Kitchen Runner",
  "Hallway Runner",
  "Doormat",
  "Coir Doormat",
]);

function normalizeChillgenProductType(value: unknown): ChillgenProductType {
  return typeof value === "string" && VALID_CHILLGEN_PRODUCT_TYPES.has(value)
    ? (value as ChillgenProductType)
    : "";
}

export interface AmazonCrawlerSessionState {
  urlText: string;
  jeminiseProductType: JeminiseProductType;
  chillgenProductType: ChillgenProductType;
  settings: AmazonCrawlerSettings;
  isAdvancedOpen: boolean;
  isRunning: boolean;
  activeJobId: string | null;
  progress: AmazonCrawlerProgress | null;
  output: AmazonCrawlerOutput | null;
  liveProducts: AmazonCrawlerOutput["products"];
  lastJobId: string | null;
  error: string | null;
  activeTab: ResultTab;
  selectedProductId: string | null;
  selectedMediaUrl: string | null;
  isBatchJsonOpen: boolean;
}

interface PersistedCrawlerSession {
  pricingDraftVersion?: 1;
  urlText: string;
  jeminiseProductType?: JeminiseProductType;
  chillgenProductType?: ChillgenProductType;
  settings: AmazonCrawlerSettings;
  isAdvancedOpen: boolean;
  output: AmazonCrawlerOutput | null;
  liveProducts?: AmazonCrawlerOutput["products"];
  progress?: AmazonCrawlerProgress | null;
  lastJobId?: string | null;
  activeTab: ResultTab;
  selectedProductId: string | null;
  selectedMediaUrl: string | null;
  isBatchJsonOpen: boolean;
  activeJobId: string | null;
}

const STORAGE_KEY = "ffp_amazon_crawler_session_v1";

function useCurrentAmazonZip(settings: AmazonCrawlerSettings): AmazonCrawlerSettings {
  return settings.amazonZip === "10001" ? { ...settings, amazonZip: "90001" } : settings;
}

const DEFAULT_SESSION_STATE: AmazonCrawlerSessionState = {
  urlText: "",
  jeminiseProductType: "",
  chillgenProductType: "",
  settings: DEFAULT_AMAZON_CRAWLER_SETTINGS,
  isAdvancedOpen: false,
  isRunning: false,
  activeJobId: null,
  progress: null,
  output: null,
  liveProducts: [],
  lastJobId: null,
  error: null,
  activeTab: "overview",
  selectedProductId: null,
  selectedMediaUrl: null,
  isBatchJsonOpen: false,
};

function readPersistedSession(): AmazonCrawlerSessionState {
  if (typeof window === "undefined") {
    return { ...DEFAULT_SESSION_STATE };
  }

  try {
    const raw =
      (window.localStorage && window.localStorage.getItem(STORAGE_KEY)) ||
      (window.sessionStorage && window.sessionStorage.getItem(STORAGE_KEY));
    if (!raw) return { ...DEFAULT_SESSION_STATE };

    const parsed = JSON.parse(raw) as Partial<PersistedCrawlerSession>;
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_SESSION_STATE };

    const settings = useCurrentAmazonZip({
      ...DEFAULT_AMAZON_CRAWLER_SETTINGS,
      ...(parsed.settings && typeof parsed.settings === "object" ? parsed.settings : {}),
      ...(parsed.pricingDraftVersion !== 1 ? { priceAddition: 0, discountPercent: 0 } : {}),
    });

    const output = (parsed.output && typeof parsed.output === "object" && Array.isArray((parsed.output as AmazonCrawlerOutput).products))
      ? (parsed.output as AmazonCrawlerOutput)
      : null;

    const liveProducts = Array.isArray(parsed.liveProducts) && parsed.liveProducts.length > 0
      ? (parsed.liveProducts as AmazonCrawlerOutput["products"])
      : (output?.products ? [...output.products] : []);

    const allProducts = (output?.products && output.products.length > 0) ? output.products : liveProducts;
    const selectedProduct = resolveSelectedProduct(allProducts, parsed.selectedProductId ?? null);

    const validTabs: readonly ResultTab[] = ["overview", "source", "final", "customize", "json"];
    const activeTab = parsed.activeTab && validTabs.includes(parsed.activeTab) ? parsed.activeTab : "overview";

    const lastJobId = typeof parsed.lastJobId === "string" && parsed.lastJobId.trim()
      ? parsed.lastJobId.trim()
      : (output?.jobId ?? null);

    return {
      ...DEFAULT_SESSION_STATE,
      urlText: typeof parsed.urlText === "string" ? parsed.urlText : "",
      jeminiseProductType: parsed.jeminiseProductType === "Bedding" || parsed.jeminiseProductType === "Blanket"
        ? parsed.jeminiseProductType : "",
      chillgenProductType: normalizeChillgenProductType(parsed.chillgenProductType),
      settings,
      isAdvancedOpen: typeof parsed.isAdvancedOpen === "boolean" ? parsed.isAdvancedOpen : false,
      output,
      liveProducts,
      lastJobId,
      progress: parsed.progress ?? null,
      activeTab,
      selectedProductId: selectedProduct?.id ?? null,
      selectedMediaUrl: parsed.selectedMediaUrl ?? firstProductMediaUrl(selectedProduct),
      isBatchJsonOpen: typeof parsed.isBatchJsonOpen === "boolean" ? parsed.isBatchJsonOpen : false,
      activeJobId: typeof parsed.activeJobId === "string" ? parsed.activeJobId : null,
    };
  } catch {
    return { ...DEFAULT_SESSION_STATE };
  }
}

function persistSession(state: AmazonCrawlerSessionState): void {
  if (typeof window === "undefined") return;

  const dataToSave: PersistedCrawlerSession = {
    pricingDraftVersion: 1,
    urlText: state.urlText,
    jeminiseProductType: state.jeminiseProductType,
    chillgenProductType: state.chillgenProductType,
    settings: state.settings,
    isAdvancedOpen: state.isAdvancedOpen,
    output: state.output,
    liveProducts: state.liveProducts,
    progress: state.progress,
    lastJobId: state.lastJobId ?? state.output?.jobId ?? null,
    activeTab: state.activeTab,
    selectedProductId: state.selectedProductId,
    selectedMediaUrl: state.selectedMediaUrl,
    isBatchJsonOpen: state.isBatchJsonOpen,
    activeJobId: state.activeJobId,
  };

  const json = JSON.stringify(dataToSave);

  try {
    window.localStorage?.setItem(STORAGE_KEY, json);
  } catch {
    // If quota exceeded in localStorage, save compact version (keep first 40 products)
    try {
      const compact: PersistedCrawlerSession = {
        ...dataToSave,
        output: dataToSave.output
          ? { ...dataToSave.output, products: dataToSave.output.products.slice(0, 40) }
          : null,
        liveProducts: (dataToSave.liveProducts ?? []).slice(0, 40),
      };
      window.localStorage?.setItem(STORAGE_KEY, JSON.stringify(compact));
    } catch {
      // If still quota exceeded, keep minimal metadata with lastJobId so coordinator can rehydrate
      try {
        const minimal: PersistedCrawlerSession = {
          ...dataToSave,
          output: null,
          liveProducts: [],
        };
        window.localStorage?.setItem(STORAGE_KEY, JSON.stringify(minimal));
      } catch {
        // Ignore
      }
    }
  }

  try {
    window.sessionStorage?.setItem(STORAGE_KEY, json);
  } catch {
    // Gracefully handle storage quota or privacy restrictions
  }
}

let sessionState: AmazonCrawlerSessionState = readPersistedSession();
let activeController: AbortController | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getCrawlerSessionState(): AmazonCrawlerSessionState {
  return sessionState;
}

export function subscribeCrawlerSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useAmazonCrawlerSession(): AmazonCrawlerSessionState {
  return useSyncExternalStore(
    subscribeCrawlerSession,
    getCrawlerSessionState,
    getCrawlerSessionState,
  );
}

export function updateCrawlerSession(
  updater:
    | Partial<AmazonCrawlerSessionState>
    | ((prev: AmazonCrawlerSessionState) => Partial<AmazonCrawlerSessionState>),
): void {
  const patch = typeof updater === "function" ? updater(sessionState) : updater;
  sessionState = { ...sessionState, ...patch };
  persistSession(sessionState);
  notifyListeners();
}

export function setCrawlerUrlText(urlText: string): void {
  updateCrawlerSession({ urlText });
}

export function updateCrawlerSetting<K extends keyof AmazonCrawlerSettings>(
  key: K,
  value: AmazonCrawlerSettings[K],
): void {
  updateCrawlerSession((prev) => ({
    settings: {
      ...prev.settings, [key]: value,
      ...(key === "storeId" && typeof value === "string"
        ? { autoSyncAfterSeo: prev.settings.autoSyncByStore?.[value.trim().toLowerCase()] ?? true } : {}),
      ...(key === "autoSyncAfterSeo" && typeof value === "boolean"
        ? { autoSyncByStore: { ...prev.settings.autoSyncByStore, [(prev.settings.storeId ?? "").trim().toLowerCase()]: value } } : {}),
    },
  }));
}

export function setCrawlerActiveTab(activeTab: ResultTab): void {
  updateCrawlerSession({ activeTab });
}

export function selectCrawlerProduct(productId: string): void {
  const products = sessionState.output?.products ?? sessionState.liveProducts;
  const product = products.find((candidate) => candidate.id === productId) ?? null;
  updateCrawlerSession({
    selectedProductId: productId,
    selectedMediaUrl: firstProductMediaUrl(product),
    activeTab: "overview",
  });
}

export function setCrawlerSelectedMediaUrl(url: string | null): void {
  updateCrawlerSession({ selectedMediaUrl: url });
}

export function toggleCrawlerAdvancedOpen(): void {
  updateCrawlerSession((prev) => ({ isAdvancedOpen: !prev.isAdvancedOpen }));
}

export function toggleCrawlerBatchJsonOpen(): void {
  updateCrawlerSession((prev) => ({ isBatchJsonOpen: !prev.isBatchJsonOpen }));
}

export interface StartCrawlerJobOptions {
  managedJobs?: AmazonCrawlerJobController;
  existingShopifyListingIds?: readonly string[];
  runAmazonCrawler: AmazonCrawlerRunner;
  urls: readonly string[];
  settings?: AmazonCrawlerSettings;
  existingShopifyAsins?: readonly string[];
  refreshFamilyAsins?: readonly string[];
  batchSkippedInputs?: readonly AmazonCrawlerBatchSkippedInput[];
  onProducts?: (products: readonly AmazonCrawlerProduct[]) => void;
}

function notifyCrawlCompletion(jobId: string, status: AmazonCrawlerJobSnapshot["status"], storeId: string | undefined,
  summary: AmazonCrawlerSeoQueueHandoffSummary, errorCount: number): void {
  if (status === "cancelled") return;
  const completion = resolveInlineCrawlerHandoff({
    completedJobId: jobId, dismissedJobId: null, isBusy: false,
    storeId: storeId || "capozen", resultStoreId: storeId || "capozen",
    summary,
  });
  const stops = summarizeInputStops(sessionState.progress);
  const hasWarnings = Boolean(stops.title) || completion?.tone !== "success" || errorCount > 0;
  const batch = sessionState.progress?.batch;
  const batchMessage = batch ? `Đã kiểm tra ${sessionState.progress?.completed}/${sessionState.progress?.total} link · ${batch.skippedShopify} link đã có Shopify · ${batch.skippedPipeline} link đang trong Queue/Review · ${batch.covered} link lấy qua link khác${batch.attention ? ` · ${batch.attention} link cần kiểm tra` : ""}. ` : "";
  notifyUser({
    title: stops.title ?? (summary.pending > 0 ? "⚡ Distributed Crawler: Đã nhận dữ liệu, đang bàn giao" : hasWarnings ? "⚡ Distributed Crawler: Phiên cào đã kết thúc" : summary.totalProducts > 0
      ? "⚡ Distributed Crawler: Đã bàn giao SEO Queue" : "⚡ Distributed Crawler: Đã kiểm tra ASIN"),
    message: `${batchMessage}${completion?.label ?? "Phiên cào đã kết thúc."}${errorCount > 0 ? ` · ${errorCount} lỗi crawl` : ""}`,
    type: hasWarnings ? "warning" : "success",
    sound: "chime",
    url: "/amazon-crawler",
    tag: `crawler-finished-${jobId}`,
  });
}

function waitForManagedCrawl(jobs: AmazonCrawlerJobController, jobId: string, settings: AmazonCrawlerSettings,
  signal: AbortSignal, onProgress: (progress: AmazonCrawlerProgress) => void): Promise<AmazonCrawlerJobSnapshot> {
  return new Promise((resolve, reject) => {
    let stop: (() => void) | undefined;
    function cleanup(): void {
      stop?.();
      signal.removeEventListener("abort", abort);
    }
    function abort(): void {
      cleanup();
      reject(new DOMException("Crawl monitoring stopped.", "AbortError"));
    }
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    stop = watchCrawlerMonitor(jobs, { storeId: settings.storeId || "capozen", platform: settings.sourcePlatform ?? "amazon", jobId }, response => {
      if (!response) return;
      const job = response.jobs.find(row => row.jobId === jobId);
      if (!job) {
        reject(new Error("Phiên cào không còn trên coordinator."));
      } else {
        onProgress(job.progress);
        if (["queued", "running", "waiting_captcha", "cancelling"].includes(job.status)) return;
        resolve(job);
      }
      queueMicrotask(cleanup);
    });
  });
}

export async function startCrawlerJob({
  managedJobs,
  existingShopifyListingIds,
  runAmazonCrawler,
  urls,
  settings,
  existingShopifyAsins,
  refreshFamilyAsins,
  batchSkippedInputs,
  onProducts,
}: StartCrawlerJobOptions): Promise<AmazonCrawlerOutput | null> {
  if (urls.length === 0 || sessionState.isRunning) return null;

  const jobSettings = useCurrentAmazonZip(settings ?? sessionState.settings);
  const controller = new AbortController();
  activeController = controller;

  const initialProgress: AmazonCrawlerProgress = {
    phase: "queued",
    completed: 0,
    total: urls.length,
    message: "Đang tạo job...",
    items: urls.map((source) => ({
      source,
      asin: source,
      phase: "queued",
      status: "queued",
      message: "Đang chờ xử lý.",
      variantCompleted: 0,
      variantTotal: 0,
      activeVariants: [],
    })),
  };

  sessionState = {
    ...sessionState,
    isRunning: true,
    error: null,
    output: null,
    liveProducts: [],
    progress: initialProgress,
    settings: jobSettings,
  };
  persistSession(sessionState);
  notifyListeners();

  let didAlertCaptcha = false;

  try {
    const onProgress = (nextProgress: AmazonCrawlerProgress): void => {
      sessionState = { ...sessionState, progress: nextProgress };
      if (nextProgress.phase === "captcha" && !didAlertCaptcha) {
        didAlertCaptcha = true;
        notifyUser({
          title: "⚠️ Amazon Crawler: Cần giải CAPTCHA!",
          message: "Amazon yêu cầu giải CAPTCHA để tiếp tục cào. Vui lòng mở crawler agent để giải.",
          type: "warning",
          sound: "alert",
          url: "/amazon-crawler",
          tag: "amazon-captcha",
        });
      }
      notifyListeners();
    };
    const onJobCreated = (jobId: string): void => {
      sessionState = { ...sessionState, activeJobId: jobId,
        settings: { ...sessionState.settings, priceAddition: 0, discountPercent: 0 } };
      persistSession(sessionState);
      notifyListeners();
    };
    const input = { ...jobSettings, urls, existingShopifyAsins, existingShopifyListingIds, refreshFamilyAsins, batchSkippedInputs };
    if (managedJobs?.submit) {
      const jobId = await managedJobs.submit(input, controller.signal);
      onJobCreated(jobId);
      let finished: AmazonCrawlerJobSnapshot;
      try {
        finished = await waitForManagedCrawl(managedJobs, jobId, jobSettings, controller.signal, onProgress);
      } catch (error) {
        if (controller.signal.aborted && controller.signal.reason !== "coordinator-confirmed") await managedJobs.cancel(jobId);
        throw error;
      }
      updateCrawlerSession({ lastJobId: jobId, activeJobId: null, isRunning: false,
        progress: finished.progress, error: finished.error });
      notifyCrawlCompletion(jobId, finished.status, jobSettings.storeId,
        resolveCrawlerSeoHandoffSummary([], finished.seoQueueHandoff), finished.progress.errors ?? 0);
      return null;
    }
    const crawlerOutput = await runAmazonCrawler({
      input, onProgress, onJobCreated,
      onProducts: (products) => {
        const firstProduct = products[0] ?? null;
        const hasSelectedProduct = sessionState.selectedProductId
          ? products.some((product) => product.id === sessionState.selectedProductId)
          : false;
        sessionState = {
          ...sessionState,
          liveProducts: [...products],
          selectedProductId: hasSelectedProduct
            ? sessionState.selectedProductId
            : firstProduct?.id ?? null,
          selectedMediaUrl: hasSelectedProduct
            ? sessionState.selectedMediaUrl
            : firstProductMediaUrl(firstProduct),
        };
        persistSession(sessionState);
        notifyListeners();
      },
      signal: controller.signal,
    });

    const firstProduct = crawlerOutput.products[0] ?? null;
    sessionState = {
      ...sessionState,
      output: crawlerOutput,
      liveProducts: [...crawlerOutput.products],
      lastJobId: crawlerOutput.jobId,
      isRunning: false,
      activeJobId: null,
      error: null,
      selectedProductId: firstProduct?.id ?? null,
      selectedMediaUrl: firstProductMediaUrl(firstProduct),
      activeTab: "overview",
      isBatchJsonOpen: false,
    };
    persistSession(sessionState);
    notifyListeners();

    notifyCrawlCompletion(crawlerOutput.jobId, crawlerOutput.status, crawlerOutput.settings.storeId,
      resolveCrawlerSeoHandoffSummary(crawlerOutput.products, crawlerOutput.seoQueueHandoff), crawlerOutput.errors.length);

    return crawlerOutput;
  } catch (caught: unknown) {
    const isAbort = caught instanceof DOMException && caught.name === "AbortError";
    const errorMessage =
      isAbort
        ? null
        : caught instanceof Error
          ? caught.message
          : "Không thể chạy Amazon crawler.";

    sessionState = {
      ...sessionState,
      isRunning: false,
      activeJobId: isAbort
        ? null
        : sessionState.activeJobId,
      error: errorMessage,
    };
    persistSession(sessionState);
    notifyListeners();

    if (!(caught instanceof DOMException && caught.name === "AbortError")) {
      notifyUser({
        title: "❌ Distributed Crawler Thất bại",
        message: errorMessage ?? "Không thể chạy Amazon crawler.",
        type: "error",
        sound: "alert",
        url: "/amazon-crawler",
      });
    }

    return null;
  } finally {
    if (activeController === controller) {
      activeController = null;
    }
  }
}

export function abortCrawlerJob(serverConfirmed = false): void {
  if (activeController) {
    sessionState = {
      ...sessionState,
      progress: sessionState.progress
        ? { ...sessionState.progress, message: "Đang yêu cầu coordinator dừng tất cả crawler agent..." }
        : sessionState.progress,
    };
    notifyListeners();
    activeController.abort(serverConfirmed ? "coordinator-confirmed" : undefined);
    activeController = null;
  }
}

export function resetCrawlerOutput(): void {
  sessionState = {
    ...sessionState,
    output: null,
    liveProducts: [],
    progress: null,
    error: null,
    selectedProductId: null,
    selectedMediaUrl: null,
    activeTab: "overview",
    isBatchJsonOpen: false,
  };
  persistSession(sessionState);
  notifyListeners();
}

export function resetCrawlerSettings(): void {
  sessionState = {
    ...sessionState,
    settings: { ...DEFAULT_AMAZON_CRAWLER_SETTINGS },
    jeminiseProductType: "",
    chillgenProductType: "",
  };
  persistSession(sessionState);
  notifyListeners();
}

export function clearCrawlerSession(): void {
  abortCrawlerJob();
  sessionState = { ...DEFAULT_SESSION_STATE };
  if (typeof window !== "undefined") {
    try {
      window.localStorage?.removeItem(STORAGE_KEY);
      window.sessionStorage?.removeItem(STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
  notifyListeners();
}

export function hydrateCrawlerSessionFromJob(hydrated: AmazonCrawlerHydratedJob): void {
  const outputProducts = hydrated.output?.products ?? [];
  const products = hydrated.products.length >= outputProducts.length && hydrated.products.length > 0
    ? hydrated.products
    : outputProducts;
  const firstProduct = products[0] ?? null;
  const hasSelected = sessionState.selectedProductId
    ? products.some((product) => product.id === sessionState.selectedProductId)
    : false;

  const now = new Date().toISOString();
  const fallbackStatus: AmazonCrawlerOutput["status"] =
    hydrated.status === "completed" || hydrated.status === "partial" || hydrated.status === "cancelled" || hydrated.status === "review_pending"
      ? hydrated.status
      : "completed";

  const resolvedOutput: AmazonCrawlerOutput | null = hydrated.output
    ? { ...hydrated.output, products }
    : (products.length > 0 ? {
    version: "1.0",
    jobId: hydrated.jobId,
    status: fallbackStatus,
    startedAt: now,
    completedAt: now,
    settings: hydrated.settings ?? sessionState.settings,
    statistics: {
      requestedInputs: products.length,
      acceptedInputs: products.length,
      rejectedInputs: 0,
      products: products.length,
      sourceVariants: products.reduce((count, product) => count + (product.sourceVariants?.length || 0), 0),
      finalVariants: products.reduce((count, product) => count + (product.variants?.length || 0), 0),
      durationMs: 0,
    },
    products,
    errors: [],
    warnings: [],
    exportFilename: null,
  } : null);

  const isActive = ["queued", "running", "waiting_captcha", "cancelling"].includes(hydrated.status);
  sessionState = {
    ...sessionState,
    lastJobId: hydrated.jobId,
    activeJobId: isActive ? hydrated.jobId : null,
    isRunning: isActive,
    progress: hydrated.progress ?? sessionState.progress,
    output: resolvedOutput,
    liveProducts: [...products],
    selectedProductId: hasSelected ? sessionState.selectedProductId : firstProduct?.id ?? null,
    selectedMediaUrl: hasSelected ? sessionState.selectedMediaUrl : firstProductMediaUrl(firstProduct),
    error: null,
  };
  persistSession(sessionState);
  notifyListeners();
}

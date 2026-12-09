import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { resolveCrawlStatus } from "./crawl-status";
import { CrawlStatusNotice } from "./components/CrawlStatusNotice";
import { CrawlTaskControls } from "./components/CrawlTaskControls";

import { AppIcon } from "../../../shared/components/AppIcon";
import { persistBrowserActiveStoreId } from "../../../shared/active-store";
import { notifyUser } from "../../../shared/utils";

import {
  type AmazonCrawlerCacheClearer,
  type AmazonCrawlerAgentRelease,
  type AmazonCrawlerAgentReleaseLoader,
  type AmazonAsinChecker,
  type AmazonAsinFamilyPreflight,
  type AmazonAsinPreflightMatch,
  type AmazonCrawlerClientSummary,
  type AmazonCrawlerAgentRuntimeConfig,
  type AmazonCrawlerClientsLoader,
  type AmazonCrawlerCommandController,
  type AmazonCrawlerAdmissionGate,
  type AmazonCrawlerAdmissionGateController,
  type AmazonCrawlerAgentCommandSummary,
  type AmazonCrawlerPendingPurgePreview,
  type AmazonCrawlerHandoverHandler,
  type AmazonCrawlerJobController,
  type AmazonCrawlerJobSnapshot,
  type AmazonCrawlerOutput,
  type AmazonCrawlerProgress,
  type AmazonCrawlerStoreCrawlSettings,
  type AmazonCrawlerRunner,
  type AmazonCrawlerSettings,
  type AmazonCrawlerBatchSkippedInput,
  type AmazonCrawlerJobLoader,
  type AmazonCrawlerJobSummary,
  type AmazonCrawlerSyncRetrier,
  type ImageProcessingProfile,
  type ImageProcessingProfileManager,
  type ShopifyAsinFilter,
} from "../types";
import { DEFAULT_AMAZON_CRAWLER_AGENT_CONFIG } from "../types";
import { getAgentVersionStatus } from "../agent-version";
import { createAmazonAsinChecker, createShopifyAsinFilter } from "../service";
import { CrawlerObservability } from "./components/CrawlerObservability";
import { AmazonCrawlerDeadLetterPanel } from "./components/AmazonCrawlerDeadLetterPanel";
import { CrawlerDialog } from "./components/CrawlerDialog";
import { CrawlerCollectionPicker } from "./components/CrawlerCollectionPicker";
import { CrawlerStoreSettings } from "./components/CrawlerStoreSettings";
import { ShopifyAsinFilterPanel } from "./components/ShopifyAsinFilterPanel";
import { EtsyListingPanel } from "./components/EtsyListingPanel";
import type { EtsyCrawlerClient } from "../etsy-types";
import { normalizeEtsyListingId } from "../etsy-input";
import { createEtsyCrawlerClient } from "../service";
import { replaceCrawlerInputWithAsin } from "./asin-filter-input";
import { analyzeCrawlerInput } from "./crawler-input";
import { CrawlerWorkspace } from "./components/CrawlerWorkspace";
import { DiscoveryPanel } from "./components/DiscoveryPanel";
import { createDiscoveryClient, type DiscoveryClient } from "../discovery-client";
import type { CrawlerWorkspaceSection } from "./components/CrawlerWorkspace";
import { filterConnectedCrawlerClients, getCrawlerClientPresence } from "./client-presence";

import {
  abortCrawlerJob,
  getCrawlerSessionState,
  hydrateCrawlerSessionFromJob,
  resetCrawlerOutput,
  resetCrawlerSettings,
  selectCrawlerProduct,
  setCrawlerActiveTab,
  setCrawlerSelectedMediaUrl,
  setCrawlerUrlText,
  startCrawlerJob,
  toggleCrawlerAdvancedOpen,
  toggleCrawlerBatchJsonOpen,
  updateCrawlerSession,
  updateCrawlerSetting,
  useAmazonCrawlerSession,
} from "./crawler-session";
import { clearCrawlerCacheAndOutput } from "./cache-clear";
import { refreshCrawlerMonitor, startVisiblePolling, watchCrawlerMonitor } from "./crawler-monitor";
import { firstProductMediaUrl, resolveSelectedProduct } from "./product-selection";
import {
  describeJobCancellation,
  formatCancellationPhase,
  shouldShowStandaloneJobControlMessage,
} from "./job-cancellation";
import { resolveCrawlerJobPresentation } from "./crawler-job-presentation";
import {
  crawlerSeoHandoffLabel,
  crawlerSeoHandoffState,
  resolveCrawlerSeoHandoffSummary,
  resolveInlineCrawlerHandoff,
} from "./pipeline-status";
import { runAfterAmazonAsinPreflight } from "./amazon-asin-preflight";
import { prepareSequentialBatch } from "./sequential-batch-preflight";
import { AddStoreModal } from "./components/AddStoreModal";
import { DeleteStoreModal } from "./components/DeleteStoreModal";

export interface AmazonCrawlerPageProps {
  etsyClient?: EtsyCrawlerClient;
  discoveryClient?: DiscoveryClient;
  checkAmazonAsins?: AmazonAsinChecker;
  filterShopifyAsins?: ShopifyAsinFilter;
  amazonCrawlerJobs?: AmazonCrawlerJobController;
  clearAmazonCrawlerCache: AmazonCrawlerCacheClearer;
  loadAmazonCrawlerAgentRelease: AmazonCrawlerAgentReleaseLoader;
  loadAmazonCrawlerClients: AmazonCrawlerClientsLoader;
  runAmazonCrawler: AmazonCrawlerRunner;
  loadAmazonCrawlerJob?: AmazonCrawlerJobLoader;
  onHandoverToSeo?: AmazonCrawlerHandoverHandler;
  retryAmazonCrawlerSyncs?: AmazonCrawlerSyncRetrier;
  imageProcessingProfiles?: ImageProcessingProfileManager;
  amazonCrawlerCommands?: AmazonCrawlerCommandController;
  amazonCrawlerAdmissionGate?: AmazonCrawlerAdmissionGateController;
}

const COMMON_PRODUCT_TYPES = [
  { label: "Rug (Thảm trải sàn)", value: "Rug" },
  { label: "Blanket (Chăn lông / Fleece Blanket)", value: "Blanket" },
  { label: "Quilt (Chăn chần bông)", value: "Quilt" },
  { label: "Comforter (Bộ chăn ga)", value: "Comforter" },
  { label: "Pillow (Gối / Vỏ gối)", value: "Pillow" },
  { label: "Doormat (Thảm cửa)", value: "Doormat" },
  { label: "Canvas (Tranh Canvas)", value: "Canvas" },
  { label: "T-Shirt (Áo thun)", value: "T-Shirt" },
  { label: "Hoodie (Áo nỉ có mũ)", value: "Hoodie" },
  { label: "Tumbler (Ly giữ nhiệt)", value: "Tumbler" },
  { label: "Ornament (Đồ trang trí)", value: "Ornament" },
  { label: "Sign (Biển hiệu)", value: "Sign" },
];

const AGENT_RELEASE_FALLBACK_URL = "https://github.com/tuan03/ffp_tool/releases/latest";
const CLIENTS_PER_PAGE = 25;
const JOBS_PER_PAGE = 10;
const defaultShopifyAsinFilter = createShopifyAsinFilter();
const defaultEtsyClient = createEtsyCrawlerClient({ engineUrl: "" });
const defaultDiscoveryClient = createDiscoveryClient("", fetch);

function formatDownloadSize(sizeBytes: number): string {
  return `${(sizeBytes / 1024 / 1024).toFixed(1)} MB`;
}

export interface StoreProfile {
  readonly storeId: string;
  readonly shopDomain: string;
  readonly productTypes?: readonly string[];
  readonly defaultProductType?: string;
}

export const DEFAULT_STORE_PRODUCT_TYPES: Record<
  string,
  { productTypes: string[]; defaultProductType: string }
> = {
  capozen: {
    productTypes: ["Rug", "Doormat", "Area Rug"],
    defaultProductType: "Rug",
  },
  chillgen: {
    productTypes: ["Rug", "Doormat"],
    defaultProductType: "Rug",
  },
  jeminise: {
    productTypes: ["Blanket", "Bedding Set", "Quilt", "Comforter", "Pillow"],
    defaultProductType: "Blanket",
  },
};
function NumberSetting({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}): React.JSX.Element {
  return (
    <label className="grid gap-1 text-sm text-slate-700 dark:text-slate-300">
      {label}
      <input
        className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-slate-900 dark:text-slate-100"
        max={max}
        min={min}
        type="number"
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </label>
  );
}

function moneyLabel(raw: string | undefined, amount: number | undefined): string {
  if (raw) return raw;
  if (amount !== undefined) return `$${amount.toFixed(2)}`;
  return "—";
}

function optionLabel(options: Record<string, string>): string {
  const pairs = Object.entries(options);
  if (pairs.length === 0) return "Default";
  return pairs.map(([key, val]) => `${key}: ${val}`).join(" · ");
}

function progressPhaseLabel(phase: AmazonCrawlerProgress["phase"]): string {
  const labels: Record<AmazonCrawlerProgress["phase"], string> = {
    queued: "Chờ xử lý",
    product: "Sản phẩm / variant",
    variant_matrix: "Quét variant matrix",
    customization: "Amazon Customize",
    normalization: "Chuẩn hóa",
    seo: "Tạo nội dung SEO",
    image_processing: "Xử lý và tải ảnh",
    review: "Chờ kiểm duyệt",
    shopify: "Đẩy Shopify",
    captcha: "Chờ CAPTCHA",
    export: "Xuất JSON",
  };
  return labels[phase];
}

type JobControlTone = "info" | "success" | "error";

function isActiveCrawlJob(job: AmazonCrawlerJobSnapshot): boolean {
  return ["queued", "running", "waiting_captcha", "cancelling"].includes(job.status);
}

export function AmazonCrawlerPage({
  etsyClient = defaultEtsyClient,
  discoveryClient = defaultDiscoveryClient,
  checkAmazonAsins = createAmazonAsinChecker(),
  filterShopifyAsins = defaultShopifyAsinFilter,
  amazonCrawlerJobs,
  clearAmazonCrawlerCache,
  imageProcessingProfiles,
  loadAmazonCrawlerAgentRelease,
  loadAmazonCrawlerClients,
  amazonCrawlerCommands,
  amazonCrawlerAdmissionGate,
  loadAmazonCrawlerJob,
  onHandoverToSeo,
  retryAmazonCrawlerSyncs,
  runAmazonCrawler,
}: AmazonCrawlerPageProps): React.JSX.Element {
  const navigate = useNavigate();
  const [workspaceSection, setWorkspaceSection] = useState<CrawlerWorkspaceSection>("crawl");
  const [pendingFilterAsin, setPendingFilterAsin] = useState<string | null>(null);
  const pendingAsinResolver = useRef<((isSelected: boolean) => void) | null>(null);
  const crawlerInputRef = useRef<HTMLTextAreaElement>(null);
  const crawlerFileInputRef = useRef<HTMLInputElement>(null);
  const [isHistoryExpanded, setIsHistoryExpanded] = useState(false);
  const [isHistoryAllStores, setIsHistoryAllStores] = useState(false);
  const [isProductDetailsOpen, setIsProductDetailsOpen] = useState(false);
  const session = useAmazonCrawlerSession();
  const {
    urlText,
    jeminiseProductType,
    chillgenProductType,
    settings,
    isAdvancedOpen,
    isRunning,
    activeJobId,
    progress: sessionProgress,
    output: sessionOutput,
    liveProducts: sessionProducts,
    lastJobId,
    error,
    activeTab,
    selectedProductId,
    selectedMediaUrl,
    isBatchJsonOpen,
  } = session;
  const sourcePlatform = settings.sourcePlatform ?? "amazon";
  const isEtsy = sourcePlatform === "etsy";
  const sourceIdLabel = isEtsy ? "listing" : "ASIN";
  const inputDrafts = useRef<Partial<Record<"amazon" | "etsy", string>>>({});
  const [isRetryingSync, setIsRetryingSync] = useState(false);
  const preflightInFlight = useRef(false);
  const [isCheckingAsins, setIsCheckingAsins] = useState(false);
  const [dismissedHandoffJobId, setDismissedHandoffJobId] = useState<string | null>(null);
  const [asinPreflightError, setAsinPreflightError] = useState<string | null>(null);
  const [asinPreflightMatches, setAsinPreflightMatches] = useState<readonly AmazonAsinPreflightMatch[]>([]);
  const [asinPreflightFamilies, setAsinPreflightFamilies] = useState<readonly AmazonAsinFamilyPreflight[]>([]);
  const [asinPreflightStoreId, setAsinPreflightStoreId] = useState<string | null>(null);
  const [recoveringFamilyAsin, setRecoveringFamilyAsin] = useState<string | null>(null);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [isClearingCache, setIsClearingCache] = useState(false);
  const [isInvalidatingCache, setIsInvalidatingCache] = useState(false);
  const [isClearingTemporaryData, setIsClearingTemporaryData] = useState(false);
  const [cacheAsin, setCacheAsin] = useState("");
  const [storeConfig, setStoreConfig] = useState<AmazonCrawlerStoreCrawlSettings | null>(null);
  const [cacheMessage, setCacheMessage] = useState<string | null>(null);
  const [isHandingOver, setIsHandingOver] = useState(false);
  const [handoverError, setHandoverError] = useState<string | null>(null);
  const [isHydratingJob, setIsHydratingJob] = useState(false);
  const [recentJobs, setRecentJobs] = useState<AmazonCrawlerJobSummary[]>([]);
  const [hydrateMessage, setHydrateMessage] = useState<string | null>(null);
  const [clients, setClients] = useState<AmazonCrawlerClientSummary[]>([]);
  const [commandHistories, setCommandHistories] = useState<Record<string, readonly AmazonCrawlerAgentCommandSummary[]>>({});
  const [commandHistoryErrors, setCommandHistoryErrors] = useState<Record<string, boolean>>({});
  const [commandBusyClientId, setCommandBusyClientId] = useState<string | null>(null);
  const [agentConfigDrafts, setAgentConfigDrafts] = useState<Record<string, AmazonCrawlerAgentRuntimeConfig>>({});
  const [commandError, setCommandError] = useState<string | null>(null);
  const [purgeTaskScopes, setPurgeTaskScopes] = useState<Record<string, string>>({});
  const [purgeReasons, setPurgeReasons] = useState<Record<string, string>>({});
  const [purgePreviews, setPurgePreviews] = useState<Record<string, AmazonCrawlerPendingPurgePreview>>({});
  const [admissionGate, setAdmissionGate] = useState<AmazonCrawlerAdmissionGate | null>(null);
  const [admissionGateReason, setAdmissionGateReason] = useState("");
  const [admissionGateError, setAdmissionGateError] = useState<string | null>(null);
  const [isChangingAdmissionGate, setIsChangingAdmissionGate] = useState(false);
  const [clientError, setClientError] = useState<string | null>(null);
  const [isLoadingClients, setIsLoadingClients] = useState(true);
  const [isClientSnapshotStale, setIsClientSnapshotStale] = useState(false);
  const [lastClientRefreshAt, setLastClientRefreshAt] = useState<number | null>(null);
  const [clientPage, setClientPage] = useState(0);
  const [clientGroupFilter, setClientGroupFilter] = useState("all");
  const [bulkCommandReason, setBulkCommandReason] = useState("");
  const [bulkCommandMessage, setBulkCommandMessage] = useState<string | null>(null);
  const [isBulkCommandRunning, setIsBulkCommandRunning] = useState(false);
  const [agentRelease, setAgentRelease] = useState<AmazonCrawlerAgentRelease | null>(null);
  const [agentReleaseError, setAgentReleaseError] = useState<string | null>(null);
  const [isLoadingAgentRelease, setIsLoadingAgentRelease] = useState(true);
  const [jobs, setJobs] = useState<readonly AmazonCrawlerJobSnapshot[]>([]);
  const [trackedJobId, setTrackedJobId] = useState<string | null>(null);
  const [lastMonitorAt, setLastMonitorAt] = useState<number | null>(null);
  const [globalActiveId, setGlobalActiveId] = useState<string | null>(null);
  const [inspectedJobId, setInspectedJobId] = useState<string | null>(null);
  const [historyRows, setHistoryRows] = useState<readonly AmazonCrawlerJobSnapshot[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyError, setHistoryError] = useState(false);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [historyClientId, setHistoryClientId] = useState<string | null>(null);
  const [detailProgress, setDetailProgress] = useState<{ id: string; value: AmazonCrawlerProgress } | null>(null);
  const loadedDetail = useRef<{ id: string; revision?: string } | null>(null);
  const [hasLoadedJobs, setHasLoadedJobs] = useState(false);
  const [isJobSnapshotStale, setIsJobSnapshotStale] = useState(false);
  const [lastJobRefreshAt, setLastJobRefreshAt] = useState<number | null>(null);
  const [jobPage, setJobPage] = useState(0);
  const [jobControlMessage, setJobControlMessage] = useState<string | null>(null);
  const [jobControlTone, setJobControlTone] = useState<JobControlTone>("info");
  const [controlledJobId, setControlledJobId] = useState<string | null>(null);
  const [controlledTaskId, setControlledTaskId] = useState<string | null>(null);
  const stoppingTask = useRef(false);
  const [finishedBeforeStop, setFinishedBeforeStop] = useState<{ jobId: string; asin: string } | null>(null);
  const [cancellationJobId, setCancellationJobId] = useState<string | null>(null);
  const [imageProfiles, setImageProfiles] = useState<ImageProcessingProfile[]>([]);
  const [editingImageProfile, setEditingImageProfile] = useState<ImageProcessingProfile | null>(null);
  const [isImageProfileEditorOpen, setIsImageProfileEditorOpen] = useState(false);
  const [imageProfileMessage, setImageProfileMessage] = useState<string | null>(null);
  const [imageProfilePreview, setImageProfilePreview] = useState<string | null>(null);
  const [availableStores, setAvailableStores] = useState<Array<StoreProfile>>([
    {
      storeId: "capozen",
      shopDomain: "capozen.myshopify.com",
      productTypes: ["Rug", "Doormat", "Area Rug"],
      defaultProductType: "Rug",
    },
    {
      storeId: "jeminise",
      shopDomain: "b6-theme-test.myshopify.com",
      productTypes: ["Blanket", "Bedding Set", "Quilt", "Comforter", "Pillow"],
      defaultProductType: "Blanket",
    },
  ]);
  const [customStoreProductTypes, setCustomStoreProductTypes] = useState<Record<string, string[]>>(() => {
    try {
      const raw = localStorage.getItem("ffp_store_product_types");
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  });
  const [newProductTypeInput, setNewProductTypeInput] = useState("");
  const [isAddingNewType, setIsAddingNewType] = useState(false);
  const [isAddStoreOpen, setIsAddStoreOpen] = useState(false);
  const [isEditStoreOpen, setIsEditStoreOpen] = useState(false);
  const [isDeleteStoreOpen, setIsDeleteStoreOpen] = useState(false);
  const [availableCollections, setAvailableCollections] = useState<Array<{ id: string; title: string; productsCount?: number }>>([]);
  const [isLoadingCollections, setIsLoadingCollections] = useState(false);

  useEffect(() => {
    let isMounted = true;
    async function fetchStores(): Promise<void> {
      try {
        const res = await fetch("/api/shopify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ operation: "stores.list", payload: {} }),
        });
        const data = await res.json();
        if (data.success && Array.isArray(data.data?.stores) && isMounted) {
          const fetchedStores: StoreProfile[] = data.data.stores.map((s: Record<string, unknown>) => ({
            storeId: String(s.storeId || ""),
            shopDomain: String(s.shopDomain || ""),
            productTypes: Array.isArray(s.productTypes) ? (s.productTypes as string[]) : undefined,
            defaultProductType: typeof s.defaultProductType === "string" ? s.defaultProductType : undefined,
          })).filter((s: StoreProfile) => Boolean(s.storeId && s.shopDomain));

          if (fetchedStores.length > 0) {
            setAvailableStores((prev) => {
              const map = new Map<string, StoreProfile>();
              for (const s of prev) map.set(s.storeId.toLowerCase(), s);
              for (const s of fetchedStores) {
                const existing = map.get(s.storeId.toLowerCase());
                map.set(s.storeId.toLowerCase(), {
                  storeId: s.storeId,
                  shopDomain: s.shopDomain,
                  productTypes: s.productTypes || existing?.productTypes,
                  defaultProductType: s.defaultProductType || existing?.defaultProductType,
                });
              }
              return Array.from(map.values());
            });
          }
        }
      } catch {
        // Keep default stores if fetch fails
      }
    }
    void fetchStores();
    return () => {
      isMounted = false;
    };
  }, []);

  const urls = useMemo(
    () => urlText.split(/\r?\n/).map((url) => url.trim()).filter(Boolean),
    [urlText],
  );
  const inputAnalysis = useMemo(() => analyzeCrawlerInput(urlText, sourcePlatform), [urlText, sourcePlatform]);
  const viewJobId = workspaceSection === "results" ? inspectedJobId ?? trackedJobId : trackedJobId;
  const output = !amazonCrawlerJobs || sessionOutput?.jobId === viewJobId ? sessionOutput : null;
  const liveProducts = sessionOutput && !output ? [] : sessionProducts;
  const resultProducts = output?.products ?? liveProducts;
  const trackedJob = jobs.find(job => job.jobId === trackedJobId);
  const detailJob = inspectedJobId ? jobs.find(job => job.jobId === inspectedJobId) : trackedJob;
  const progress = workspaceSection === "results" && detailProgress && detailProgress.id === viewJobId
    ? { ...(detailJob?.progress ?? detailProgress.value), items: detailProgress.value.items }
    : sessionProgress;
  const summaryJobId = activeJobId ?? (isRunning ? null : trackedJobId ?? lastJobId);
  const durableSeoHandoffSummary = summaryJobId
    ? jobs.find((job) => job.jobId === summaryJobId)?.seoQueueHandoff ?? (isRunning ? undefined : output?.seoQueueHandoff)
    : isRunning ? undefined : output?.seoQueueHandoff;
  const seoHandoffSummary = useMemo(
    () => resolveCrawlerSeoHandoffSummary(resultProducts, durableSeoHandoffSummary),
    [durableSeoHandoffSummary, resultProducts],
  );
  const selectedProduct = useMemo(
    () => resolveSelectedProduct(resultProducts, selectedProductId),
    [resultProducts, selectedProductId],
  );
  const firstMediaUrl = firstProductMediaUrl(selectedProduct);
  const activeMediaUrl = firstMediaUrl ? selectedMediaUrl ?? firstMediaUrl : null;
  const connectedClients = filterConnectedCrawlerClients(clients);
  const outdatedClients = agentRelease === null || isClientSnapshotStale
    ? []
    : connectedClients.filter(
      (client) => getAgentVersionStatus(client.agentVersion, agentRelease.version) === "outdated",
    );
  const clientGroups = [...new Set(connectedClients.map((client) => client.agentGroup ?? "default"))].sort();
  const filteredClients = clientGroupFilter === "all"
    ? connectedClients
    : connectedClients.filter((client) => (client.agentGroup ?? "default") === clientGroupFilter);
  const clientPageCount = Math.max(1, Math.ceil(filteredClients.length / CLIENTS_PER_PAGE));
  const visibleClientPage = Math.min(clientPage, clientPageCount - 1);
  const visibleClients = filteredClients.slice(visibleClientPage * CLIENTS_PER_PAGE, (visibleClientPage + 1) * CLIENTS_PER_PAGE);
  const visibleJobs = historyRows.map(row => {
    const live = jobs.find(job => job.jobId === row.jobId) ?? row;
    return detailProgress?.id === row.jobId && detailProgress.value.items
      ? { ...live, progress: { ...live.progress, items: detailProgress.value.items } } : live;
  });
  const jobPageCount = Math.max(1, Math.ceil(historyTotal / JOBS_PER_PAGE));
  const visibleJobPage = Math.min(jobPage, jobPageCount - 1);
  const activeManagedJob = activeJobId ? jobs.find((job) => job.jobId === activeJobId) : undefined;
  const coordinatorActiveJob = globalActiveId ?? undefined;
  const isHistoryClientVisible = visibleClients.some(client => client.id === historyClientId);
  const storeJobs = jobs.filter(job => (job.settings.storeId || "capozen").toLowerCase() === (settings.storeId || "capozen").toLowerCase()
    && (job.settings.sourcePlatform ?? "amazon") === sourcePlatform && (!job.settings.channel || job.settings.channel === sourcePlatform));
  const storeActiveJob = storeJobs.find(job => job.jobId === activeJobId && isActiveCrawlJob(job)) ?? storeJobs.find(isActiveCrawlJob);
  const isMaintainingCache = isClearingCache || isInvalidatingCache || isClearingTemporaryData;
  const isCancellationPending = activeManagedJob?.status === "cancelling";

  useEffect(() => {
    if (selectedProductId && resultProducts.some((product) => product.id === selectedProductId)) return;
    const firstProduct = resultProducts[0] ?? null;
    if (firstProduct) {
      updateCrawlerSession({
        selectedProductId: firstProduct.id,
        selectedMediaUrl: firstProductMediaUrl(firstProduct),
      });
    }
  }, [resultProducts, selectedProductId]);

  useEffect(() => {
    let isMounted = true;
    async function refreshClients(): Promise<void> {
      if (amazonCrawlerAdmissionGate) {
        try {
          const gate = await amazonCrawlerAdmissionGate.load();
          if (isMounted) {
            setAdmissionGate(gate);
            setAdmissionGateError(null);
          }
        } catch (caught: unknown) {
          if (isMounted) setAdmissionGateError(caught instanceof Error ? caught.message : "Không tải được global crawler gate.");
        }
      }
      try {
        const nextClients = await loadAmazonCrawlerClients();
        if (!isMounted) return;
        setClients(nextClients);
        setIsClientSnapshotStale(false);
        setLastClientRefreshAt(Date.now());
        setClientError(null);
      } catch (caught: unknown) {
        if (!isMounted) return;
        setIsClientSnapshotStale(true);
        setClientError(caught instanceof Error ? caught.message : "Không tải được danh sách client.");
      } finally {
        if (isMounted) setIsLoadingClients(false);
      }
    }
    const stop = startVisiblePolling(async () => { await refreshClients(); return 10_000; });
    return () => {
      isMounted = false;
      stop();
    };
  }, [loadAmazonCrawlerClients, amazonCrawlerCommands, amazonCrawlerAdmissionGate]);

  async function handleAdmissionGateChange(): Promise<void> {
    if (!amazonCrawlerAdmissionGate || !admissionGate || isChangingAdmissionGate) return;
    const nextState = admissionGate.state === "STOPPED" ? "OPEN" : "STOPPED";
    const reason = admissionGateReason.trim();
    if (reason.length < 3) {
      setAdmissionGateError("Nhập lý do ít nhất 3 ký tự để ghi audit.");
      return;
    }
    if (nextState === "STOPPED" && !window.confirm(
      "Soft stop toàn bộ crawler? Task đang thực thi sẽ hoàn tất; task đã lease nhưng chưa chạy sẽ chờ. Agent offline sẽ hiện pending confirmation. Không purge kết quả và không dừng SEO/Shopify.",
    )) return;
    setIsChangingAdmissionGate(true);
    setAdmissionGateError(null);
    try {
      setAdmissionGate(await amazonCrawlerAdmissionGate.setState(nextState, reason));
      setAdmissionGateReason("");
    } catch (caught: unknown) {
      setAdmissionGateError(caught instanceof Error ? caught.message : "Không cập nhật được global crawler gate.");
    } finally {
      setIsChangingAdmissionGate(false);
    }
  }

  async function handleAgentExecutionCommand(client: AmazonCrawlerClientSummary): Promise<void> {
    if (!amazonCrawlerCommands || commandBusyClientId || isClientSnapshotStale) return;
    if (client.desiredExecutionState === "DRAINING") return;
    const type = client.desiredExecutionState === "PAUSED" || client.desiredExecutionState === "DRAINED" ? "RESUME" : "PAUSE";
    if (type === "PAUSE" && !window.confirm(
      `Dừng nhận việc trên ${client.displayName}? Task chưa hoàn tất sẽ dừng và được trả về hàng đợi; dữ liệu đã được server xác nhận vẫn được giữ.`,
    )) return;
    setCommandBusyClientId(client.id);
    setCommandError(null);
    try {
      await amazonCrawlerCommands.submit(client.id, type);
      try {
        const history = await amazonCrawlerCommands.history(client.id);
        setCommandHistories((current) => ({ ...current, [client.id]: history }));
        setCommandHistoryErrors((current) => { const next = { ...current }; delete next[client.id]; return next; });
      } catch {
        setCommandHistoryErrors((current) => ({ ...current, [client.id]: true }));
      }
    } catch (error: unknown) {
      setCommandError(error instanceof Error ? error.message : "Không gửi được lệnh đến agent.");
    } finally {
      setCommandBusyClientId(null);
    }
  }

  async function handleBulkGroupCommand(type: "PAUSE" | "RESUME" | "DRAIN"): Promise<void> {
    if (!amazonCrawlerCommands || clientGroupFilter === "all" || isClientSnapshotStale || isBulkCommandRunning) return;
    const reason = bulkCommandReason.trim();
    if (reason.length < 10) {
      setBulkCommandMessage("Lý do thao tác cần ít nhất 10 ký tự.");
      return;
    }
    const actionLabel = type === "PAUSE" ? "tạm dừng" : type === "RESUME" ? "tiếp tục" : "DRAIN";
    if (!window.confirm(`Gửi lệnh ${actionLabel} tới ${filteredClients.length} agent thuộc group ${clientGroupFilter}?`)) return;
    setIsBulkCommandRunning(true);
    setBulkCommandMessage(null);
    try {
      const result = await amazonCrawlerCommands.bulkCommand(clientGroupFilter, type, reason);
      setBulkCommandMessage(`Group ${clientGroupFilter}: đã gửi ${result.queued}/${result.requested} lệnh; lỗi ${result.failed}. Agent offline sẽ nhận khi kết nối lại.`);
      setClients(await loadAmazonCrawlerClients());
    } catch (caught: unknown) {
      setBulkCommandMessage(caught instanceof Error ? caught.message : "Không gửi được lệnh tới group.");
    } finally {
      setIsBulkCommandRunning(false);
    }
  }

  async function handleAgentDrain(client: AmazonCrawlerClientSummary): Promise<void> {
    if (!amazonCrawlerCommands || commandBusyClientId || isClientSnapshotStale || client.desiredExecutionState !== "RUNNING") return;
    const reason = (purgeReasons[client.id] ?? "").trim();
    if (reason.length < 10) return;
    if (!window.confirm("Ngừng nhận task mới, hoàn tất task đã nhận và đợi mọi outbox được server xác nhận? Nếu mất mạng, agent sẽ giữ trạng thái DRAINING và dữ liệu cục bộ.")) return;
    setCommandBusyClientId(client.id);
    setCommandError(null);
    try {
      await amazonCrawlerCommands.drain(client.id, reason);
      const history = await amazonCrawlerCommands.history(client.id);
      setCommandHistories((current) => ({ ...current, [client.id]: history }));
      setCommandHistoryErrors((current) => { const next = { ...current }; delete next[client.id]; return next; });
    } catch (error: unknown) {
      setCommandError(error instanceof Error ? error.message : "Không gửi được yêu cầu DRAIN.");
    } finally {
      setCommandBusyClientId(null);
    }
  }

  async function handleAgentSelfTest(client: AmazonCrawlerClientSummary): Promise<void> {
    if (!amazonCrawlerCommands || commandBusyClientId || isClientSnapshotStale || !client.isConnected) return;
    const reason = (purgeReasons[client.id] ?? "").trim();
    if (reason.length < 10) return;
    setCommandBusyClientId(client.id);
    setCommandError(null);
    try {
      await amazonCrawlerCommands.selfTest(client.id, reason);
      const history = await amazonCrawlerCommands.history(client.id);
      setCommandHistories((current) => ({ ...current, [client.id]: history }));
      setCommandHistoryErrors((current) => { const next = { ...current }; delete next[client.id]; return next; });
    } catch (error: unknown) {
      setCommandError(error instanceof Error ? error.message : "Không chạy được self-test agent.");
    } finally {
      setCommandBusyClientId(null);
    }
  }

  async function handleAgentUpdate(client: AmazonCrawlerClientSummary): Promise<void> {
    if (!amazonCrawlerCommands || commandBusyClientId || isClientSnapshotStale || !client.isConnected
        || client.desiredExecutionState !== "DRAINED" || client.appliedExecutionState !== "DRAINED"
        || client.activeTasks !== 0) return;
    const reason = (purgeReasons[client.id] ?? "").trim();
    const targetVersion = window.prompt("Nhập chính xác version Agent đã phát hành (x.y.z):")?.trim() ?? "";
    if (!/^\d+\.\d+\.\d+$/.test(targetVersion) || reason.length < 10) return;
    if (!window.confirm(`Cài Agent ${targetVersion} sau khi xác minh chữ ký, giữ nguyên identity/outbox và chỉ ACK sau boot + self-test PASS?`)) return;
    setCommandBusyClientId(client.id);
    setCommandError(null);
    try {
      await amazonCrawlerCommands.updateAgent(client.id, targetVersion, reason);
      const history = await amazonCrawlerCommands.history(client.id);
      setCommandHistories((current) => ({ ...current, [client.id]: history }));
      setCommandHistoryErrors((current) => { const next = { ...current }; delete next[client.id]; return next; });
    } catch (error: unknown) {
      setCommandError(error instanceof Error ? error.message : "Không gửi được yêu cầu cập nhật Agent.");
    } finally {
      setCommandBusyClientId(null);
    }
  }

  async function handleAgentRollback(client: AmazonCrawlerClientSummary): Promise<void> {
    if (!amazonCrawlerCommands || commandBusyClientId || isClientSnapshotStale || !client.isConnected
        || client.desiredExecutionState !== "DRAINED" || client.appliedExecutionState !== "DRAINED"
        || client.activeTasks !== 0) return;
    const reason = (purgeReasons[client.id] ?? "").trim();
    if (reason.length < 10 || !window.confirm("Phục hồi bản Agent trước khi cập nhật thất bại? Agent phải vẫn DRAINED và toàn bộ outbox đã được server ACK.")) return;
    setCommandBusyClientId(client.id);
    setCommandError(null);
    try {
      await amazonCrawlerCommands.rollbackAgent(client.id, reason);
      const history = await amazonCrawlerCommands.history(client.id);
      setCommandHistories((current) => ({ ...current, [client.id]: history }));
      setCommandHistoryErrors((current) => { const next = { ...current }; delete next[client.id]; return next; });
    } catch (error: unknown) {
      setCommandError(error instanceof Error ? error.message : "Không gửi được yêu cầu rollback Agent.");
    } finally {
      setCommandBusyClientId(null);
    }
  }

  async function handleAgentConfigReload(client: AmazonCrawlerClientSummary): Promise<void> {
    if (!amazonCrawlerCommands || commandBusyClientId || isClientSnapshotStale) return;
    const config = agentConfigDrafts[client.id] ?? client.desiredAgentConfig ?? DEFAULT_AMAZON_CRAWLER_AGENT_CONFIG;
    setCommandBusyClientId(client.id);
    setCommandError(null);
    try {
      await amazonCrawlerCommands.reloadConfig(client.id, config);
      const history = await amazonCrawlerCommands.history(client.id);
      setCommandHistories((current) => ({ ...current, [client.id]: history }));
      setCommandHistoryErrors((current) => { const next = { ...current }; delete next[client.id]; return next; });
    } catch (error: unknown) {
      setCommandError(error instanceof Error ? error.message : "Không cập nhật được cấu hình agent.");
    } finally {
      setCommandBusyClientId(null);
    }
  }

  function updateAgentConfig(clientId: string, update: (config: AmazonCrawlerAgentRuntimeConfig) => AmazonCrawlerAgentRuntimeConfig): void {
    setAgentConfigDrafts((current) => {
      const config = current[clientId] ?? clients.find((client) => client.id === clientId)?.desiredAgentConfig ?? DEFAULT_AMAZON_CRAWLER_AGENT_CONFIG;
      return { ...current, [clientId]: update(config) };
    });
  }

  async function handleAgentRestart(client: AmazonCrawlerClientSummary,
                                    type: "RESTART_WORKERS" | "RESTART_AGENT"): Promise<void> {
    if (!amazonCrawlerCommands || commandBusyClientId || isClientSnapshotStale) return;
    const reason = (purgeReasons[client.id] ?? "").trim();
    if (!client.isConnected || client.appliedExecutionState !== "PAUSED" || reason.length < 10) return;
    const label = type === "RESTART_AGENT" ? "toàn bộ agent" : "worker crawler";
    if (!window.confirm(`Khởi động lại ${label}? Agent phải PAUSED, không có task đang chạy. Identity và outbox sẽ được giữ.`)) return;
    setCommandBusyClientId(client.id);
    setCommandError(null);
    try {
      await amazonCrawlerCommands.restart(client.id, type, reason);
      try {
        const history = await amazonCrawlerCommands.history(client.id);
        setCommandHistories((current) => ({ ...current, [client.id]: history }));
        setCommandHistoryErrors((current) => { const next = { ...current }; delete next[client.id]; return next; });
      } catch {
        setCommandHistoryErrors((current) => ({ ...current, [client.id]: true }));
      }
    } catch (error: unknown) {
      setCommandError(error instanceof Error ? error.message : `Không gửi được lệnh restart ${label}.`);
    } finally {
      setCommandBusyClientId(null);
    }
  }

  async function handlePendingPurgePreview(client: AmazonCrawlerClientSummary): Promise<void> {
    if (!amazonCrawlerCommands || commandBusyClientId || isClientSnapshotStale) return;
    const taskIds = (purgeTaskScopes[client.id] ?? "").split(/[\s,;]+/).filter(Boolean);
    setCommandBusyClientId(client.id);
    setCommandError(null);
    try {
      const preview = await amazonCrawlerCommands.previewPendingPurge(client.id, taskIds);
      setPurgePreviews((current) => ({ ...current, [client.id]: preview }));
    } catch (error: unknown) {
      setCommandError(error instanceof Error ? error.message : "Không kiểm tra được phạm vi purge.");
    } finally {
      setCommandBusyClientId(null);
    }
  }

  async function handlePurgeAllLocalPreview(client: AmazonCrawlerClientSummary): Promise<void> {
    if (!amazonCrawlerCommands || commandBusyClientId || isClientSnapshotStale) return;
    setCommandBusyClientId(client.id);
    setCommandError(null);
    try {
      const preview = await amazonCrawlerCommands.previewPurgeAllLocal(client.id);
      setPurgePreviews((current) => ({ ...current, [client.id]: preview }));
    } catch (error: unknown) {
      setCommandError(error instanceof Error ? error.message : "Không kiểm tra được phạm vi purge-all.");
    } finally {
      setCommandBusyClientId(null);
    }
  }

  async function handlePendingPurge(client: AmazonCrawlerClientSummary): Promise<void> {
    if (!amazonCrawlerCommands || commandBusyClientId || isClientSnapshotStale) return;
    const preview = purgePreviews[client.id];
    const reason = (purgeReasons[client.id] ?? "").trim();
    if (!preview || preview.ineligibleCount !== 0 || preview.pendingCount < 1 || reason.length < 10) return;
    const isPurgeAll = preview.scope === "all-local";
    if (!window.confirm(`Xóa ${preview.pendingCount} assignment chưa chạy${isPurgeAll ? " trong toàn agent" : ""}? Task đang chạy và outbox được giữ nguyên.`)) return;
    setCommandBusyClientId(client.id);
    setCommandError(null);
    try {
      if (isPurgeAll) await amazonCrawlerCommands.purgeAllLocal(client.id, preview.pendingCount, reason);
      else await amazonCrawlerCommands.purgePending(client.id, preview.eligibleTaskIds, preview.pendingCount, reason);
      let history: readonly AmazonCrawlerAgentCommandSummary[] | null = null;
      try { history = await amazonCrawlerCommands.history(client.id); }
      catch { setCommandHistoryErrors((current) => ({ ...current, [client.id]: true })); }
      setPurgePreviews((current) => {
        const next = { ...current };
        delete next[client.id];
        return next;
      });
      setPurgeTaskScopes((current) => ({ ...current, [client.id]: "" }));
      setPurgeReasons((current) => ({ ...current, [client.id]: "" }));
      if (history) {
        setCommandHistories((current) => ({ ...current, [client.id]: history }));
        setCommandHistoryErrors((current) => { const next = { ...current }; delete next[client.id]; return next; });
      }
    } catch (error: unknown) {
      setCommandError(error instanceof Error ? error.message : "Không purge được assignment pending.");
    } finally {
      setCommandBusyClientId(null);
    }
  }

  useEffect(() => {
    let isMounted = true;
    void loadAmazonCrawlerAgentRelease().then((release) => {
      if (!isMounted) return;
      setAgentRelease(release);
      setAgentReleaseError(null);
    }).catch((caught: unknown) => {
      if (!isMounted) return;
      setAgentRelease(null);
      setAgentReleaseError(
        caught instanceof Error ? caught.message : "Không tải được thông tin phiên bản Agent.",
      );
    }).finally(() => {
      if (isMounted) setIsLoadingAgentRelease(false);
    });
    return () => {
      isMounted = false;
    };
  }, [loadAmazonCrawlerAgentRelease]);

  useEffect(() => {
    if (workspaceSection !== "agents" || !amazonCrawlerCommands || !historyClientId || !isHistoryClientVisible || isClientSnapshotStale) return;
    return startVisiblePolling(async signal => {
      try {
        const history = await amazonCrawlerCommands.history(historyClientId);
        if (!signal.aborted) {
          setCommandHistories(current => ({ ...current, [historyClientId]: history }));
          setCommandHistoryErrors(current => ({ ...current, [historyClientId]: false }));
        }
      } catch (error) {
        if (!signal.aborted) setCommandHistoryErrors(current => ({ ...current, [historyClientId]: true }));
        throw error;
      }
      return 8_000;
    });
  }, [workspaceSection, amazonCrawlerCommands, historyClientId, isHistoryClientVisible, isClientSnapshotStale]);

  const monitorStore = settings.storeId || "capozen";
  const focusId = activeJobId ?? (workspaceSection === "results" ? inspectedJobId : null);
  useEffect(() => {
    if (!amazonCrawlerJobs) return;
    const query = { storeId: monitorStore, platform: sourcePlatform, jobId: focusId ?? undefined };
    return watchCrawlerMonitor(amazonCrawlerJobs, query, (response) => {
      if (stoppingTask.current) return;
      setIsJobSnapshotStale(!response);
      if (!response) return;
      setLastMonitorAt(Date.now());
      setGlobalActiveId(response.activeJobId);
      setTrackedJobId(response.trackedJobId);
      setJobs(response.jobs);
      const current = getCrawlerSessionState();
      if (!current.activeJobId || current.activeJobId !== focusId) return;
      const job = response.jobs.find(row => row.jobId === current.activeJobId);
      if (!job || !isActiveCrawlJob(job)) {
        updateCrawlerSession({ activeJobId: null, lastJobId: job?.jobId ?? current.lastJobId,
          isRunning: false, progress: job?.progress ?? null, error: job?.error ?? null });
      }
    });
  }, [amazonCrawlerJobs, monitorStore, sourcePlatform, focusId]);

  useEffect(() => {
    if (workspaceSection !== "results" || !amazonCrawlerJobs) return;
    setHasLoadedJobs(false);
    setHistoryError(false);
    setHistoryRows([]);
    return startVisiblePolling(async signal => {
      const limit = isHistoryExpanded ? JOBS_PER_PAGE : 5;
      try {
        const page = await amazonCrawlerJobs.history({ storeId: isHistoryAllStores ? undefined : monitorStore,
          offset: jobPage * limit, limit, signal });
        if (!signal.aborted) {
          setHistoryTotal(page.total);
          setHistoryRows(page.jobs);
          setHasLoadedJobs(true);
          setHistoryError(false);
          setLastJobRefreshAt(Date.now());
          if (jobPage > 0 && jobPage * limit >= page.total) setJobPage(Math.max(0, Math.ceil(page.total / limit) - 1));
        }
      } catch (error) {
        if (!signal.aborted) { setHistoryError(true); setHasLoadedJobs(true); }
        throw error;
      }
      return 30_000;
    });
  }, [workspaceSection, amazonCrawlerJobs, isHistoryAllStores, monitorStore, jobPage, isHistoryExpanded, historyVersion]);

  // Only the open results pane needs product payloads. A revision arriving during a slow
  // download is picked up after that download finishes, without overlapping requests.
  const detailVersion = useRef<string | undefined>(undefined);
  useEffect(() => { detailVersion.current = detailJob?.resultRevision; }, [detailJob?.resultRevision]);
  const detailId = detailJob?.jobId;
  useEffect(() => {
    if (workspaceSection !== "results" || !loadAmazonCrawlerJob || !detailId) return;
    return startVisiblePolling(async signal => {
      const revision = detailVersion.current;
      if (loadedDetail.current?.id === detailId && loadedDetail.current.revision === revision) return 2_000;
      setIsHydratingJob(true);
      setHydrateMessage("Đang tải kết quả phiên cào…");
      try {
        const hydrated = await loadAmazonCrawlerJob.loadJob(detailId, AbortSignal.any([signal, AbortSignal.timeout(60_000)]));
        if (signal.aborted) return 2_000;
        if (!hydrated) throw new Error("Không tải được kết quả phiên cào.");
        loadedDetail.current = { id: detailId, revision };
        updateCrawlerSession({ output: hydrated.output, liveProducts: [...hydrated.products] });
        if (hydrated.progress) setDetailProgress({ id: detailId, value: hydrated.progress });
        setHydrateMessage(null);
      } catch (error) {
        if (!signal.aborted) setHydrateMessage("Không tải được kết quả phiên cào. Đang thử lại.");
        throw error;
      } finally { if (!signal.aborted) setIsHydratingJob(false); }
      return 2_000;
    });
  }, [workspaceSection, loadAmazonCrawlerJob, detailId]);

  useEffect(() => {
    if (workspaceSection !== "results" || amazonCrawlerJobs || !loadAmazonCrawlerJob) return;
    const controller = new AbortController();
    async function restore(): Promise<void> {
      if (!loadAmazonCrawlerJob) return;
      try {
        const rows = await loadAmazonCrawlerJob.listRecentJobs(10);
        if (controller.signal.aborted) return;
        setRecentJobs(rows);
        const current = getCrawlerSessionState();
        if (current.isRunning || current.output || !rows.length) return;
        const job = await loadAmazonCrawlerJob.loadJob(current.lastJobId ?? rows[0].id, controller.signal);
        if (job && !controller.signal.aborted) hydrateCrawlerSessionFromJob(job);
      } catch {
        if (!controller.signal.aborted) setHydrateMessage("Không tải được lịch sử phiên cào.");
      }
    }
    void restore();
    return () => controller.abort();
  }, [workspaceSection, amazonCrawlerJobs, loadAmazonCrawlerJob]);

  async function handleSelectRecentJob(jobId: string): Promise<void> {
    if (amazonCrawlerJobs) { setInspectedJobId(jobId); return; }
    const hydrated = await loadAmazonCrawlerJob?.loadJob(jobId);
    if (hydrated) hydrateCrawlerSessionFromJob(hydrated);
  }

  useEffect(() => {
    if (!cancellationJobId) return;
    const cancellationJob = jobs.find((job) => job.jobId === cancellationJobId);
    if (!cancellationJob) return;
    if (cancellationJob.status === "cancelling") {
      return;
    }
    setCancellationJobId(null);
  }, [cancellationJobId, jobs]);

  useEffect(() => {
    if (!imageProcessingProfiles) return;
    let isMounted = true;
    void imageProcessingProfiles.list().then((profiles) => {
      if (!isMounted) return;
      setImageProfiles(profiles);
    }).catch((caught: unknown) => {
      if (isMounted) setImageProfileMessage(caught instanceof Error ? caught.message : "Không tải được image profiles.");
    });
    return () => { isMounted = false; };
  }, [imageProcessingProfiles]);

  async function refreshImageProfiles(selectedSlug?: string): Promise<void> {
    if (!imageProcessingProfiles) return;
    setImageProfiles([]);
    const profiles = await imageProcessingProfiles.list();
    setImageProfiles(profiles);
    setImageProfileMessage(null);
    const selected = profiles.find((profile) => profile.slug === (selectedSlug ?? storeConfig?.defaults?.imageProfileSlug)) ?? null;
    setEditingImageProfile(selected);
  }

  async function handleSaveImageProfile(): Promise<void> {
    if (!imageProcessingProfiles || !editingImageProfile) return;
    try {
      const saved = await imageProcessingProfiles.save(editingImageProfile.slug, editingImageProfile);
      await refreshImageProfiles(saved.slug);
      setImageProfileMessage(`Đã lưu image profile ${saved.name}.`);
    } catch (caught: unknown) {
      setImageProfileMessage(caught instanceof Error ? caught.message : "Không lưu được image profile.");
    }
  }

  async function handleCreateImageProfile(): Promise<void> {
    const template = imageProfiles.find((profile) => profile.slug === storeConfig?.defaults?.imageProfileSlug) ?? imageProfiles[0];
    if (!template) return;
    const slug = `image-profile-${Date.now()}`;
    setEditingImageProfile({ ...template, slug, name: "New image profile", revision: "new", hasLogo: false });
    setIsImageProfileEditorOpen(true);
  }

  async function handleDeleteImageProfile(): Promise<void> {
    if (!imageProcessingProfiles || !editingImageProfile || editingImageProfile.slug === "default") return;
    try {
      await imageProcessingProfiles.delete(editingImageProfile.slug);
      await refreshImageProfiles("default");
      setImageProfileMessage("Đã xóa image profile.");
    } catch (caught: unknown) {
      setImageProfileMessage(caught instanceof Error ? caught.message : "Không xóa được image profile.");
    }
  }

  async function handleImageProfileLogo(file: File | undefined): Promise<void> {
    if (!file || !imageProcessingProfiles || !editingImageProfile) return;
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener("load", () => resolve(String(reader.result || "")), { once: true });
      reader.addEventListener("error", () => reject(reader.error ?? new Error("Không đọc được logo.")), { once: true });
      reader.readAsDataURL(file);
    });
    try {
      const isUnsaved = !imageProfiles.some((profile) => profile.slug === editingImageProfile.slug);
      const profile = isUnsaved
        ? await imageProcessingProfiles.save(editingImageProfile.slug, editingImageProfile)
        : editingImageProfile;
      const saved = await imageProcessingProfiles.uploadLogo(profile.slug, dataUrl);
      await refreshImageProfiles(saved.slug);
      setImageProfileMessage("Đã tải logo lên profile.");
    } catch (caught: unknown) {
      setImageProfileMessage(caught instanceof Error ? caught.message : "Không tải được logo.");
    }
  }

  async function handleImageProfilePreview(file: File | undefined): Promise<void> {
    if (!file || !imageProcessingProfiles || !editingImageProfile) return;
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener("load", () => resolve(String(reader.result || "")), { once: true });
      reader.addEventListener("error", () => reject(reader.error ?? new Error("Không đọc được ảnh preview.")), { once: true });
      reader.readAsDataURL(file);
    });
    try {
      setImageProfilePreview(await imageProcessingProfiles.preview(editingImageProfile.slug, editingImageProfile, dataUrl));
      setImageProfileMessage("Preview dùng chính cấu hình hiện tại, chưa cần bấm lưu.");
    } catch (caught: unknown) {
      setImageProfileMessage(caught instanceof Error ? caught.message : "Không tạo được preview.");
    }
  }

  useEffect(() => {
    let isMounted = true;
    async function loadStores(): Promise<void> {
      try {
        const response = await fetch("/api/shopify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ operation: "stores.list", payload: {} }),
        });
        const result = await response.json();
        if (isMounted && result.success && Array.isArray(result.data?.stores) && result.data.stores.length > 0) {
          const fetched = (result.data.stores as Array<{ storeId: string; shopDomain: string }>).map((s) => ({
            storeId: s.storeId,
            shopDomain: s.shopDomain,
          }));
          setAvailableStores(fetched);
        }
      } catch {
        // Keep fallback stores
      }
    }
    void loadStores();
    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    let isMounted = true;
    const targetStore = settings.storeId || "capozen";
    async function loadCollections(): Promise<void> {
      setIsLoadingCollections(true);
      try {
        const response = await fetch("/api/shopify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            storeId: targetStore,
            operation: "collections.list",
            payload: { limit: 100 },
          }),
        });
        const result = await response.json();
        if (isMounted) {
          if (result.success && Array.isArray(result.data?.collections)) {
            setAvailableCollections(result.data.collections as Array<{ id: string; title: string; productsCount?: number }>);
          } else {
            setAvailableCollections([]);
          }
        }
      } catch {
        if (isMounted) setAvailableCollections([]);
      } finally {
        if (isMounted) setIsLoadingCollections(false);
      }
    }
    void loadCollections();
    return () => {
      isMounted = false;
    };
  }, [settings.storeId]);

  function handleSelectProduct(productId: string): void {
    selectCrawlerProduct(productId);
    setIsProductDetailsOpen(true);
  }

  async function handleCopyJobId(jobId: string): Promise<void> {
    if (!navigator.clipboard) {
      window.prompt("Sao chép ID phiên cào:", jobId);
      return;
    }
    try {
      await navigator.clipboard.writeText(jobId);
    } catch {
      setJobControlTone("error");
      setJobControlMessage("Không sao chép được ID. Hãy sao chép từ chi tiết phiên.");
    }
  }

  function handleRequestCancelJob(job: AmazonCrawlerJobSnapshot): void {
    const warning = job.status === "cancelling"
      ? "Buộc dừng phiên cào ngay? Task đang chạy có thể bị gián đoạn."
      : "Hủy phiên cào này? Dữ liệu tạm sẽ được dọn; cache hợp lệ và sản phẩm đã sync Shopify được giữ nguyên.";
    if (window.confirm(warning)) void handleStopJob(job.jobId);
  }

  function updateSetting<K extends keyof AmazonCrawlerSettings>(key: K, value: AmazonCrawlerSettings[K]): void {
    updateCrawlerSetting(key, value);
  }

  const activeCollectionIds = useMemo(() => {
    const fromArray = Array.isArray(settings.collectionIds) ? settings.collectionIds : [];
    if (fromArray.length > 0) return fromArray;
    return settings.collectionId ? [settings.collectionId] : [];
  }, [settings.collectionIds, settings.collectionId]);

  const selectedCollections = useMemo(() => {
    return availableCollections.filter((c) => activeCollectionIds.includes(c.id));
  }, [availableCollections, activeCollectionIds]);

  function toggleCollection(colId: string): void {
    updateCrawlerSession((currentSession) => {
      const currentIds = Array.isArray(currentSession.settings.collectionIds) && currentSession.settings.collectionIds.length > 0
        ? currentSession.settings.collectionIds
        : (currentSession.settings.collectionId ? [currentSession.settings.collectionId] : []);
      const nextIds = new Set(currentIds);
      if (nextIds.has(colId)) nextIds.delete(colId);
      else nextIds.add(colId);
      const collectionIds = Array.from(nextIds);
      return {
        settings: {
          ...currentSession.settings,
          collectionIds,
          collectionId: collectionIds[0] ?? "",
        },
      };
    });
  }

  function handleSelectAllCollections(): void {
    const allIds = availableCollections.map((c) => c.id);
    updateCrawlerSession((currentSession) => ({
      settings: { ...currentSession.settings, collectionIds: allIds, collectionId: allIds[0] ?? "" },
    }));
  }

  function handleClearCollections(): void {
    updateCrawlerSession((currentSession) => ({
      settings: { ...currentSession.settings, collectionIds: [], collectionId: "" },
    }));
  }

  const currentStoreId = (settings.storeId || "capozen").trim().toLowerCase();

  const selectedStoreProfile = useMemo(() => {
    return availableStores.find((s) => s.storeId.toLowerCase() === currentStoreId);
  }, [availableStores, currentStoreId]);

  const activeStoreId = selectedStoreProfile?.storeId || settings.storeId || "capozen";
  useEffect(() => { persistBrowserActiveStoreId(activeStoreId); }, [activeStoreId]);
  useEffect(() => {
    setPendingFilterAsin(null);
    return () => {
      pendingAsinResolver.current?.(false);
      pendingAsinResolver.current = null;
    };
  }, [activeStoreId]);
  const hasSavedStoreConfig = storeConfig?.storeId === activeStoreId && Boolean(storeConfig.defaults && storeConfig.vendor?.trim()
    && imageProfiles.some((profile) => profile.slug === storeConfig.defaults?.imageProfileSlug));
  const usesJeminisePreset = !isEtsy && storeConfig?.storeId === activeStoreId
    && storeConfig.defaults?.profileSlug === "jeminise" && storeConfig.defaults.applyJeminisePreset;
  const usesChillgenPreset = !isEtsy && storeConfig?.storeId === activeStoreId
    && storeConfig.defaults?.profileSlug === "chillgen";
  const activeShopDomain = selectedStoreProfile?.shopDomain || `${activeStoreId}.myshopify.com`;

  const currentStoreProductTypes = useMemo(() => {
    if (customStoreProductTypes[currentStoreId] && customStoreProductTypes[currentStoreId].length > 0) {
      return customStoreProductTypes[currentStoreId];
    }
    const matchedStore = availableStores.find((s) => s.storeId.toLowerCase() === currentStoreId);
    if (matchedStore?.productTypes && matchedStore.productTypes.length > 0) {
      return matchedStore.productTypes;
    }
    if (DEFAULT_STORE_PRODUCT_TYPES[currentStoreId]?.productTypes) {
      return DEFAULT_STORE_PRODUCT_TYPES[currentStoreId].productTypes;
    }
    return ["Rug", "Blanket", "Quilt", "T-Shirt", "Tumbler"];
  }, [availableStores, customStoreProductTypes, currentStoreId]);

  const storeFilteredProductTypes = useMemo(() => {
    return currentStoreProductTypes.map((typeName) => {
      const matched = COMMON_PRODUCT_TYPES.find(
        (c) => c.value.toLowerCase() === typeName.toLowerCase(),
      );
      return {
        value: typeName,
        label: matched ? matched.label : typeName,
      };
    });
  }, [currentStoreProductTypes]);

  function handleStoreChange(nextStore: string): void {
    setStoreConfig(null);
    setInspectedJobId(null);
    setJobPage(0);
    setAsinPreflightError(null);
    setAsinPreflightMatches([]);
    updateCrawlerSession({ jeminiseProductType: "", chillgenProductType: "" });
    const nextStoreLower = nextStore.trim().toLowerCase();
    updateSetting("storeId", nextStore);
    updateSetting("collectionId", "");
    updateSetting("collectionIds", []);

    const storeDef = availableStores.find((s) => s.storeId.toLowerCase() === nextStoreLower);
    const customTypes = customStoreProductTypes[nextStoreLower];
    const defaultType =
      storeDef?.defaultProductType ||
      DEFAULT_STORE_PRODUCT_TYPES[nextStoreLower]?.defaultProductType ||
      customTypes?.[0] ||
      storeDef?.productTypes?.[0] ||
      DEFAULT_STORE_PRODUCT_TYPES[nextStoreLower]?.productTypes?.[0];

    if (defaultType) {
      updateSetting("productType", defaultType);
    }
  }

  function handleAddProductType(newType: string): void {
    const trimmed = newType.trim();
    if (!trimmed) return;
    const existing = currentStoreProductTypes;
    if (existing.some((t) => t.toLowerCase() === trimmed.toLowerCase())) {
      updateSetting("productType", trimmed);
      setIsAddingNewType(false);
      setNewProductTypeInput("");
      return;
    }
    const updated = [...existing, trimmed];
    const newCustomMap = { ...customStoreProductTypes, [currentStoreId]: updated };
    setCustomStoreProductTypes(newCustomMap);
    try {
      localStorage.setItem("ffp_store_product_types", JSON.stringify(newCustomMap));
    } catch {}
    updateSetting("productType", trimmed);
    setIsAddingNewType(false);
    setNewProductTypeInput("");
  }

  function handleRemoveProductType(typeToRemove: string): void {
    const existing = currentStoreProductTypes;
    const updated = existing.filter((t) => t.toLowerCase() !== typeToRemove.toLowerCase());
    const newCustomMap = { ...customStoreProductTypes, [currentStoreId]: updated };
    setCustomStoreProductTypes(newCustomMap);
    try {
      localStorage.setItem("ffp_store_product_types", JSON.stringify(newCustomMap));
    } catch {}
    if (settings.productType?.toLowerCase() === typeToRemove.toLowerCase()) {
      updateSetting("productType", updated[0] || "");
    }
  }

  async function checkBeforeCrawl(
    sources: readonly string[], storeId: string,
    startJob: (
      allowedSources: readonly string[],
      existingShopifyAsins: readonly string[],
      refreshFamilyAsins: readonly string[],
      batchSkippedInputs?: readonly AmazonCrawlerBatchSkippedInput[],
    ) => Promise<void>,
    sequentialBatch = false,
  ): Promise<void> {
    if (preflightInFlight.current) return;
    preflightInFlight.current = true;
    setFinishedBeforeStop(null);
    setDismissedHandoffJobId(trackedJobId ?? lastJobId);
    setHandoverError(null);
    setJobControlMessage(null);
    updateCrawlerSession({ error: null });
    setIsCheckingAsins(true);
    setAsinPreflightError(null);
    setAsinPreflightMatches([]);
    setAsinPreflightFamilies([]);
    setAsinPreflightStoreId(storeId);
    const checkedUrlText = urlText;
    try {
      if (isEtsy) {
        const listingIds = [...new Set(sources.map(normalizeEtsyListingId))];
        const checked = await etsyClient.check(storeId, listingIds);
        const current = getCrawlerSessionState();
        if (current.urlText !== checkedUrlText || (current.settings.storeId || "capozen") !== storeId || current.settings.sourcePlatform !== "etsy") {
          throw new Error("Nguồn, link hoặc store đã thay đổi. Vui lòng kiểm tra lại.");
        }
        if (!checked.ready) throw new Error("Shopify đang lập chỉ mục listing Etsy. Vui lòng thử lại sau.");
        const skips: AmazonCrawlerBatchSkippedInput[] = checked.listings.flatMap(listing => {
          if (listing.status === "available" || listing.status === "queue_cleared") return [];
          return [{ asin: listing.listingId, reason: listing.status === "existing" ? "existing_shopify" as const
            : listing.status === "processing" || listing.status === "crawled_pending_sync" ? "existing_pipeline" as const : "attention" as const }];
        });
        setIsCheckingAsins(false);
        await startJob(listingIds.map(id => `https://www.etsy.com/listing/${id}`), [], [], skips);
        return;
      }
      if (sequentialBatch) {
        const batch = await prepareSequentialBatch(sources, storeId, filterShopifyAsins);
        const current = getCrawlerSessionState();
        if (current.urlText !== checkedUrlText || (current.settings.storeId || "capozen") !== storeId) {
          throw new Error("Link hoặc store đã thay đổi. Vui lòng bấm Start để kiểm tra lại.");
        }
        setIsCheckingAsins(false);
        await startJob(batch.urls, batch.existingShopifyAsins ?? [], [], batch.batchSkippedInputs);
        return;
      }
      const checked = await runAfterAmazonAsinPreflight(
        sources,
        storeId,
        checkAmazonAsins,
        async (allowedSources, existingShopifyAsins, refreshFamilyAsins) => {
        const current = getCrawlerSessionState();
        if (current.urlText !== checkedUrlText || (current.settings.storeId || "capozen") !== storeId) {
          throw new Error("Link hoặc store đã thay đổi. Vui lòng bấm Start để kiểm tra lại.");
        }
          // startJob waits for the entire crawl, not just job creation.
          // Preflight must stop masking live progress before that long-running await.
          setIsCheckingAsins(false);
          await startJob(allowedSources, existingShopifyAsins, refreshFamilyAsins);
        },
      );
      if (!checked.ready) {
        setAsinPreflightError("Shopify đang lập chỉ mục custom.amazon_asin. Vui lòng thử lại sau.");
        return;
      }
      if (checked.matches.length > 0) {
        setAsinPreflightMatches(checked.matches);
      }
      setAsinPreflightFamilies(checked.families.filter((family) =>
        family.status !== "available" || family.hasExistingFamilyProducts || family.recoveredStaleRegistry,
      ));
    } catch (caught: unknown) {
      setAsinPreflightError(caught instanceof Error ? caught.message : "Không kiểm tra được ASIN trên Shopify.");
    } finally {
      preflightInFlight.current = false;
      setIsCheckingAsins(false);
    }
  }

  async function handleStart(): Promise<void> {
    if (inputAnalysis.invalidEntries.length > 0) {
      crawlerInputRef.current?.focus();
      return;
    }
    if (!hasSavedStoreConfig || !storeConfig?.defaults) {
      setAsinPreflightError("Tải và lưu cấu hình Vendor, Profile cào và ảnh cho store trước khi cào.");
      return;
    }
    const sources = [...urls];
    const jobSettings = { ...settings, ...storeConfig.defaults, sequentialBatch: true, vendor: storeConfig.vendor ?? undefined,
      targetClientId: selectedTargetClientId || undefined,
      targetClientName: selectedTargetClient?.displayName || undefined,
      ...(isEtsy ? { sourcePlatform: "etsy" as const, profileSlug: "default" as const, applyJeminisePreset: false } : {}),
      storeCrawlSettingsUpdatedAt: storeConfig.updatedAt ?? undefined, autoSyncAfterSeo: settings.autoSyncAfterSeo ?? true,
      ...(settings.classificationMode !== "manual" ? { classificationMode: "automatic" as const, collectionIds: [], collectionId: "", productType: "" } : {}),
      ...(usesJeminisePreset ? { productType: jeminiseProductType } : {}),
      ...(usesChillgenPreset ? { productType: chillgenProductType } : {}) };
    await checkBeforeCrawl(sources, jobSettings.storeId || "capozen", async (
      allowedSources,
      existingShopifyAsins,
      refreshFamilyAsins,
      batchSkippedInputs,
    ) => {
      setSyncMessage(null);
      setCancellationJobId(null);
      setJobControlMessage(null);
      setInspectedJobId(null);
      loadedDetail.current = null;
      await startCrawlerJob({
        managedJobs: amazonCrawlerJobs, runAmazonCrawler,
        urls: allowedSources,
        settings: jobSettings,
        existingShopifyAsins,
        refreshFamilyAsins,
        batchSkippedInputs,
        existingShopifyListingIds: isEtsy ? batchSkippedInputs?.filter(entry => entry.reason === "existing_shopify").map(entry => entry.asin) : undefined,
      });
    }, true);
  }

  async function handleStop(): Promise<void> {
    if (activeJobId && amazonCrawlerJobs) {
      const isForce = isCancellationPending;
      setControlledJobId(activeJobId);
      setCancellationJobId(activeJobId);
      setJobControlMessage(null);
      try {
        const stopped = await amazonCrawlerJobs.cancel(activeJobId, { force: isForce });
        setJobs((current) => current.map((job) => job.jobId === stopped.jobId ? stopped : job));
        abortCrawlerJob(true);
        resetCrawlerOutput();
        updateCrawlerSession({ activeJobId: null, isRunning: false, error: null });
        setJobControlTone("info");
        setJobControlMessage(
          isForce
            ? "Đã buộc dừng job. Coordinator đang dọn dẹp tiến trình."
            : "Đã nhận yêu cầu hủy job. Đang dọn dữ liệu tạm của job; cache sản phẩm được giữ nguyên."
        );
      } catch (caught: unknown) {
        setCancellationJobId(null);
        setJobControlTone("error");
        setJobControlMessage(caught instanceof Error ? caught.message : "Không gửi được yêu cầu dừng job.");
      } finally {
        refreshCrawlerMonitor(amazonCrawlerJobs);
        setControlledJobId(null);
      }
      return;
    }
    abortCrawlerJob();
  }

  async function handleDeleteJob(jobId: string): Promise<void> {
    if (!amazonCrawlerJobs || !window.confirm("Ẩn job này khỏi lịch sử Crawler? SEO Queue, xử lý ảnh và SEO Review vẫn tiếp tục chạy nền.")) return;
    setControlledJobId(jobId);
    try {
      await amazonCrawlerJobs.archive(jobId);
      setJobs((current) => current.filter((job) => job.jobId !== jobId));
      setHistoryVersion(version => version + 1);
      if (inspectedJobId === jobId) setInspectedJobId(null);
      refreshCrawlerMonitor(amazonCrawlerJobs);
      if (cancellationJobId === jobId) setCancellationJobId(null);
      setJobControlTone("success");
      setJobControlMessage("Đã ẩn job khỏi Crawler. Pipeline SEO và xử lý ảnh vẫn được giữ nguyên.");
      if (activeJobId === jobId) {
        abortCrawlerJob(true);
        updateCrawlerSession({ activeJobId: null, isRunning: false });
      }
    } catch (caught: unknown) {
      setJobControlTone("error");
      setJobControlMessage(caught instanceof Error ? caught.message : "Không xóa được job.");
    } finally {
      setControlledJobId(null);
    }
  }

  async function handleRecoverClearedFamily(
    family: AmazonAsinFamilyPreflight, action: "retry" | "recrawl",
  ): Promise<void> {
    if (!amazonCrawlerJobs?.recoverClearedFamily || !checkAmazonAsins || recoveringFamilyAsin) return;
    const storeId = settings.storeId || "capozen";
    if (storeId !== asinPreflightStoreId) {
      setAsinPreflightError("Store đã thay đổi. Bấm Start để kiểm tra lại family trước khi phục hồi.");
      return;
    }
    const reason = window.prompt(
      action === "retry" ? "Lý do xử lý lại các sản phẩm đủ điều kiện:" : "Lý do mở cào lại các ASIN đủ điều kiện:",
      action === "retry" ? "Xử lý lại sau khi dọn SEO Queue" : "Cào lại sau khi dọn SEO Queue",
    );
    if (reason === null) return;
    if (reason.trim().length < 10) {
      setAsinPreflightError("Lý do cần ít nhất 10 ký tự để lưu lịch sử thao tác.");
      return;
    }
    if (action === "recrawl" && !window.confirm(
      "Kiểm tra Shopify và mở lại ASIN đã dọn Queue hoặc đã xóa trên Shopify? Sản phẩm còn tồn tại và đang xử lý được giữ nguyên; lịch sử crawl không bị xóa.",
    )) return;
    setRecoveringFamilyAsin(family.parentAsin);
    setAsinPreflightError(null);
    try {
      const fresh = await checkAmazonAsins(storeId, family.inputAsins);
      const currentFamily = fresh.families.find((candidate) => candidate.parentAsin === family.parentAsin);
      if (!fresh.ready || !currentFamily || !["queue_cleared", "crawled_pending_sync", "reconciliation_required", "available"].includes(currentFamily.status)) {
        throw new Error("Family đang có task chạy hoặc chưa xác minh được. Hãy kiểm tra lại trước khi phục hồi.");
      }
      const recovered = await amazonCrawlerJobs.recoverClearedFamily({
        storeId, parentAsin: family.parentAsin, action, reason: reason.trim(),
      });
      const refreshed = await checkAmazonAsins(storeId, family.inputAsins);
      setAsinPreflightFamilies(refreshed.families);
      setAsinPreflightMatches(refreshed.matches);
      setJobControlTone("success");
      setJobControlMessage(action === "retry"
        ? `Đã xếp lại ${recovered.recovered} sản phẩm từ dữ liệu crawl đã lưu; Pipeline Worker sẽ bàn giao vào SEO Queue.`
        : `Đã mở cào lại ${recovered.releasedAsins} ASIN đủ điều kiện. Sản phẩm còn trên Shopify và đang ở Queue/Review được giữ nguyên. Bấm Start để tạo job mới.`);
    } catch (caught: unknown) {
      setAsinPreflightError(caught instanceof Error ? caught.message : "Không thể phục hồi family.");
    } finally {
      setRecoveringFamilyAsin(null);
    }
  }

  async function handleStopJob(jobId: string): Promise<void> {
    if (!amazonCrawlerJobs || controlledJobId) return;
    if (jobId === activeJobId) {
      await handleStop();
      return;
    }
    const targetJob = jobs.find((job) => job.jobId === jobId);
    const isForce = targetJob?.status === "cancelling";
    setControlledJobId(jobId);
    setCancellationJobId(jobId);
    setJobControlMessage(null);
    try {
      const stopped = await amazonCrawlerJobs.cancel(jobId, { force: isForce });
      setJobs((current) => current.map((job) => job.jobId === stopped.jobId ? stopped : job));
      abortCrawlerJob(true);
      resetCrawlerOutput();
      updateCrawlerSession({ activeJobId: null, isRunning: false, error: null });
      setJobControlTone("info");
      setJobControlMessage(
        isForce
          ? "Đã buộc dừng job. Coordinator đang dọn dẹp tiến trình."
          : "Đã nhận yêu cầu hủy job. Đang dọn dữ liệu tạm của job; cache sản phẩm được giữ nguyên."
      );
    } catch (caught: unknown) {
      setCancellationJobId(null);
      setJobControlTone("error");
      setJobControlMessage(caught instanceof Error ? caught.message : "Không dừng được job.");
    } finally {
      refreshCrawlerMonitor(amazonCrawlerJobs);
      setControlledJobId(null);
    }
  }

  async function handlePauseResumeJob(job: AmazonCrawlerJobSnapshot): Promise<void> {
    if (!amazonCrawlerJobs || controlledJobId) return;
    const shouldResume = job.executionState !== "active";
    setControlledJobId(job.jobId);
    setJobControlMessage(null);
    try {
      const updated = shouldResume
        ? await amazonCrawlerJobs.resume(job.jobId)
        : await amazonCrawlerJobs.pause(job.jobId);
      setJobs((current) => current.map((currentJob) => currentJob.jobId === updated.jobId ? updated : currentJob));
      setJobControlTone("info");
      setJobControlMessage(shouldResume
        ? "Đã tiếp tục job; các ASIN chưa xử lý sẽ được cấp lại, kết quả đã hoàn tất được giữ nguyên."
        : updated.executionState === "paused"
          ? "Job đã tạm dừng; kết quả đã lưu được giữ nguyên. Pipeline của sản phẩm đã crawl vẫn tiếp tục."
          : "Đang tạm dừng: Coordinator đã ngừng cấp ASIN mới và chờ task đang chạy kết thúc an toàn.");
    } catch (caught: unknown) {
      setJobControlTone("error");
      setJobControlMessage(caught instanceof Error ? caught.message : "Không thể cập nhật trạng thái tạm dừng job.");
    } finally {
      refreshCrawlerMonitor(amazonCrawlerJobs);
      setControlledJobId(null);
    }
  }

  async function handleCancelTask(jobId: string, taskId: string, asin: string): Promise<void> {
    if (!amazonCrawlerJobs || controlledJobId || isJobSnapshotStale || stoppingTask.current) return;
    stoppingTask.current = true;
    setControlledTaskId(taskId);
    setFinishedBeforeStop(null);
    setJobControlMessage(null);
    try {
      const receipt = await amazonCrawlerJobs.cancelTask(taskId);
      if (receipt.jobId !== jobId) throw new Error("Không xác minh được phiên cào của link vừa chọn.");
      const state = receipt.state;
      setJobs((current) => current.map((job) => job.jobId !== jobId ? job : {
        ...job,
        progress: {
          ...job.progress,
          taskControls: job.progress.taskControls?.flatMap(task => task.taskId !== taskId ? [task]
            : state === "finished" ? [] : [{ ...task, state }]),
        },
      }));
      setJobControlTone("info");
      if (state === "finished") setFinishedBeforeStop({ jobId, asin });
    } catch (caught: unknown) {
      setJobControlTone("error");
      setJobControlMessage(caught instanceof Error ? caught.message : `Chưa gửi được yêu cầu dừng ${asin}.`);
    } finally {
      stoppingTask.current = false;
      refreshCrawlerMonitor(amazonCrawlerJobs);
      setControlledTaskId(null);
    }
  }

  async function handleRunAgain(job: AmazonCrawlerJobSnapshot): Promise<void> {
    if (!amazonCrawlerJobs || controlledJobId || isCheckingAsins) return;
    let inputs = job.inputs;
    if (inputs.length === 0 && (urls.length === 0 || isEtsy || job.settings.sourcePlatform === "etsy")) {
      try { inputs = await amazonCrawlerJobs.inputs(job.jobId); }
      catch { setJobControlTone("error"); setJobControlMessage("Không tải được link của phiên đã chọn."); return; }
    }
    if (isEtsy || job.settings.sourcePlatform === "etsy") {
      updateCrawlerSession({ urlText: inputs.join("\n"), settings: { ...settings, sourcePlatform: job.settings.sourcePlatform ?? "amazon" } });
      setWorkspaceSection("crawl");
      setJobControlMessage("Đã đưa link về ô cào. Kiểm tra cấu hình rồi bấm Bắt đầu cào để kiểm tra trùng lại.");
      return;
    }
    if (!hasSavedStoreConfig || !storeConfig?.defaults) {
      setJobControlTone("error");
      setJobControlMessage("Tải và lưu cấu hình store trước khi chạy lại.");
      return;
    }
    const sources = urls.length > 0 ? [...urls] : [...inputs];
    await checkBeforeCrawl(sources, settings.storeId || "capozen", async (
      allowedSources,
      existingShopifyAsins,
      refreshFamilyAsins,
    ) => {
      setControlledJobId(job.jobId);
      setCancellationJobId(null);
      try {
        const replacement = await amazonCrawlerJobs.replace(job.jobId, {
          ...settings,
          ...storeConfig.defaults,
          vendor: storeConfig.vendor ?? undefined,
          storeCrawlSettingsUpdatedAt: storeConfig.updatedAt ?? undefined,
          urls: allowedSources,
          existingShopifyAsins,
          refreshFamilyAsins,
        });
        updateCrawlerSession({ activeJobId: replacement.jobId, isRunning: true, progress: replacement.progress, error: null });
        setJobs((current) => [replacement, ...current]);
        setJobControlTone("success");
        setJobControlMessage(`Đã tạo replacement job ${replacement.jobId.slice(0, 8)}.`);
      } catch (caught: unknown) {
        setJobControlTone("error");
        setJobControlMessage(caught instanceof Error ? caught.message : "Không tạo được replacement job.");
      } finally {
        setControlledJobId(null);
      }
    });
  }

  async function handleRetrySyncs(): Promise<void> {
    if (!output || isRetryingSync || !retryAmazonCrawlerSyncs) return;
    setIsRetryingSync(true);
    setSyncMessage(null);
    try {
      const retried = await retryAmazonCrawlerSyncs(output.jobId, {
        onProgress: (nextProgress) => updateCrawlerSession({ progress: nextProgress }),
        onProducts: (products) => updateCrawlerSession({ liveProducts: [...products] }),
      });
      if (retried.output) {
        updateCrawlerSession({
          output: retried.output,
          liveProducts: [...retried.output.products],
        });
      }
      setSyncMessage(`Đã đưa ${retried.retried} product lỗi trở lại hàng đợi Shopify.`);
      notifyUser({
        title: "🛍️ Shopify Sync Retry hoàn tất",
        message: `Đã đưa ${retried.retried} sản phẩm lỗi trở lại hàng đợi Shopify.`,
        type: "info",
        sound: "chime",
        url: "/amazon-crawler",
      });
    } catch (caught: unknown) {
      const errorMsg = caught instanceof Error ? caught.message : "Không thể retry Shopify sync.";
      setSyncMessage(errorMsg);
      notifyUser({
        title: "❌ Shopify Sync Retry thất bại",
        message: errorMsg,
        type: "error",
        sound: "alert",
        url: "/amazon-crawler",
      });
    } finally {
      setIsRetryingSync(false);
    }
  }

  function handleDownload(): void {
    if (output === null) return;
    const blob = new Blob([JSON.stringify(output, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = output.exportFilename ?? `amazon-crawl-${output.jobId}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function handleClearCache(): Promise<void> {
    if (isRunning || coordinatorActiveJob || isMaintainingCache || !window.confirm("Xóa toàn bộ cache Amazon trên mọi agent, gồm family, negative, partial và ảnh đã xử lý? Các lần crawl sau sẽ tải lại dữ liệu.")) return;
    setIsClearingCache(true);
    setCacheMessage(null);
    try {
      const result = await clearCrawlerCacheAndOutput(clearAmazonCrawlerCache);
      const megabytes = result.removedBytes / (1024 * 1024);
      const acknowledgements = result.requestedClients === undefined
        ? ""
        : ` ${result.respondedClients ?? 0}/${result.requestedClients} agent đang kết nối đã phản hồi (${result.failedClients ?? 0} lỗi); agent chưa phản hồi sẽ xóa khi kết nối lại.`;
      setCacheMessage(`Đã xử lý yêu cầu xóa cache: ${result.removedFiles} file (${megabytes.toFixed(2)} MB).${acknowledgements}`);
    } catch (caught: unknown) {
      setCacheMessage(caught instanceof Error ? `Không thể xóa cache: ${caught.message}` : "Không thể xóa cache.");
    } finally {
      setIsClearingCache(false);
    }
  }

  async function handleInvalidateProductCache(): Promise<void> {
    if (!amazonCrawlerJobs || isRunning || coordinatorActiveJob || isMaintainingCache) return;
    const asin = cacheAsin.trim().toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(asin)) {
      setCacheMessage("ASIN phải gồm đúng 10 chữ hoặc số.");
      return;
    }
    setIsInvalidatingCache(true);
    setCacheMessage(null);
    try {
      const result = await amazonCrawlerJobs.invalidateProductCache(asin, settings.amazonZip);
      setCacheMessage(`Đã gửi lệnh xóa cache ${asin} tại ZIP ${settings.amazonZip}: ${result.respondedClients ?? 0}/${result.requestedClients ?? 0} agent phản hồi (${result.failedClients ?? 0} lỗi). Agent chưa phản hồi sẽ cập nhật khi kết nối lại.`);
      setCacheAsin("");
    } catch (caught: unknown) {
      setCacheMessage(caught instanceof Error ? `Không thể vô hiệu hóa cache: ${caught.message}` : "Không thể vô hiệu hóa cache.");
    } finally {
      setIsInvalidatingCache(false);
    }
  }

  async function handleClearTemporaryData(): Promise<void> {
    if (!amazonCrawlerJobs || isRunning || coordinatorActiveJob || isMaintainingCache) return;
    setIsClearingTemporaryData(true);
    setCacheMessage(null);
    try {
      const result = await amazonCrawlerJobs.clearTemporaryData();
      setCacheMessage(`Đã dọn ${result.discardedJobs ?? 0} job mồ côi và ${result.removedFiles} file tạm; ${result.respondedClients ?? 0}/${result.requestedClients ?? 0} agent phản hồi (${result.failedClients ?? 0} lỗi). Agent offline sẽ dọn khi kết nối lại; cache sản phẩm được giữ nguyên.`);
    } catch (caught: unknown) {
      setCacheMessage(caught instanceof Error ? `Không thể dọn dữ liệu tạm: ${caught.message}` : "Không thể dọn dữ liệu tạm.");
    } finally {
      setIsClearingTemporaryData(false);
    }
  }

  async function handleHandover(): Promise<void> {
    if (!onHandoverToSeo || resultProducts.length === 0 || isHandingOver) return;
    setIsHandingOver(true);
    setHandoverError(null);
    try {
      await onHandoverToSeo(resultProducts);
      try {
        window.localStorage.setItem("ffp_seo_review_selected_store", activeStoreId);
      } catch {
        // ignore
      }
      notifyUser({
        title: "📦 Bàn giao sang SEO Review",
        message: `Đã bàn giao ${resultProducts.length} sản phẩm sang bộ phận SEO Review cho Store ${activeStoreId.toUpperCase()} thành công!`,
        type: "success",
        sound: "chime",
        url: `/seo-review?storeId=${encodeURIComponent(activeStoreId)}`,
      });
      navigate(`/seo-review?storeId=${encodeURIComponent(activeStoreId)}`);
    } catch (caught: unknown) {
      const msg = caught instanceof Error ? caught.message : String(caught);
      setHandoverError(`Lỗi khi bàn giao sang SEO Review: ${msg}`);
      notifyUser({
        title: "❌ Bàn giao SEO thất bại",
        message: msg,
        type: "error",
        sound: "alert",
        url: "/amazon-crawler",
      });
    } finally {
      setIsHandingOver(false);
    }
  }

  const agentPanel = (
      <section className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-semibold text-slate-900 dark:text-slate-100">Crawler clients</h2>
            <p className="text-xs text-slate-600 dark:text-slate-400">Tự cập nhật mỗi 5 giây · job chỉ được tạo khi có ít nhất một client online. Dừng một agent sẽ trả task chưa hoàn tất về hàng đợi và giữ dữ liệu server đã xác nhận.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full bg-slate-50 dark:bg-slate-800 px-3 py-1 text-xs text-slate-900 dark:text-slate-100">
              {isClientSnapshotStale
                ? `${connectedClients.length} kết nối lần cuối · trạng thái hiện chưa xác minh`
                : `${connectedClients.length} đang kết nối`}
            </span>
            <a
              className="inline-flex items-center rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-blue-700"
              href={agentRelease?.downloadUrl ?? AGENT_RELEASE_FALLBACK_URL}
              rel="noreferrer"
              target="_blank"
            >
              Tải Agent cho Windows
            </a>
          </div>
        </div>
        {isLoadingAgentRelease ? <p className="mt-3 text-xs text-slate-600 dark:text-slate-400">Đang kiểm tra phiên bản Agent mới nhất...</p> : null}
        {agentRelease ? (
          <p className="mt-3 text-xs text-slate-600 dark:text-slate-400">
            Bản mới nhất: <strong className="text-slate-900 dark:text-slate-100">v{agentRelease.version}</strong>
            {` · ${formatDownloadSize(agentRelease.sizeBytes)} · `}
            <a className="text-blue-700 dark:text-blue-300 hover:text-blue-700 dark:hover:text-blue-300" href={agentRelease.checksumUrl} rel="noreferrer" target="_blank">SHA-256</a>
          </p>
        ) : null}
        {agentReleaseError ? (
          <p className="mt-3 text-xs text-amber-700 dark:text-amber-300">
            {agentReleaseError} Nút tải sẽ mở trang GitHub Releases.
          </p>
        ) : null}
        {agentRelease && outdatedClients.length > 0 ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 p-3">
            <p className="text-sm text-amber-700 dark:text-amber-300">
              Có bản Agent v{agentRelease.version}. {outdatedClients.length} client đang dùng phiên bản cũ và cần cập nhật.
            </p>
            <a
              className="rounded-lg border border-amber-300 dark:border-amber-800 px-3 py-1.5 text-xs font-semibold text-amber-700 dark:text-amber-300 transition hover:bg-amber-50 dark:hover:bg-amber-950/80"
              href={agentRelease.downloadUrl}
              rel="noreferrer"
              target="_blank"
            >
              Tải bản cập nhật
            </a>
          </div>
        ) : null}
        {isLoadingClients ? <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">Đang kiểm tra client...</p> : null}
        {clientError ? <p className="mt-3 text-sm text-rose-700 dark:text-rose-300" role="alert">{clientError}</p> : null}
        {lastClientRefreshAt !== null ? <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Lần cập nhật danh sách agent: {new Date(lastClientRefreshAt).toLocaleTimeString()}{isClientSnapshotStale ? " · dữ liệu hiển thị là snapshot cũ; thao tác agent tạm khóa" : ""}</p> : null}
        {amazonCrawlerAdmissionGate ? (
          <div className={`mt-4 rounded-lg border p-3 ${admissionGate?.state === "STOPPED" ? "border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60" : "border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"}`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Global crawler admission: {admissionGate?.state === "STOPPED" ? "STOPPED" : admissionGate ? "OPEN" : "đang tải…"}
                </p>
                <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">Soft stop chặn lease mới và không cho bắt đầu task đang chờ; task đang thực thi được hoàn tất. Không hủy job, purge kết quả hoặc dừng SEO/Shopify.</p>
                {admissionGate ? <p className="mt-1 text-xs text-slate-700 dark:text-slate-300">Agent xác nhận gate: {admissionGate.confirmedAgents} đã xác nhận · {admissionGate.pendingAgents} đang chờ.</p> : null}
                {admissionGate?.pendingAgents ? <ul className="mt-1 text-xs text-amber-700 dark:text-amber-300" aria-label="Agent chờ xác nhận global gate">
                {admissionGate.confirmations.filter((agent) => agent.status === "pending_confirmation" && agent.isConnected).map((agent) => (
                    <li key={agent.agentId}>{agent.displayName} — {agent.isConnected ? "đang xác nhận" : "offline, sẽ nhận gate khi kết nối lại"}</li>
                  ))}
                </ul> : null}
                {admissionGate?.actor ? <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Cập nhật bởi {admissionGate.actor} · {admissionGate.reason}</p> : null}
              </div>
              <button type="button" disabled={!admissionGate || isChangingAdmissionGate || admissionGateReason.trim().length < 3}
                onClick={() => void handleAdmissionGateChange()}
                className={`rounded-lg px-3 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50 ${admissionGate?.state === "STOPPED" ? "border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300" : "border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300"}`}>
                {isChangingAdmissionGate ? "Đang lưu…" : admissionGate?.state === "STOPPED" ? "Mở lại nhận task" : "Dừng nhận task mới"}
              </button>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <input aria-label="Lý do đổi admission gate" className="min-w-64 flex-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                maxLength={500} placeholder="Lý do (bắt buộc, tối thiểu 3 ký tự)" value={admissionGateReason}
                onChange={(event) => setAdmissionGateReason(event.target.value)} />
            </div>
            {admissionGateError ? <p className="mt-2 text-sm text-rose-700 dark:text-rose-300" role="alert">{admissionGateError}</p> : null}
          </div>
        ) : null}
        {commandError ? <p className="mt-3 text-sm text-rose-700 dark:text-rose-300" role="alert">{commandError}</p> : null}
        {!isLoadingClients && !clientError && connectedClients.length === 0 ? <p className="mt-3 text-sm text-amber-700 dark:text-amber-300">Hiện không có crawler agent nào đang kết nối. Agent offline được ẩn khỏi danh sách.</p> : null}
        {connectedClients.length > 0 ? <label className="mt-3 flex max-w-sm items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
          Lọc Agent group
          <select aria-label="Lọc theo Agent group" value={clientGroupFilter}
            onChange={(event) => { setClientGroupFilter(event.target.value); setClientPage(0); }}
            className="min-w-40 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-slate-900 dark:text-slate-100">
            <option value="all">Tất cả group ({connectedClients.length})</option>
            {clientGroups.map((group) => <option key={group} value={group}>{group} ({connectedClients.filter((client) => (client.agentGroup ?? "default") === group).length})</option>)}
          </select>
        </label> : null}
        {clientGroupFilter !== "all" && amazonCrawlerCommands ? <div className="mt-3 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-3">
          <p className="text-xs text-slate-700 dark:text-slate-300">Bulk actions chỉ nhắm group <strong>{clientGroupFilter}</strong> ({filteredClients.length} agent); phạm vi không áp dụng cho group khác.</p>
          <label className="mt-2 block max-w-xl text-xs text-slate-600 dark:text-slate-400">Lý do kiểm toán
            <input value={bulkCommandReason} onChange={(event) => setBulkCommandReason(event.target.value)} maxLength={500}
              className="mt-1 w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-slate-900 dark:text-slate-100"
              placeholder="Nhập lý do (tối thiểu 10 ký tự)" />
          </label>
          <div className="mt-2 flex flex-wrap gap-2">
            {(["PAUSE", "RESUME", "DRAIN"] as const).map((type) => <button key={type} type="button"
              disabled={isBulkCommandRunning || isClientSnapshotStale || bulkCommandReason.trim().length < 10 || filteredClients.length === 0}
              onClick={() => void handleBulkGroupCommand(type)}
              className="rounded border border-blue-200 dark:border-blue-800 px-2 py-1 text-xs text-blue-700 dark:text-blue-300 disabled:opacity-50">
              {isBulkCommandRunning ? "Đang gửi…" : type === "PAUSE" ? "Tạm dừng group" : type === "RESUME" ? "Tiếp tục group" : "DRAIN group"}
            </button>)}
          </div>
          {bulkCommandMessage ? <p role="status" className="mt-2 text-xs text-slate-700 dark:text-slate-300">{bulkCommandMessage}</p> : null}
        </div> : null}
        {filteredClients.length === 0 && connectedClients.length > 0 ? <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">Không có Agent đang kết nối trong group đã chọn.</p> : null}
        {connectedClients.length > 0 ? (
          <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {visibleClients.map((client) => {
              const clientCommandHistory = commandHistories[client.id] ?? [];
              const latestUpdate = [...clientCommandHistory].reverse().find((command) => command.type === "UPDATE_AGENT");
              const latestUpdateResult = latestUpdate?.events.map((event) => event.detail.result)
                .find((value): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value));
              const canRollbackLatestUpdate = latestUpdate?.status === "FAILED" && latestUpdateResult?.rollbackAvailable === true;
              return (
              <article className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-3" key={client.id}>
                <div className="flex items-center justify-between gap-2">
                  <strong className="truncate text-sm" title={client.displayName}>{client.displayName}</strong>
                  {(() => {
                    const presence = getCrawlerClientPresence(client.isConnected, client.status, isClientSnapshotStale);
                    const toneClass = presence.tone === "offline" ? "text-rose-700 dark:text-rose-300" : presence.tone === "warning" ? "text-amber-700 dark:text-amber-300" : presence.tone === "unknown" ? "text-slate-600 dark:text-slate-400" : "text-emerald-700 dark:text-emerald-300";
                    return <span className={`text-xs font-semibold ${toneClass}`}>{presence.label}</span>;
                  })()}
                </div>
                <div className="mt-1 flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
                  <span>Agent v{client.agentVersion}</span>
                  <span className="rounded border border-slate-300 dark:border-slate-700 px-1.5 py-0.5">group: {client.agentGroup ?? "default"}</span>
                  {agentRelease ? (
                    <span className={`rounded-full px-2 py-0.5 font-semibold ${
                      getAgentVersionStatus(client.agentVersion, agentRelease.version) === "outdated"
                        ? "bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300"
                        : getAgentVersionStatus(client.agentVersion, agentRelease.version) === "unknown"
                          ? "bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-400"
                          : "bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300"
                    }`}>
                      {getAgentVersionStatus(client.agentVersion, agentRelease.version) === "outdated"
                        ? "Cần cập nhật"
                        : getAgentVersionStatus(client.agentVersion, agentRelease.version) === "unknown"
                          ? "Không xác định"
                          : "Mới nhất"}
                    </span>
                  ) : null}
                </div>
                <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">{client.activeTasks} đang chạy · {client.availableSlots}/{client.maxConcurrentInputs} slot trống</p>
                {client.observability?.workerHealth?.state === "degraded" ? (
                  <p className="mt-1 text-xs text-amber-700 dark:text-amber-300" role="status">
                    Worker degraded: {client.observability.workerHealth.failuresInWindow}/{client.observability.workerHealth.failureLimit} lỗi trong {Math.round(client.observability.workerHealth.windowSeconds / 60)} phút · concurrency giảm còn {client.observability.workerHealth.effectiveConcurrency}/{client.observability.workerHealth.configuredConcurrency}.
                  </p>
                ) : null}
                {client.leasedTasks === client.activeTasks ? null : <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">{client.leasedTasks} lease trên server đang chờ đồng bộ</p>}
                {amazonCrawlerCommands ? <div className="mt-3 border-t border-slate-300 dark:border-slate-700 pt-3">
                  <details className="mb-3 rounded border border-slate-300 dark:border-slate-700 p-2">
                    <summary className="cursor-pointer text-xs text-slate-700 dark:text-slate-300">Cấu hình agent · desired v{client.desiredConfigVersion ?? 0} / applied v{client.appliedConfigVersion ?? 0}</summary>
                    {(() => {
                      const config = agentConfigDrafts[client.id] ?? client.desiredAgentConfig ?? DEFAULT_AMAZON_CRAWLER_AGENT_CONFIG;
                      return <div className="mt-2 grid grid-cols-2 gap-2 text-xs">
                        {(["maxConcurrentInputs", "heartbeatIntervalSeconds", "clientOfflineAfterSeconds", "leaseSeconds"] as const).map((field) => <label key={field} className="text-slate-600 dark:text-slate-400">
                          {field}<input type="number" min={1} value={config[field]} onChange={(event) => updateAgentConfig(client.id, (current) => ({ ...current, [field]: Number(event.target.value) }))}
                            className="mt-1 w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-slate-900 dark:text-slate-100" />
                        </label>)}
                        <button type="button" disabled={commandBusyClientId !== null || isClientSnapshotStale || !client.isConnected}
                          onClick={() => void handleAgentConfigReload(client)}
                          className="col-span-2 rounded border border-blue-200 dark:border-blue-800 px-2 py-1 text-blue-700 dark:text-blue-300 disabled:opacity-50">
                          {commandBusyClientId === client.id ? "Đang áp dụng…" : "Lưu và áp dụng cấu hình"}
                        </button>
                        <p className="col-span-2 text-slate-500 dark:text-slate-400">Server kiểm tra ràng buộc heartbeat/offline/lease. Config không chứa proxy secret hoặc đường dẫn local.</p>
                      </div>;
                    })()}
                  </details>
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-slate-700 dark:text-slate-300">Lệnh: {client.desiredExecutionState === "PAUSED" ? (client.appliedExecutionState === "PAUSED" ? "đã dừng nhận việc" : "đang dừng nhận việc")
                      : client.desiredExecutionState === "DRAINING" ? "đang DRAIN"
                      : client.desiredExecutionState === "DRAINED" ? "đã DRAINED"
                        : client.appliedExecutionState === "RUNNING" ? "đang hoạt động" : "đang tiếp tục nhận việc"}</span>
                    <button type="button" disabled={commandBusyClientId !== null || isClientSnapshotStale || client.desiredExecutionState === "DRAINING"}
                      onClick={() => void handleAgentExecutionCommand(client)}
                      className="rounded border border-blue-200 dark:border-blue-800 px-2 py-1 text-blue-700 dark:text-blue-300 disabled:cursor-not-allowed disabled:opacity-50">
                      {commandBusyClientId === client.id ? "Đang gửi…" : client.desiredExecutionState === "PAUSED" || client.desiredExecutionState === "DRAINED" ? "Tiếp tục nhận việc" : "Dừng nhận việc"}
                    </button>
                  </div>
                  <details open={historyClientId === client.id}
                    onToggle={event => {
                      const open = event.currentTarget.open;
                      setHistoryClientId(previous => open ? client.id : previous === client.id ? null : previous);
                    }} className="mt-3 space-y-2 rounded border border-slate-200 dark:border-slate-700 p-3">
                    <summary className="cursor-pointer text-sm text-slate-600 dark:text-slate-400">Quản trị nâng cao</summary>
                    <label className="block text-xs text-slate-700 dark:text-slate-300" htmlFor={`pending-purge-tasks-${client.id}`}>
                      Purge assignment chưa chạy (nhập task ID, cách nhau bằng dấu phẩy hoặc dòng mới)
                    </label>
                    <textarea id={`pending-purge-tasks-${client.id}`} rows={2}
                      value={purgeTaskScopes[client.id] ?? ""}
                      onChange={(event) => {
                        setPurgeTaskScopes((current) => ({ ...current, [client.id]: event.target.value }));
                        setPurgePreviews((current) => {
                          const next = { ...current };
                          delete next[client.id];
                          return next;
                        });
                      }}
                      className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs text-slate-900 dark:text-slate-100"
                      placeholder="task-id-1, task-id-2" />
                    <label className="block text-xs text-slate-700 dark:text-slate-300" htmlFor={`pending-purge-reason-${client.id}`}>Lý do</label>
                    <input id={`pending-purge-reason-${client.id}`} value={purgeReasons[client.id] ?? ""}
                      onChange={(event) => setPurgeReasons((current) => ({ ...current, [client.id]: event.target.value }))}
                      className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs text-slate-900 dark:text-slate-100"
                      placeholder="Ít nhất 10 ký tự" />
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="button" disabled={commandBusyClientId !== null || isClientSnapshotStale
                        || !client.isConnected || (purgeReasons[client.id] ?? "").trim().length < 10}
                        onClick={() => void handleAgentSelfTest(client)}
                        className="rounded border border-blue-200 dark:border-blue-800 px-2 py-1 text-xs text-blue-700 dark:text-blue-300 disabled:opacity-50">
                        Chạy self-test
                      </button>
                      <button type="button" disabled={commandBusyClientId !== null || isClientSnapshotStale
                        || client.desiredExecutionState !== "RUNNING" || (purgeReasons[client.id] ?? "").trim().length < 10}
                        onClick={() => void handleAgentDrain(client)}
                        className="rounded border border-blue-200 dark:border-blue-800 px-2 py-1 text-xs text-blue-700 dark:text-blue-300 disabled:opacity-50">
                        DRAIN agent
                      </button>
                      <button type="button" disabled={commandBusyClientId !== null || isClientSnapshotStale
                        || !client.isConnected || client.desiredExecutionState !== "DRAINED"
                        || client.appliedExecutionState !== "DRAINED" || client.activeTasks !== 0
                        || (purgeReasons[client.id] ?? "").trim().length < 10}
                        onClick={() => void handleAgentUpdate(client)}
                        className="rounded border border-emerald-200 dark:border-emerald-800 px-2 py-1 text-xs text-emerald-700 dark:text-emerald-300 disabled:opacity-50">
                        Cập nhật đã DRAINED
                      </button>
                      {canRollbackLatestUpdate ?
                        <button type="button" disabled={commandBusyClientId !== null || isClientSnapshotStale
                          || !client.isConnected || client.desiredExecutionState !== "DRAINED"
                          || client.appliedExecutionState !== "DRAINED" || client.activeTasks !== 0
                          || (purgeReasons[client.id] ?? "").trim().length < 10}
                          onClick={() => void handleAgentRollback(client)}
                          className="rounded border border-rose-200 dark:border-rose-800 px-2 py-1 text-xs text-rose-700 dark:text-rose-300 disabled:opacity-50">
                          Rollback bản cập nhật lỗi
                        </button> : null}
                      <button type="button" disabled={commandBusyClientId !== null || isClientSnapshotStale || !client.isConnected || client.appliedExecutionState !== "PAUSED"
                        || (purgeReasons[client.id] ?? "").trim().length < 10}
                        onClick={() => void handleAgentRestart(client, "RESTART_WORKERS")}
                        className="rounded border border-amber-200 dark:border-amber-800 px-2 py-1 text-xs text-amber-700 dark:text-amber-300 disabled:opacity-50">
                        Restart workers
                      </button>
                      <button type="button" disabled={commandBusyClientId !== null || isClientSnapshotStale || !client.isConnected || client.appliedExecutionState !== "PAUSED"
                        || (purgeReasons[client.id] ?? "").trim().length < 10}
                        onClick={() => void handleAgentRestart(client, "RESTART_AGENT")}
                        className="rounded border border-rose-200 dark:border-rose-800 px-2 py-1 text-xs text-rose-700 dark:text-rose-300 disabled:opacity-50">
                        Restart agent
                      </button>
                      <span className="text-xs text-slate-500 dark:text-slate-400">Cần online + PAUSED, không task chạy và lý do audit ≥10 ký tự.</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button type="button" disabled={commandBusyClientId !== null || isClientSnapshotStale || client.appliedExecutionState !== "PAUSED"}
                        onClick={() => void handlePendingPurgePreview(client)}
                        className="rounded border border-amber-200 dark:border-amber-800 px-2 py-1 text-xs text-amber-700 dark:text-amber-300 disabled:opacity-50">
                        {commandBusyClientId === client.id ? "Đang kiểm tra…" : "Kiểm tra phạm vi"}
                      </button>
                      <button type="button" disabled={commandBusyClientId !== null || isClientSnapshotStale || client.appliedExecutionState !== "PAUSED"}
                        onClick={() => void handlePurgeAllLocalPreview(client)}
                        className="rounded border border-rose-200 dark:border-rose-800 px-2 py-1 text-xs text-rose-700 dark:text-rose-300 disabled:opacity-50">
                        Preview purge-all
                      </button>
                      {purgePreviews[client.id] ? <span className="text-xs text-slate-700 dark:text-slate-300">
                        {purgePreviews[client.id].scope === "all-local" ? "Toàn agent: " : "Scope IDs: "}
                        {purgePreviews[client.id].pendingCount} pending · {purgePreviews[client.id].ineligibleCount} không hợp lệ
                      </span> : null}
                      {purgePreviews[client.id]?.pendingCount && purgePreviews[client.id]?.ineligibleCount === 0 ?
                        <button type="button" disabled={commandBusyClientId !== null || isClientSnapshotStale || (purgeReasons[client.id] ?? "").trim().length < 10}
                          onClick={() => void handlePendingPurge(client)}
                        className="rounded border border-rose-200 dark:border-rose-800 px-2 py-1 text-xs text-rose-700 dark:text-rose-300 disabled:opacity-50">
                          {purgePreviews[client.id].scope === "all-local" ? "Purge all local" : "Purge pending"}
                        </button> : null}
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400">Chỉ thao tác khi agent PAUSED; task đang chạy và outbox không bị xóa.</p>
                  {(commandHistories[client.id] ?? []).slice(-3).reverse().map((command) => {
                    const result = command.events.map((event) => event.detail.result).find((value): value is Record<string, unknown> =>
                      typeof value === "object" && value !== null && !Array.isArray(value));
                    return <div key={command.commandId} className="mt-2 text-xs text-slate-600 dark:text-slate-400">
                      #{command.sequence} {command.type === "PAUSE" ? "Tạm dừng" : command.type === "RESUME" ? "Tiếp tục"
                        : command.type === "DRAIN" ? "Drain agent"
                        : command.type === "RUN_SELF_TEST" ? "Self-test agent"
                        : command.type === "UPDATE_AGENT" ? "Cập nhật Agent"
                        : command.type === "ROLLBACK_AGENT" ? "Rollback Agent"
                        : command.type === "PURGE_ALL_LOCAL_TASKS" ? "Purge all local"
                        : command.type === "PURGE_PENDING_TASKS" ? "Purge pending"
                        : command.type === "RESTART_AGENT" ? "Restart agent" : "Restart workers"} — {command.status}
                      {command.events.length ? <span> · {command.events.map((event) => event.status).join(" → ")}</span> : null}
                      {command.type === "DRAIN" ? <p>{command.status === "SUCCESS"
                        ? "Agent DRAINED sau khi hết task và server ACK toàn bộ outbox."
                        : "Đang chờ task kết thúc và server ACK outbox; timeout/mất mạng không xóa dữ liệu."}</p> : null}
                      {command.type === "UPDATE_AGENT" && result ? <p>
                        {typeof result.previousVersion === "string" ? result.previousVersion : "?"} → {typeof result.version === "string" ? result.version : "?"}
                        {` · identity ${result.identityRetained === true ? "được giữ" : "chưa xác nhận"}`}
                        {` · outbox còn ${typeof result.pendingOutboxCount === "number" ? result.pendingOutboxCount : "?"}`}
                        {` · self-test ${typeof result.selfTestStatus === "string" ? result.selfTestStatus : "?"}`}
                      </p> : null}
                      {command.type === "RUN_SELF_TEST" && result ? <p>Self-test: {typeof result.status === "string" ? result.status : "không rõ"}
                        {typeof result.checks === "object" && result.checks !== null ? ` · ${Object.entries(result.checks as Record<string, unknown>)
                          .map(([name, check]) => `${name}: ${typeof check === "object" && check !== null && "status" in check ? String(check.status) : "không rõ"}`)
                          .join(" · ")}` : ""}</p> : null}
                      {result && typeof result.beforeCount === "number" ? <p>Trước {result.beforeCount} · đã purge {typeof result.purgedCount === "number" ? result.purgedCount : 0} · còn {typeof result.afterCount === "number" ? result.afterCount : 0}</p> : null}
                      {command.type === "RESTART_AGENT" && result && typeof result.bootId === "string" ?
                        <p>Boot mới {result.bootId.slice(0, 8)} · identity {result.identityRetained === true ? "được giữ" : "chưa xác nhận"}
                          · outbox giữ lại {typeof result.pendingOutboxCount === "number" ? result.pendingOutboxCount : 0}</p> : null}
                      {command.type === "RESTART_WORKERS" && result && typeof result.clearedWorkerFailures === "number" ?
                        <p>Worker tiến trình rời rạc được xác minh đã dừng · reset {result.clearedWorkerFailures} lỗi health gần đây.</p> : null}
                      {command.error ? <p className="text-rose-700 dark:text-rose-300">{command.error}</p> : null}
                    </div>;
                  })}
                  {commandHistoryErrors[client.id] ? <p role="status" className="mt-2 text-xs text-amber-700 dark:text-amber-300">Không tải được trạng thái lệnh mới; lịch sử bên dưới có thể đã cũ.</p> : null}
                  </details>
                </div> : null}
              </article>
              );
            })}
          </div>
        ) : null}
        {filteredClients.length > CLIENTS_PER_PAGE ? <div className="mt-3 flex items-center justify-end gap-3 text-xs text-slate-600 dark:text-slate-400">
          <button type="button" disabled={visibleClientPage === 0} onClick={() => setClientPage(visibleClientPage - 1)} className="rounded border border-slate-300 dark:border-slate-700 px-2 py-1 disabled:opacity-40">Agent trước</button>
          <span>{visibleClientPage * CLIENTS_PER_PAGE + 1}–{Math.min((visibleClientPage + 1) * CLIENTS_PER_PAGE, filteredClients.length)} / {filteredClients.length}</span>
          <button type="button" disabled={visibleClientPage + 1 >= clientPageCount} onClick={() => setClientPage(visibleClientPage + 1)} className="rounded border border-slate-300 dark:border-slate-700 px-2 py-1 disabled:opacity-40">Agent tiếp</button>
        </div> : null}
      </section>
  );

  const historyPanel = (
    <>
      {amazonCrawlerJobs ? (
        <section className="space-y-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="font-semibold text-slate-900 dark:text-slate-100">Lịch sử phiên cào</h2>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">Chọn phiên để xem kết quả. Ẩn khỏi Crawler không xóa SEO Queue hay xử lý ảnh.</p>
            </div>
            <div className="text-right text-xs text-slate-500 dark:text-slate-400">
              <p>Tự cập nhật khi mở lịch sử</p>
              {lastJobRefreshAt !== null ? <p>{historyError ? "Đang kết nối lại · Cập nhật lần cuối" : "Cập nhật"} lúc {new Date(lastJobRefreshAt).toLocaleTimeString()}</p> : null}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-400">Phạm vi
              <select aria-label="Phạm vi lịch sử" value={isHistoryAllStores ? "all" : "current"} onChange={(event) => { setIsHistoryAllStores(event.target.value === "all"); setJobPage(0); }} className="min-w-0 max-w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-slate-900 dark:text-slate-100">
                <option value="current">Store đang chọn</option><option value="all">Tất cả store</option>
              </select>
            </label>
            {historyTotal > 5 ? <button type="button" onClick={() => { setIsHistoryExpanded((expanded) => !expanded); setJobPage(0); }} className="text-sm text-blue-700 dark:text-blue-300">{isHistoryExpanded ? "Thu gọn" : `Xem tất cả (${historyTotal})`}</button> : null}
          </div>
          {visibleJobs.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-400">{!hasLoadedJobs ? "Đang tải danh sách phiên cào…" : historyError ? "Chưa tải được lịch sử. Đang thử lại." : "Chưa có phiên cào trong phạm vi đã chọn."}</p> : (
            <div className="grid gap-2">
              {visibleJobs.map((job) => {
                const presentation = resolveCrawlerJobPresentation(job);
                const cancellationMessage = describeJobCancellation(job);
                const taskControls = job.status === "cancelling" || job.status === "cancelled" ? [] : job.progress.taskControls ?? [];
                const activeJobTasks = (job.progress.items ?? []).filter((task): task is typeof task & { taskId: string } =>
                  Boolean(task.taskId) && (task.status === "queued" || (!job.progress.taskControls && ["running", "cancelling"].includes(task.status))));
                const taskCount = activeJobTasks.length + taskControls.length;
                const hasTaskDetails = taskCount > 0 || job.cancellation.pendingAgents.length > 0 || job.cancellation.pendingPipeline.length > 0;
                return (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2" key={job.jobId}>
                    <div className="min-w-0">
                      <button type="button" disabled={!loadAmazonCrawlerJob || isRunning || isHydratingJob || isJobSnapshotStale} onClick={() => void handleSelectRecentJob(job.jobId)} className="text-left text-sm font-medium text-slate-900 dark:text-slate-100 hover:text-blue-700 dark:hover:text-blue-300 disabled:opacity-60">{job.settings.storeId || "Store mặc định"} · {new Date(job.createdAt).toLocaleString("vi-VN", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })} · {job.progress.total} link{job.settings.targetClientName ? ` · Máy: ${job.settings.targetClientName}` : ""}</button>
                      <div className="mt-1 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400"><span className="font-mono" title={job.jobId}>#{job.jobId.slice(0, 8)}</span><button type="button" aria-label={`Sao chép ID phiên ${job.jobId}`} onClick={() => void handleCopyJobId(job.jobId)} className="text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100">Sao chép ID</button></div>
                      <p className={`text-sm ${presentation.tone === "success" ? "text-emerald-700 dark:text-emerald-300" : presentation.tone === "warning" ? "text-amber-700 dark:text-amber-300" : presentation.tone === "error" ? "text-rose-700 dark:text-rose-300" : presentation.tone === "active" ? "text-blue-700 dark:text-blue-300" : "text-slate-700 dark:text-slate-300"}`}>
                        {presentation.label}
                      </p>
                      {cancellationMessage ? <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">{cancellationMessage}</p> : null}
                      {hasTaskDetails ? <details className="mt-2">
                        <summary className="cursor-pointer text-xs text-slate-600 dark:text-slate-400">Chi tiết link và trạng thái dừng · {taskCount} link</summary>
                        <div className="mt-2 max-h-60 space-y-1 overflow-auto">
                      <CrawlTaskControls tasks={taskControls} isDisabled={isJobSnapshotStale || controlledJobId !== null}
                        pendingTaskId={controlledTaskId} sourceLabel={job.settings.sourcePlatform === "etsy" ? "listing" : "ASIN"}
                        onStop={task => void handleCancelTask(job.jobId, task.taskId, task.asin)} />
                      {activeJobTasks.map((task) => (
                        <div className="mt-1 flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400" key={task.taskId}>
                          <span>{task.asin} · {task.status}</span>
                          {task.status !== "cancelling" ? (
                            <button
                              className="rounded border border-rose-200 dark:border-rose-800 px-2 py-0.5 text-rose-700 dark:text-rose-300 disabled:opacity-50"
                              type="button"
                              disabled={isJobSnapshotStale || controlledTaskId !== null || controlledJobId !== null || job.status === "cancelling"}
                              onClick={() => void handleCancelTask(job.jobId, task.taskId, task.asin)}
                            >
                              {controlledTaskId === task.taskId ? "Đang hủy..." : "Hủy task"}
                            </button>
                          ) : null}
                        </div>
                      ))}
                      {job.cancellation.pendingAgents.length > 0 ? (
                        <div className="text-xs text-slate-600 dark:text-slate-400">
                          {job.cancellation.pendingAgents.map((agent) => (
                            <p key={agent.clientId}>
                              Agent {agent.displayName}: {agent.hasReceived ? "đã nhận lệnh, đang nhả" : "chưa nhận lệnh"} {agent.taskCount} task
                            </p>
                          ))}
                        </div>
                      ) : null}
                      {job.cancellation.pendingPipeline.length > 0 ? (
                        <div className="text-xs text-slate-600 dark:text-slate-400">
                          {job.cancellation.pendingPipeline.map((pendingItem) => (
                            <p key={pendingItem.itemId}>
                              Pipeline {pendingItem.sourceKey}: {pendingItem.receivedAt ? "đã nhận lệnh, đang kết thúc" : "chưa nhận lệnh tại"} bước {formatCancellationPhase(pendingItem.phase)}
                            </p>
                          ))}
                        </div>
                      ) : null}
                        </div>
                      </details> : null}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {presentation.canPause || presentation.canCancel ? (
                        <>
                          {presentation.canPause ? <button
                            className="rounded border border-amber-300 dark:border-amber-800 px-3 py-1 text-xs font-semibold text-amber-700 dark:text-amber-300 disabled:opacity-50"
                            disabled={isJobSnapshotStale || controlledJobId !== null}
                            type="button"
                            onClick={() => void handlePauseResumeJob(job)}
                          >
                            {controlledJobId === job.jobId
                              ? "Đang cập nhật..."
                              : job.executionState === "pausing" ? "Tiếp tục ngay"
                                : job.executionState === "paused" ? "Tiếp tục" : "Tạm dừng"}
                          </button> : null}
                          {presentation.canCancel ? <button className="rounded border border-rose-200 dark:border-rose-800 px-3 py-1 text-xs text-rose-700 dark:text-rose-300 disabled:opacity-50" disabled={isJobSnapshotStale || controlledJobId !== null} type="button" onClick={() => handleRequestCancelJob(job)}>{job.status === "cancelling" ? "Buộc dừng ngay" : "Hủy phiên"}</button> : null}
                        </>
                      ) : null}
                      {presentation.hasReachedSeoQueue ? (
                        <button
                          className="rounded border border-emerald-300 dark:border-emerald-800 px-3 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-300"
                          type="button"
                          onClick={() => {
                            const targetStore = (job.settings?.storeId as string | undefined) || activeStoreId;
                            try {
                              window.localStorage.setItem("ffp_seo_review_selected_store", targetStore);
                            } catch {
                              // ignore
                            }
                            navigate(`/gpt-seo?storeId=${encodeURIComponent(targetStore)}`);
                          }}
                        >
                          Mở SEO Queue
                        </button>
                      ) : null}
                      {["completed", "partial", "cancelled", "review_pending"].includes(job.status) ? (
                        <>
                          <button className="rounded border border-slate-300 dark:border-slate-700 px-3 py-1 text-xs text-slate-700 dark:text-slate-300 disabled:opacity-50" disabled={isJobSnapshotStale || controlledJobId !== null || coordinatorActiveJob !== undefined || isCheckingAsins} type="button" onClick={() => void handleRunAgain(job)}>Cào lại</button>
                          <button className="rounded border border-slate-300 dark:border-slate-700 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-50" disabled={isJobSnapshotStale || controlledJobId !== null} type="button" onClick={() => void handleDeleteJob(job.jobId)}>Ẩn khỏi Crawler</button>
                        </>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {isHistoryExpanded && historyTotal > JOBS_PER_PAGE ? <div className="flex items-center justify-end gap-3 text-xs text-slate-600 dark:text-slate-400">
            <button type="button" disabled={visibleJobPage === 0} onClick={() => setJobPage(visibleJobPage - 1)} className="rounded border border-slate-300 dark:border-slate-700 px-2 py-1 disabled:opacity-40">Job trước</button>
            <span>{visibleJobPage * JOBS_PER_PAGE + 1}–{Math.min((visibleJobPage + 1) * JOBS_PER_PAGE, historyTotal)} / {historyTotal}</span>
            <button type="button" disabled={visibleJobPage + 1 >= jobPageCount} onClick={() => setJobPage(visibleJobPage + 1)} className="rounded border border-slate-300 dark:border-slate-700 px-2 py-1 disabled:opacity-40">Job tiếp</button>
          </div> : null}
          {shouldShowStandaloneJobControlMessage(jobControlTone, jobControlMessage) ? (
            <p className={`text-sm ${jobControlTone === "success" ? "text-emerald-700 dark:text-emerald-300" : "text-rose-700 dark:text-rose-300"}`}>
              {jobControlMessage}
            </p>
          ) : null}
        </section>
      ) : null}
<div className="flex flex-wrap items-center justify-end">        {!amazonCrawlerJobs && recentJobs.length > 0 && (
          <div className="flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-1.5 ml-auto">
            <span className="text-xs text-slate-600 dark:text-slate-400 font-medium whitespace-nowrap"><AppIcon name="queue" /> Phiên cào gần đây:</span>
            <select
              value={lastJobId ?? ""}
              onChange={(event) => void handleSelectRecentJob(event.target.value)}
              className="rounded bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 px-2 py-1 text-xs text-blue-700 dark:text-blue-300 font-mono focus:border-blue-300 dark:focus:border-blue-800 focus-visible:ring-2 focus-visible:ring-blue-600/30"
              disabled={isRunning || isHydratingJob}
            >
              <option value="" disabled>-- Chọn phiên cào để xem lại --</option>
              {recentJobs.map((job) => {
                const timeLabel = job.createdAt ? new Date(job.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
                const productCount = job.productCounts
                  ? Object.values(job.productCounts).reduce((total, count) => total + count, 0)
                  : job.acceptedInputs;
                return (
                  <option key={job.id} value={job.id}>
                    {timeLabel ? `[${timeLabel}] ` : ""}{job.id.slice(0, 8)}... ({productCount} SP · {resolveCrawlerJobPresentation(job).label})
                  </option>
                );
              })}
            </select>
          </div>
        )}</div>
    </>
  );

  const resultsPanel = (
    <>
      {output === null && resultProducts.length === 0 ? null : (
        <section className="space-y-4">
          {output ? (
            <div className="space-y-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-4">
              <div className="grid gap-3 sm:grid-cols-4">
                <p><span className="block text-xs text-slate-600 dark:text-slate-400">Sản phẩm</span>{Math.max(output.statistics.products, seoHandoffSummary.totalProducts)}</p>
                <p><span className="block text-xs text-slate-600 dark:text-slate-400">Biến thể nguồn</span>{resultProducts.length > 0 ? output.statistics.sourceVariants : "—"}</p>
                <p><span className="block text-xs text-slate-600 dark:text-slate-400">Biến thể cuối</span>{resultProducts.length > 0 ? output.statistics.finalVariants : "—"}</p>
                <p><span className="block text-xs text-slate-600 dark:text-slate-400">Lỗi</span>{output.errors.filter(crawlError => !(["PRODUCT_UNAVAILABLE", "NOT_FOUND", "CAPTCHA_SKIPPED"].includes(crawlError.code))).length}</p>
                {output.errors.some(crawlError => crawlError.code === "PRODUCT_UNAVAILABLE") && <p><span className="block text-xs text-slate-600 dark:text-slate-400">Link có ASIN không khả dụng</span>{output.errors.filter(crawlError => crawlError.code === "PRODUCT_UNAVAILABLE").length}</p>}
                {output.errors.some(crawlError => crawlError.code === "NOT_FOUND") && <p><span className="block text-xs text-slate-600 dark:text-slate-400">Link có ASIN không tồn tại</span>{output.errors.filter(crawlError => crawlError.code === "NOT_FOUND").length}</p>}
                {output.errors.some(crawlError => crawlError.code === "CAPTCHA_SKIPPED") && <p><span className="block text-xs text-slate-600 dark:text-slate-400">Chưa xác minh do CAPTCHA</span>{output.errors.filter(crawlError => crawlError.code === "CAPTCHA_SKIPPED").length}</p>}
              </div>
              {(seoHandoffSummary.skippedExistingShopify ?? 0) > 0 || (seoHandoffSummary.skippedExistingPipeline ?? 0) > 0 ? (
                <p className="text-sm text-amber-700 dark:text-amber-300">
                  {seoHandoffSummary.totalDetected} sản phẩm phát hiện · {seoHandoffSummary.skippedExistingShopify ?? 0} đã có trên Shopify · {seoHandoffSummary.skippedExistingPipeline ?? 0} có dữ liệu pipeline cũ, không bàn giao trùng (sản phẩm đã dọn queue cần phục hồi) · {seoHandoffSummary.totalProducts} sản phẩm mới được server nhận.
                </p>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 dark:border-slate-700 pt-3 text-sm text-slate-700 dark:text-slate-300">
                <p>
                  SEO Queue: <strong className="text-emerald-700 dark:text-emerald-300">{seoHandoffSummary.handedOver}/{seoHandoffSummary.totalProducts} đã bàn giao</strong>
                  {seoHandoffSummary.pending > 0 ? <> · <strong className="text-blue-700 dark:text-blue-300">{seoHandoffSummary.pending} đang chờ Pipeline</strong></> : null}
                  {seoHandoffSummary.notHandedOver > 0 ? <> · <strong className="text-rose-700 dark:text-rose-300">{seoHandoffSummary.notHandedOver} chưa bàn giao</strong></> : null}
                </p>
              </div>
            </div>
          ) : (
            <p className="rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/60 p-3 text-sm text-blue-700 dark:text-blue-300">
              Sản phẩm sẽ xuất hiện khi server nhận từng nhóm. Xử lý SEO và ảnh tiếp tục ở SEO Queue / Review.
            </p>
          )}
          {resultProducts.length === 0 ? (
            <p className="rounded-lg border border-slate-300 dark:border-slate-700 p-6 text-slate-600 dark:text-slate-400">Không có sản phẩm hợp lệ trong kết quả crawl.</p>
          ) : (
            <div>
              <div className="max-h-[28rem] space-y-2 overflow-auto rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-3">
                <div className="flex items-center justify-between px-2 pb-2">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Tất cả sản phẩm</h2>
                  {onHandoverToSeo ? (
                    <button
                      className="rounded bg-emerald-700 hover:bg-emerald-700 px-2 py-1 text-xs font-semibold text-white disabled:opacity-50 transition-colors"
                      disabled={isRunning || isHandingOver}
                      type="button"
                      onClick={() => void handleHandover()}
                      title="Bàn giao toàn bộ sản phẩm sang SEO Review"
                    >
                      {isHandingOver ? "Đang xử lý..." : "Bàn giao SEO ➔"}
                    </button>
                  ) : null}
                </div>
                {resultProducts.map((product) => {
                  const isSelected = product.id === selectedProduct?.id;
                  const mediaUrl = firstProductMediaUrl(product);
                  const handoffState = crawlerSeoHandoffState(product.pipeline);
                  return (
                    <button
                      key={product.id}
                      className={`grid w-full grid-cols-[3.5rem_minmax(0,1fr)] gap-3 rounded-lg border p-2 text-left ${isSelected ? "border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/60" : "border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:border-slate-300 dark:hover:border-slate-700"}`}
                      type="button"
                      onClick={() => handleSelectProduct(product.id)}
                    >
                      {mediaUrl ? <img alt="" className="h-14 w-14 rounded-md bg-white object-contain" src={mediaUrl} /> : <span className="flex h-14 w-14 items-center justify-center rounded-md bg-slate-50 dark:bg-slate-800 text-xs text-slate-500 dark:text-slate-400">No image</span>}
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-semibold text-slate-900 dark:text-slate-100">{product.title}</span>
                        <span className="mt-1 block text-xs text-slate-600 dark:text-slate-400">{product.splitContext.attribute && product.splitContext.value ? `${product.splitContext.attribute}: ${product.splitContext.value}` : product.parentAsin}</span>
                        <span className="mt-1 block text-xs text-slate-600 dark:text-slate-400">{product.sourceVariants.length} biến thể nguồn · {product.variants.length} biến thể cuối · Nhấn để xem ảnh và chi tiết</span>
                        <span className="mt-1 flex flex-wrap gap-1 text-xs">
                          {product.customization ? <span className="rounded bg-blue-50 dark:bg-blue-950/60 px-1.5 py-0.5 text-blue-700 dark:text-blue-300">Customize</span> : null}
                          {product.preset ? <span className="rounded bg-blue-50 dark:bg-blue-950/60 px-1.5 py-0.5 text-blue-700 dark:text-blue-300">{product.preset}</span> : null}
                          <span className={`rounded px-1.5 py-0.5 ${handoffState === "handed_over" ? "bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300" : handoffState === "not_handed_over" ? "bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300" : "bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300"}`}>{crawlerSeoHandoffLabel(product.pipeline)}</span>
                          {product.warnings.length ? <span className="rounded bg-amber-50 dark:bg-amber-950/60 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">{product.warnings.length} warning</span> : null}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>

              {selectedProduct === null ? (
                <div className="rounded-lg border border-slate-300 dark:border-slate-700 p-8 text-center text-slate-600 dark:text-slate-400">Chọn một sản phẩm để xem chi tiết.</div>
              ) : (
                <CrawlerDialog title="Chi tiết sản phẩm đã cào" isOpen={isProductDetailsOpen} onClose={() => setIsProductDetailsOpen(false)}>
                <article className="min-w-0 space-y-5">
                  <div className="grid gap-5 xl:grid-cols-[minmax(16rem,22rem)_minmax(0,1fr)]">
                    <div>
                      {activeMediaUrl ? (
                        <img alt={selectedProduct.title} className="aspect-square w-full rounded-lg bg-white object-contain" src={activeMediaUrl} />
                      ) : (
                        <div className="flex aspect-square items-center justify-center rounded-lg bg-white text-sm text-slate-500">Không có ảnh</div>
                      )}
                      {firstMediaUrl && selectedProduct.media.length > 1 ? (
                        <div className="mt-3 flex gap-2 overflow-x-auto pb-1">
                          {selectedProduct.media.map((media) => (
                            <button key={media.url} className={`shrink-0 rounded-md border p-1 ${activeMediaUrl === media.url ? "border-blue-300 dark:border-blue-800" : "border-slate-300 dark:border-slate-700"}`} type="button" onClick={() => setCrawlerSelectedMediaUrl(media.url)}>
                              {media.kind === "image" ? <img alt="" className="h-14 w-14 bg-white object-contain" src={media.url} /> : <span className="flex h-14 w-14 items-center justify-center text-xs">Video</span>}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>

                    <div className="min-w-0">
                      <h3 className="text-xl font-bold text-slate-900 dark:text-slate-100">{selectedProduct.title}</h3>
                      <p className="mt-2 font-mono text-xs text-blue-700 dark:text-blue-300">ASIN gốc: {selectedProduct.parentAsin}</p>
                      <dl className="mt-4 grid gap-x-5 gap-y-2 text-sm sm:grid-cols-2">
                        <div><dt className="text-slate-500 dark:text-slate-400">Matrix</dt><dd>{selectedProduct.variantMatrix.discoveredCount}/{selectedProduct.variantMatrix.expectedCount} · {selectedProduct.variantMatrix.complete ? "Complete" : "Incomplete"}</dd></div>
                        <div><dt className="text-slate-500 dark:text-slate-400">Preset</dt><dd>{selectedProduct.preset ?? "—"}</dd></div>
                        <div><dt className="text-slate-500 dark:text-slate-400">SEO Queue</dt><dd className={crawlerSeoHandoffState(selectedProduct.pipeline) === "handed_over" ? "text-emerald-700 dark:text-emerald-300" : undefined}>{crawlerSeoHandoffLabel(selectedProduct.pipeline)}</dd></div>
                        <div><dt className="text-slate-500 dark:text-slate-400">Xử lý ảnh</dt><dd>Tiếp tục tự động sau SEO theo profile đã chọn</dd></div>
                      </dl>
                      <a className="mt-4 inline-block text-sm font-semibold text-blue-700 dark:text-blue-300 hover:text-blue-700 dark:hover:text-blue-300" href={selectedProduct.canonicalUrl} rel="noreferrer" target="_blank">Mở trên Amazon ↗</a>
                      {selectedProduct.sourceVariants.some((variant) => variant.diagnostics?.fetchMode === "failed") ? (
                        <p className="mt-3 rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 p-3 text-sm text-rose-700 dark:text-rose-300">
                          Amazon: Không tải được trang ASIN con {selectedProduct.sourceVariants.filter((variant) => variant.diagnostics?.fetchMode === "failed").map((variant) => variant.asin).join(", ")}. Kiểm tra CAPTCHA hoặc kết nối proxy rồi cào lại.
                        </p>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-2 border-b border-slate-300 dark:border-slate-700 pb-3">
                    {(["overview", "source", "final", "customize", "json"] as const).map((tab) => (
                      <button key={tab} className={`rounded-lg px-3 py-2 text-sm ${activeTab === tab ? "bg-blue-600 text-white" : "bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300"}`} type="button" onClick={() => setCrawlerActiveTab(tab)}>
                        {{ overview: "Thông tin", source: "Source variants", final: "Final variants", customize: "Customize", json: "Product JSON" }[tab]}
                      </button>
                    ))}
                  </div>

                  {activeTab === "overview" ? (
                    <div className="space-y-4 text-sm">
                      {selectedProduct.description ? <p className="whitespace-pre-wrap text-slate-700 dark:text-slate-300">{selectedProduct.description}</p> : null}
                      {selectedProduct.bulletPoints.length ? <ul className="list-disc space-y-1 pl-5 text-slate-700 dark:text-slate-300">{selectedProduct.bulletPoints.map((point) => <li key={point}>{point}</li>)}</ul> : null}
                      <p className="text-slate-600 dark:text-slate-400">Categories: {selectedProduct.categories.join(" / ") || "—"}</p>
                      {Object.keys(selectedProduct.productDetails).length ? <dl className="grid gap-2 rounded-lg border border-slate-200 dark:border-slate-700 p-3 sm:grid-cols-2">{Object.entries(selectedProduct.productDetails).map(([name, value]) => <div key={name}><dt className="text-slate-500 dark:text-slate-400">{name}</dt><dd>{value}</dd></div>)}</dl> : null}
                      {selectedProduct.warnings.map((warning) => <p key={warning} className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 p-3 text-amber-700 dark:text-amber-300"><AppIcon name="warning" /> {warning}</p>)}
                    </div>
                  ) : null}
                  {activeTab === "source" ? (
                    <div className="space-y-2">{selectedProduct.sourceVariants.map((variant) => <div key={variant.asin} className="rounded-lg border border-slate-200 dark:border-slate-700 p-3 text-sm"><div className="flex flex-wrap justify-between gap-2"><strong>{variant.asin}</strong><span>{moneyLabel(variant.price?.raw, variant.price?.amount)}{variant.priceInference.isInferred ? " · inferred" : ""}</span></div><p className="mt-1 text-slate-700 dark:text-slate-300">{optionLabel(variant.options)}</p>{variant.diagnostics ? <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Fetch: {variant.diagnostics.fetchMode} · {variant.diagnostics.attempts} attempts{variant.diagnostics.captchaEncountered ? " · CAPTCHA" : ""}</p> : null}{variant.warnings.map((warning) => <p key={warning} className="mt-1 text-xs text-amber-700 dark:text-amber-300"><AppIcon name="warning" /> {warning}</p>)}{variant.diagnostics?.fetchTrace ? <details className="mt-2"><summary className="cursor-pointer text-xs font-semibold text-blue-700 dark:text-blue-300">Fetch debug</summary><pre className="mt-2 max-h-72 overflow-auto rounded bg-white dark:bg-slate-900 p-3 text-xs text-slate-700 dark:text-slate-300">{JSON.stringify(variant.diagnostics.fetchTrace, null, 2)}</pre></details> : null}</div>)}</div>
                  ) : null}
                  {activeTab === "final" ? (
                    <div className="max-h-[42rem] space-y-2 overflow-auto pr-1">{selectedProduct.variants.map((variant) => <div key={variant.id} className="rounded-lg border border-slate-200 dark:border-slate-700 p-3 text-sm"><div className="flex flex-wrap justify-between gap-2"><strong className="break-all">{variant.sku}</strong><span>{moneyLabel(variant.price?.raw, variant.price?.amount)}</span></div><p className="mt-1 text-slate-700 dark:text-slate-300">{optionLabel(variant.options)}</p><p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Source: {variant.sourceAsin ?? "preset"} · Base: {variant.price && variant.surcharge ? `$${(variant.price.amount - variant.surcharge.amount).toFixed(2)}` : moneyLabel(variant.price?.raw, variant.price?.amount)} · Surcharge: {moneyLabel(variant.surcharge?.raw, variant.surcharge?.amount)}</p></div>)}</div>
                  ) : null}
                  {activeTab === "customize" ? (
                    selectedProduct.customization ? <div className="space-y-4"><div className="rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/60 p-3 text-sm"><p className="font-semibold text-blue-700 dark:text-blue-300">Paid groups đã chuyển thành variants: {selectedProduct.customization.pricing.paidOptionGroups.length}</p>{selectedProduct.customization.pricing.paidOptionGroups.map((group) => <p key={group.id} className="mt-1 text-slate-700 dark:text-slate-300">{group.label}: {group.options.map((option) => `${option.label} (${moneyLabel(option.price.raw, option.price.amount)})`).join(" · ")}</p>)}</div><p className="text-sm text-slate-600 dark:text-slate-400">Controls còn lại: {selectedProduct.customization.optionGroups.length + selectedProduct.customization.textInputs.length + selectedProduct.customization.imageInputs.length + selectedProduct.customization.fontGroups.length + selectedProduct.customization.colorGroups.length}</p><pre className="max-h-[36rem] overflow-auto rounded-lg bg-white dark:bg-slate-900 p-4 text-xs text-slate-700 dark:text-slate-300">{JSON.stringify(selectedProduct.customization, null, 2)}</pre></div> : <p className="text-sm text-slate-600 dark:text-slate-400">Sản phẩm này không có Amazon Customize.</p>
                  ) : null}
                  {activeTab === "json" ? <pre className="max-h-[42rem] overflow-auto rounded-lg bg-white dark:bg-slate-900 p-4 text-xs text-blue-700 dark:text-blue-300">{JSON.stringify(selectedProduct, null, 2)}</pre> : null}
                </article>
                </CrawlerDialog>
              )}
            </div>
          )}
          {output?.errors.map((crawlError) => <div key={`${crawlError.source}-${crawlError.code}`} className={["PRODUCT_UNAVAILABLE", "NOT_FOUND", "CAPTCHA_SKIPPED"].includes(crawlError.code) ? "rounded-lg border border-amber-200 p-3 text-amber-700 dark:border-amber-800 dark:text-amber-300" : "rounded-lg border border-rose-200 dark:border-rose-800 p-3 text-rose-700 dark:text-rose-300"}>
            <p>{crawlError.source}: {crawlError.code === "WORKER_INTERRUPTED" ? "Family bị gián đoạn khi worker khởi động lại; dữ liệu đã lấy vẫn được giữ." : crawlError.stage ? `Quá thời gian xử lý ở bước ${crawlError.stage}.` : crawlError.message}</p>
            {crawlError.stage ? <details className="mt-2"><summary className="cursor-pointer text-xs">Chi tiết timeout</summary><pre className="mt-2 overflow-auto text-xs">{JSON.stringify({ stage: crawlError.stage, attempt: crawlError.attempt, route: crawlError.route, profile: crawlError.profile, elapsedMs: crawlError.elapsedMs, isRetryable: crawlError.isRetryable, retryAfter: crawlError.retryAfter }, null, 2)}</pre></details> : null}
          </div>)}
          {output?.status === "partial" ? <button className="rounded-lg border border-amber-300 dark:border-amber-800 px-3 py-2 text-sm font-semibold text-amber-700 dark:text-amber-300 disabled:opacity-50" disabled={isRetryingSync} type="button" onClick={() => void handleRetrySyncs()}>{isRetryingSync ? "Đang retry..." : "Retry Shopify lỗi"}</button> : null}
          {syncMessage ? <p className="text-sm text-amber-700 dark:text-amber-300">{syncMessage}</p> : null}
        </section>
      )}
    </>
  );

  const selectedTargetClientId = (settings.targetClientId ?? "").trim();
  const eligibleCrawlClients = connectedClients.filter(client => isEtsy ? Boolean(client.capabilities?.etsy) : client.capabilities?.amazon !== false);
  const selectedTargetClient = selectedTargetClientId
    ? eligibleCrawlClients.find(client => client.id === selectedTargetClientId)
    : undefined;
  const targetClientBlocker = selectedTargetClientId && amazonCrawlerJobs !== undefined && !isLoadingClients && !isClientSnapshotStale && !selectedTargetClient
    ? connectedClients.some(client => client.id === selectedTargetClientId)
      ? "Máy Windows Agent đã chọn chưa hỗ trợ cào Etsy. Chọn máy khác hoặc chuyển sang Tự động."
      : "Máy Windows Agent đã chọn hiện không trực tuyến. Chọn máy khác hoặc chuyển sang Tự động."
    : null;
  const isStartDisabled = !hasSavedStoreConfig || urls.length === 0 || inputAnalysis.invalidEntries.length > 0 || isRunning || isCheckingAsins || isJobSnapshotStale
    || inputAnalysis.validCount > 200 || (isEtsy && !connectedClients.some(client => client.capabilities?.etsy))
    || Boolean(targetClientBlocker)
    || coordinatorActiveJob !== undefined || (amazonCrawlerJobs !== undefined && lastMonitorAt === null) || admissionGate?.state === "STOPPED"
    || (amazonCrawlerJobs !== undefined && (isClientSnapshotStale || isLoadingClients || connectedClients.length === 0));
  const finishedTrackedJob = trackedJob && !isActiveCrawlJob(trackedJob)
    && trackedJob.jobId !== dismissedHandoffJobId && (trackedJob.settings.storeId || "capozen").toLowerCase() === activeStoreId.toLowerCase()
    && (trackedJob.settings.sourcePlatform ?? "amazon") === sourcePlatform ? trackedJob : undefined;
  const inlineHandoff = resolveInlineCrawlerHandoff({
    completedJobId: finishedTrackedJob ? (finishedTrackedJob.status === "cancelled" ? null : finishedTrackedJob.jobId)
      : output && output.status !== "cancelled" ? output.jobId : null,
    dismissedJobId: dismissedHandoffJobId,
    isBusy: isRunning || isCheckingAsins || activeJobId !== null,
    storeId: activeStoreId,
    resultStoreId: finishedTrackedJob?.settings.storeId || output?.settings.storeId || "capozen",
    summary: seoHandoffSummary,
  });
  const startBlockers = [
    inputAnalysis.validCount > 200 ? "Mỗi phiên tối đa 200 link." : null,
    isEtsy && !connectedClients.some(client => client.capabilities?.etsy) ? "Cần Agent đã cập nhật hỗ trợ Etsy và đang kết nối." : null,
    targetClientBlocker,
    !hasSavedStoreConfig ? "Tải và lưu cấu hình cào cho store này." : null,
    urls.length === 0 ? `Nhập ít nhất một URL ${isEtsy ? "Etsy hoặc listing ID" : "Amazon hoặc ASIN"}.` : null,
    inputAnalysis.invalidEntries.length > 0 ? `Sửa ${inputAnalysis.invalidEntries.length} dòng chưa hợp lệ.` : null,
    isCheckingAsins ? `Đang kiểm tra ${sourceIdLabel} trước khi tạo phiên.` : null,
    isRunning || coordinatorActiveJob !== undefined ? "Đang có phiên cào. Xem tiến độ tại Phiên & kết quả." : null,
    isJobSnapshotStale ? "Chưa xác minh được trạng thái phiên; đang kết nối lại." : null,
    admissionGate?.state === "STOPPED" ? "Hệ thống đã ngừng nhận task mới. Mở Agent để kiểm tra." : null,
    amazonCrawlerJobs !== undefined && (isClientSnapshotStale || isLoadingClients || connectedClients.length === 0)
      ? isLoadingClients ? "Đang kiểm tra kết nối Agent." : isClientSnapshotStale ? "Kết nối Agent chưa được xác minh." : "Chưa có Agent kết nối."
      : null,
  ].filter((reason): reason is string => reason !== null);
  const recentStoreJob = storeJobs[0];
  const stoppedJob = !isCheckingAsins && !isRunning && recentStoreJob?.jobId !== dismissedHandoffJobId
    && recentStoreJob?.progress.taskControls?.some(task => task.state !== "running") ? recentStoreJob : undefined;
  const statusJob = storeActiveJob ?? stoppedJob ?? finishedTrackedJob;
  const taskControls = statusJob && statusJob.status !== "cancelling" && statusJob.status !== "cancelled" ? statusJob.progress.taskControls ?? [] : [];
  const stoppedControls = taskControls.filter(task => task.state === "stopped");
  const stickyTaskControls = [...taskControls.filter(task => task.state !== "stopped"), ...stoppedControls.slice(-1)];
  const isCurrentResult = output !== null && (!trackedJob || output.jobId === trackedJob.jobId) && (output.settings.storeId || "capozen").toLowerCase() === activeStoreId.toLowerCase() && lastJobId !== dismissedHandoffJobId;
  const statusErrors = [...new Set([
    statusJob?.error, error, asinPreflightError, handoverError, jobControlTone === "error" && !isJobSnapshotStale ? jobControlMessage : null,
    ...(isCurrentResult ? (output?.errors ?? []).filter(crawlError => !(["PRODUCT_UNAVAILABLE", "NOT_FOUND", "CAPTCHA_SKIPPED"].includes(crawlError.code))).map(crawlError => `${crawlError.source}: ${crawlError.message}`) : []),
    ...(isCurrentResult || isRunning ? resultProducts : []).filter(product => crawlerSeoHandoffState(product.pipeline) === "not_handed_over")
      .map(product => `${product.asin}: ${product.pipeline?.seo.error || "Chưa bàn giao SEO Queue. Mở Phiên & kết quả để kiểm tra."}`),
    ...(statusJob?.progress.items ?? []).filter(item => item.status === "failed" && item.skipReason !== "product_unavailable" && item.skipReason !== "product_not_found" && item.skipReason !== "captcha_unverified").map(item => `${item.asin}: ${item.message}`),
  ].filter((message): message is string => Boolean(message)))];
  const crawlStatus = resolveCrawlStatus({
    sourcePlatform,
    isChecking: isCheckingAsins, isRunning: isRunning || storeActiveJob !== undefined,
    isStale: isJobSnapshotStale, progress: statusJob?.progress ?? (isRunning || isCurrentResult ? progress : null),
    executionState: statusJob?.executionState,
    cancelled: statusJob ? statusJob.status === "cancelled" : isCurrentResult && output?.status === "cancelled",
    cancelling: statusJob?.status === "cancelling",
    blockers: startBlockers, errors: statusErrors,
    summary: statusJob?.seoQueueHandoff ?? (isCurrentResult || isRunning ? seoHandoffSummary : { totalProducts: 0, handedOver: 0, pending: 0, notHandedOver: 0 }),
    completion: inlineHandoff,
  });
  const startCrawlButton = <button className="inline-flex min-h-10 shrink-0 items-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white shadow-xs transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
    aria-describedby="crawler-start-readiness" disabled={isStartDisabled} type="button" onClick={() => void handleStart()}><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4"><polygon points="6 3 20 12 6 21 6 3" /></svg>{isCheckingAsins ? `Đang kiểm tra ${sourceIdLabel}...` : `Bắt đầu cào (${urls.length} link)`}</button>;

  async function handleImportUrlsFile(file: File | undefined): Promise<void> {
    if (!file || isRunning || isCheckingAsins) return;
    try {
      const content = await file.text();
      setCrawlerUrlText(content);
      setAsinPreflightError(null);
      setAsinPreflightMatches([]);
    } catch {
      // Ignore file read errors
    }
  }

  function applyFilterAsin(asin: string): void {
    setCrawlerUrlText(replaceCrawlerInputWithAsin(urlText, asin));
    setAsinPreflightError(null);
    setAsinPreflightMatches([]);
    setPendingFilterAsin(null);
  }

  async function handleSelectFilterAsin(asin: string): Promise<boolean> {
    if (isRunning || isCheckingAsins) return false;
    if (urls.length > 1) {
      setPendingFilterAsin(asin);
      return new Promise<boolean>(resolve => {
        pendingAsinResolver.current?.(false);
        pendingAsinResolver.current = resolve;
      });
    }
    applyFilterAsin(asin);
    return true;
  }

  function handleResolveFilterAsin(shouldReplace: boolean): void {
    const canReplace = shouldReplace && pendingFilterAsin !== null && !isRunning && !isCheckingAsins;
    if (canReplace) applyFilterAsin(pendingFilterAsin);
    pendingAsinResolver.current?.(canReplace);
    pendingAsinResolver.current = null;
    setPendingFilterAsin(null);
  }

  return (
    <>
      <CrawlerWorkspace
        section={workspaceSection}
        discovery={<div className="space-y-3">
          <label className="inline-flex items-center gap-3 text-sm font-medium">Store tìm ASIN
            <select className="rounded-lg border border-slate-300 bg-white px-3 py-2 dark:bg-slate-900" value={activeStoreId} disabled={isRunning || isCheckingAsins} onChange={e => handleStoreChange(e.target.value)}>
              {availableStores.map(s => <option key={s.storeId}>{s.storeId}</option>)}
            </select>
          </label>
          <DiscoveryPanel key={activeStoreId} store={activeStoreId} client={discoveryClient} />
        </div>}
        onSectionChange={(section) => { setWorkspaceSection(section); setHistoryClientId(null); setIsHydratingJob(false); setIsProductDetailsOpen(false); setIsImageProfileEditorOpen(false); }}
        summary={<>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm shadow-xs">
          <div className="flex flex-wrap items-center gap-3">
            <span aria-hidden="true" className="flex h-9 w-9 shrink-0 flex-col items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 font-serif text-base font-bold leading-none text-slate-900 dark:text-slate-100">
              <span>a</span>
              <span className="mt-0.5 h-1 w-4 rounded-full bg-amber-500" />
            </span>
            <span className="inline-flex items-center gap-4 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/70 px-3 py-1 text-slate-600 dark:text-slate-400">
              <span className="leading-tight">
                <span className="block text-[10px] font-medium text-slate-500 dark:text-slate-400">Store</span>
                <strong className="text-sm font-bold text-slate-900 dark:text-slate-100">{activeStoreId}</strong>
              </span>
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-3.5 w-3.5 text-slate-500"><path d="m6 9 6 6 6-6" /></svg>
            </span>
            <span className={`inline-flex items-center gap-2 text-xs font-semibold ${isClientSnapshotStale ? "text-amber-700 dark:text-amber-300" : "text-slate-900 dark:text-slate-100"}`}>
              <span aria-hidden="true" className={`h-2.5 w-2.5 rounded-full ${isClientSnapshotStale || connectedClients.length === 0 ? "bg-amber-500" : "bg-emerald-500"}`} />
              {isLoadingClients ? "Đang kiểm tra agent…" : isClientSnapshotStale ? "Kết nối agent chưa xác minh" : connectedClients.length + " agent kết nối"}
            </span>
            <span className={`inline-flex items-center gap-2 border-l border-slate-200 dark:border-slate-700 pl-3 text-xs ${admissionGate?.state === "STOPPED" ? "text-amber-700 dark:text-amber-300" : "text-slate-600 dark:text-slate-400"}`}>
              <span aria-hidden="true" className={`h-2.5 w-2.5 rounded-full ${admissionGate?.state === "STOPPED" ? "bg-amber-500 ring-4 ring-amber-500/20" : "bg-emerald-500 ring-4 ring-emerald-500/20"}`} />
              {admissionGate?.state === "STOPPED" ? "Đã ngừng nhận task mới" : admissionGate ? "Đang mở nhận việc" : "Đang mở nhận việc"}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <button type="button" onClick={() => navigate(`/gpt-seo?storeId=${encodeURIComponent(activeStoreId)}`)} className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50/60 dark:bg-blue-950/40 px-3.5 py-1.5 text-xs font-semibold text-blue-700 dark:text-blue-300 transition hover:bg-blue-100/70 dark:hover:bg-blue-900/50">Mở SEO Queue →</button>
            <button type="button" onClick={() => setWorkspaceSection("agents")} className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50/60 dark:bg-blue-950/40 px-3.5 py-1.5 text-xs font-semibold text-blue-700 dark:text-blue-300 transition hover:bg-blue-100/70 dark:hover:bg-blue-900/50">
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-3.5 w-3.5"><rect x="4" y="8" width="16" height="12" rx="2" /><path d="M12 4v4M9 13h.01M15 13h.01" /></svg>
              <span>Quản lý agent →</span>
            </button>
          </div>
        </div>
        {admissionGate?.state === "STOPPED" ? <p role="status" className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300">Hệ thống đang dừng nhận task mới. Task đang chạy có thể hoàn tất; mở lại tại khu vực Agent.</p> : null}
        {clientError || (!isLoadingClients && connectedClients.length === 0) ? <p role="alert" className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300">{clientError ?? "Chưa có agent kết nối. Mở Agent để kiểm tra hoặc tải Agent Windows."}</p> : null}
        {isJobSnapshotStale ? <p role="alert" className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300">Chưa xác minh được trạng thái job. Các thao tác điều khiển tạm khóa; đang kết nối lại.</p> : null}
        {admissionGateError ? <p role="alert" className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300">Chưa xác minh được trạng thái nhận việc toàn hệ thống. Mở Agent để kiểm tra kết nối.</p> : null}

        </>}
        crawl={<>
          <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(22rem,26rem)]">
          <div className="min-w-0 space-y-4">
          <section className="grid min-w-0 items-stretch gap-4 lg:grid-cols-2" aria-label="Tạo phiên cào">
            <div className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 shadow-xs">
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <label className="text-sm font-medium">Nguồn cào <select aria-label="Nguồn cào" className="rounded-lg border border-slate-300 bg-white p-2 dark:border-slate-700 dark:bg-slate-900"
                      value={sourcePlatform} disabled={isRunning || isCheckingAsins || coordinatorActiveJob !== undefined}
                      onChange={event => {
                        const next = event.target.value === "etsy" ? "etsy" : "amazon";
                        inputDrafts.current[sourcePlatform] = urlText;
                        updateCrawlerSession({ urlText: inputDrafts.current[next] ?? "", settings: { ...settings, sourcePlatform: next } });
                        setAsinPreflightError(null); setAsinPreflightMatches([]); setAsinPreflightFamilies([]);
                      }}><option value="amazon">Amazon</option><option value="etsy">Etsy</option></select></label>
                    <span className="text-base font-bold text-slate-900 dark:text-slate-100">{isEtsy ? "URL Etsy hoặc listing ID" : "1. Amazon URLs hoặc ASIN"}</span>
                    <span aria-hidden="true" title="Nhập danh sách ASIN hoặc URL Amazon, mỗi dòng một giá trị" className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-slate-200 dark:bg-slate-700 text-[10px] font-bold text-slate-600 dark:text-slate-300">i</span>
                  </div>
                  <input
                    ref={crawlerFileInputRef}
                    type="file"
                    accept=".txt,.csv"
                    className="hidden"
                    onChange={(event) => {
                      void handleImportUrlsFile(event.target.files?.[0]);
                      event.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    disabled={isRunning || isCheckingAsins}
                    onClick={() => crawlerFileInputRef.current?.click()}
                    className="rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50/60 dark:bg-blue-950/40 px-3 py-1.5 text-xs font-semibold text-blue-700 dark:text-blue-300 transition hover:bg-blue-100/70 disabled:opacity-50"
                  >
                    Nhập từ file
                  </button>
                </div>
                <label className="grid gap-1.5 text-sm font-medium text-slate-900 dark:text-slate-100">
                  <span className="sr-only">{isEtsy ? "URL Etsy hoặc listing ID, mỗi dòng một giá trị" : "Amazon URLs hoặc ASIN, mỗi dòng một giá trị"}</span>
                  <textarea
                    ref={crawlerInputRef}
                    aria-describedby="crawler-input-summary"
                    aria-invalid={inputAnalysis.invalidEntries.length > 0}
                    className="min-h-32 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50/40 dark:bg-slate-900 p-3 font-mono text-sm text-slate-900 dark:text-slate-100 focus-visible:ring-2 focus-visible:ring-blue-600/30 focus:border-blue-300 dark:focus:border-blue-800"
                    placeholder={isEtsy ? "https://www.etsy.com/listing/1876543210\n1876543210" : "https://www.amazon.com/dp/B0...\nB0..."}
                    value={urlText}
                    onChange={(event) => {
                      setCrawlerUrlText(event.target.value);
                      setAsinPreflightError(null);
                      setAsinPreflightMatches([]);
                    }}
                  />
                </label>
              </div>
              <div className="space-y-1.5">
                <p className="text-xs text-slate-500 dark:text-slate-400">{isEtsy ? "Tối đa 200 listing. Tự lọc Shopify và Queue/Review; giữ biến thể gốc Etsy, không áp preset Amazon." : "Dán tối đa 200 ASIN/link rồi bắt đầu một lần. Tự lọc Shopify, cào lần lượt và bỏ qua ASIN đã lấy qua link trước."}</p>
                <div id="crawler-input-summary" className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-slate-600 dark:text-slate-400">
                  <span>{inputAnalysis.lineCount} dòng · <strong className="font-semibold text-slate-900 dark:text-slate-100">{inputAnalysis.validCount} {sourceIdLabel} hợp lệ, không trùng</strong></span>
                  {inputAnalysis.duplicateCount > 0 ? <button type="button" disabled={isRunning || isCheckingAsins} className="min-h-8 text-blue-700 dark:text-blue-300 underline underline-offset-4 disabled:opacity-50" onClick={() => setCrawlerUrlText(inputAnalysis.deduplicatedText)}>Bỏ {inputAnalysis.duplicateCount} dòng trùng</button> : null}
                </div>
                {inputAnalysis.invalidEntries.length > 0 ? <details className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 p-3 text-sm text-amber-800 dark:text-amber-300">
                  <summary className="cursor-pointer font-medium">{inputAnalysis.invalidEntries.length} dòng cần sửa</summary>
                  <ul className="mt-2 max-h-32 space-y-1 overflow-auto break-all">{inputAnalysis.invalidEntries.map((entry) => <li key={entry.line}>Dòng {entry.line}: {entry.value}</li>)}</ul>
                </details> : null}

                {storeActiveJob ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm text-slate-700 dark:text-slate-300">{resolveCrawlerJobPresentation(storeActiveJob).label}</span>
                    {resolveCrawlerJobPresentation(storeActiveJob).canPause ? <button type="button" disabled={isJobSnapshotStale || controlledJobId !== null} onClick={() => void handlePauseResumeJob(storeActiveJob)} className="rounded-lg border border-amber-200 dark:border-amber-800 px-3 py-2 text-sm text-amber-700 dark:text-amber-300 disabled:opacity-50">{controlledJobId === storeActiveJob.jobId ? "Đang cập nhật…" : storeActiveJob.executionState === "paused" || storeActiveJob.executionState === "pausing" ? "Tiếp tục phiên cào" : "Tạm dừng phiên cào"}</button> : null}
                    {resolveCrawlerJobPresentation(storeActiveJob).canCancel ? <button type="button" disabled={isJobSnapshotStale || controlledJobId !== null} onClick={() => handleRequestCancelJob(storeActiveJob)} className="rounded-lg border border-rose-200 dark:border-rose-800 px-3 py-2 text-sm text-rose-700 dark:text-rose-300 disabled:opacity-50">{storeActiveJob.status === "cancelling" ? "Buộc dừng phiên cào" : "Hủy phiên cào"}</button> : null}
                  </div>
                ) : isRunning && !amazonCrawlerJobs ? <button type="button" onClick={() => { if (window.confirm("Dừng phiên cào hiện tại?")) void handleStop(); }} className="rounded-lg border border-rose-200 dark:border-rose-800 px-3 py-2 text-sm text-rose-700 dark:text-rose-300">Dừng phiên cào</button> : null}

                {isRunning || storeActiveJob ? <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">Tạm dừng phiên để hoàn thành link đang cào rồi nghỉ. Dùng nút dừng cạnh từng link để ngắt riêng link đó.</p> : null}
              </div>
            </div>
            <div className="min-w-0 space-y-4">

          <div role="group" aria-label="Store và Vendor" className="flex h-full min-w-0 flex-col justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 shadow-xs md:grid-cols-2">
          <div className="min-w-0 space-y-2.5">
          <label className="grid gap-2 text-base font-bold text-slate-900 dark:text-slate-100">
            <span>2. Store nhận sản phẩm</span>
            <div className="relative">
              <span aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md bg-emerald-100 dark:bg-emerald-950/70 text-xs font-bold text-emerald-700 dark:text-emerald-300">S</span>
              <select aria-label="Store nhận sản phẩm" value={settings.storeId || "capozen"} disabled={isRunning || isCheckingAsins} onChange={(event) => handleStoreChange(event.target.value)} className="min-w-0 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-900 py-2 pl-11 pr-8 text-sm font-medium text-slate-900 dark:text-slate-100 disabled:opacity-50">
                {availableStores.map((store) => <option key={store.storeId} value={store.storeId}>{store.storeId} ({store.shopDomain})</option>)}
              </select>
            </div>
          </label>

          <div className="flex flex-wrap items-center gap-3 text-xs font-medium">
            <button type="button" aria-label="Sửa store" disabled={isRunning} onClick={() => setIsEditStoreOpen(true)} className="border-r border-slate-200 dark:border-slate-700 pr-3 text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-50">Sửa store</button>
            <button type="button" aria-label="Thêm store" disabled={isRunning} onClick={() => setIsAddStoreOpen(true)} className="border-r border-slate-200 dark:border-slate-700 pr-3 text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-50">Thêm store</button>
            <button type="button" aria-label="Xóa store" disabled={isRunning} onClick={() => setIsDeleteStoreOpen(true)} className="text-rose-600 dark:text-rose-400 hover:underline disabled:opacity-50">Xóa store</button>
          </div>
          {amazonCrawlerJobs !== undefined ? (
            <label className="grid gap-1.5 pt-1 text-xs font-medium text-slate-700 dark:text-slate-300">
              <span>Máy nhận việc cào</span>
              <select
                aria-label="Máy nhận việc cào"
                value={selectedTargetClientId}
                disabled={isRunning || isCheckingAsins}
                onChange={(event) => {
                  const nextId = event.target.value;
                  const matched = eligibleCrawlClients.find(client => client.id === nextId);
                  updateCrawlerSession({
                    settings: {
                      ...settings,
                      targetClientId: nextId || undefined,
                      targetClientName: matched?.displayName || undefined,
                    },
                  });
                }}
                className="min-w-0 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-900 px-3 py-2 text-sm font-medium text-slate-900 dark:text-slate-100 disabled:opacity-50"
              >
                <option value="">Tự động phân bổ ({eligibleCrawlClients.length} máy sẵn sàng)</option>
                {selectedTargetClientId && !selectedTargetClient ? (
                  <option value={selectedTargetClientId}>
                    Không khả dụng: {settings.targetClientName || selectedTargetClientId}
                  </option>
                ) : null}
                {eligibleCrawlClients.map((client) => (
                  <option key={client.id} value={client.id}>
                    {client.displayName} · {client.activeTasks}/{client.maxConcurrentInputs} đang chạy
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          </div>

          <CrawlerStoreSettings key={activeStoreId} storeId={activeStoreId} manager={amazonCrawlerJobs?.storeCrawlSettings}
            imageProfiles={imageProfiles} disabled={isRunning || isCheckingAsins} onReady={setStoreConfig}
            onEditImage={(slug) => {
              setEditingImageProfile((current) => current?.slug === slug ? current : imageProfiles.find((profile) => profile.slug === slug) ?? null);
              setIsImageProfileEditorOpen(true);
            }}
            onCreateImage={() => void handleCreateImageProfile()}
            onReloadImages={() => void refreshImageProfiles().catch(() => setImageProfileMessage("Không tải được Profile ảnh. Kiểm tra kết nối rồi thử lại."))}
          />
          </div>
              {imageProfileMessage ? <p role="status" className="text-xs text-amber-700 dark:text-amber-300">{imageProfileMessage}</p> : null}
            </div>
              <section aria-label="Collection, loại sản phẩm & định giá" className="min-w-0 space-y-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 shadow-xs lg:col-span-2">
                <div>
                  <div className="flex items-center gap-1.5">
                    <h2 className="text-base font-bold tracking-tight text-slate-900 dark:text-slate-100">3. Collection, loại sản phẩm & định giá</h2>
                    <span aria-hidden="true" title="Thiết lập phân loại sản phẩm và quy tắc giá khi đồng bộ sang Shopify" className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-slate-200 dark:bg-slate-700 text-[10px] font-bold text-slate-600 dark:text-slate-300">i</span>
                  </div>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{settings.classificationMode !== "manual" ? "Collection tự động khi chạy SEO" : `${activeCollectionIds.length} collection`} · {usesJeminisePreset ? (jeminiseProductType || "Tự nhận diện loại sản phẩm") : usesChillgenPreset ? (chillgenProductType || "Tự nhận diện dòng thảm Chillgen") : (settings.classificationMode === "manual" ? settings.productType || "Chưa chọn loại" : "Loại sản phẩm tự động")} · Giá cộng thêm: {"$"}{settings.priceAddition ?? 0} · Compare-at: {settings.discountPercent ? "Giảm " + settings.discountPercent + "%" : "Không dùng"}</p>
                </div>
                <div className="mt-3">      {/* Cấu hình Đồng bộ Shopify, Phân loại & Định giá */}
      <section className="grid min-w-0 items-start gap-4 2xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] [&_input]:min-w-0 [&_select]:min-w-0 [&_select]:max-w-full">
        <div className="flex flex-wrap items-center justify-between gap-3 2xl:col-span-2">
          <div className="flex items-center gap-2.5">
            <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100 tracking-tight">
              Áp dụng cho store: {activeStoreId}
            </h2>
            <button
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-300 transition-colors hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={isRunning}
              title="Đặt lại cấu hình về mặc định"
              type="button"
              onClick={resetCrawlerSettings}
            >
              <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span>Reset</span>
            </button>
          </div>
          {settings.storeId && (
            <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono">
              <span>{settings.storeId}</span>
              {settings.classificationMode === "manual" && selectedCollections.length > 0 && <span>• {selectedCollections.length} collections</span>}
            </div>
          )}
        </div>


        {/* Row 1: Collection & Product Type */}
        <label className="col-span-full flex flex-wrap items-center gap-3 text-sm font-medium text-slate-800 dark:text-slate-200">
          Collection
          <select aria-label="Chế độ phân loại" value={settings.classificationMode ?? "automatic"}
            onChange={event => updateSetting("classificationMode", event.target.value === "manual" ? "manual" : "automatic")}
            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-900 px-3 py-1.5 text-sm font-medium text-slate-900 dark:text-slate-100">
            <option value="automatic">Tự động khi chạy SEO</option><option value="manual">Chọn thủ công</option>
          </select>
          {settings.classificationMode !== "manual" && <span className="font-normal text-slate-500 dark:text-slate-400">Chọn riêng cho từng sản phẩm khi xử lý SEO.</span>}
        </label>
        {usesJeminisePreset && <label className="col-span-full grid gap-2 text-sm font-medium text-slate-800 dark:text-slate-200 sm:max-w-sm">
          Loại sản phẩm cho lô
          <select aria-label="Loại sản phẩm cho lô" value={jeminiseProductType} disabled={isRunning || isCheckingAsins}
            onChange={(event) => {
              const value = event.target.value;
              updateCrawlerSession({ jeminiseProductType: value === "Bedding" || value === "Blanket" ? value : "" });
            }}
            className="rounded-lg border border-slate-300 bg-slate-50/70 px-3 py-1.5 dark:border-slate-700 dark:bg-slate-900">
            <option value="">Tự nhận diện theo từng sản phẩm</option>
            <option value="Bedding">Bedding · 47 biến thể</option>
            <option value="Blanket">Blanket · 8 biến thể</option>
          </select>
        </label>}
        {usesChillgenPreset && <label className="col-span-full grid gap-2 text-sm font-medium text-slate-800 dark:text-slate-200 sm:max-w-md">
          Loại thảm cho lô (Chillgen)
          <select aria-label="Loại thảm cho lô (Chillgen)" value={chillgenProductType} disabled={isRunning || isCheckingAsins}
            onChange={(event) => {
              const value = event.target.value;
              const allowed = new Set([
                "Rectangular Area Rug",
                "Round Area Rug",
                "Shaped Area Rug",
                "Kitchen Runner",
                "Hallway Runner",
                "Doormat",
              ]);
              updateCrawlerSession({
                chillgenProductType: allowed.has(value)
                  ? (value as typeof chillgenProductType)
                  : "",
              });
            }}
            className="rounded-lg border border-slate-300 bg-slate-50/70 px-3 py-1.5 dark:border-slate-700 dark:bg-slate-900">
            <option value="">Tự nhận diện theo từng sản phẩm</option>
            <option value="Rectangular Area Rug">DES-01 · Thảm chữ nhật (4 size · $31.90–$136.90)</option>
            <option value="Round Area Rug">DES-02 · Thảm tròn (5 size · $30.90–$124.90)</option>
            <option value="Shaped Area Rug">DES-03 · Thảm cắt hình / Die-Cut (6 size · $24.90–$123.90)</option>
            <option value="Kitchen Runner">DES-04A · Thảm bếp / Entryway Runner (6 biến thể · $30.90–$76.90)</option>
            <option value="Hallway Runner">DES-04B · Thảm hành lang dài (3 size · $54.90–$84.90)</option>
            <option value="Doormat">DES-05 · Thảm chùi chân Doormat (3 size · $25.90–$34.90)</option>
          </select>
        </label>}
        <div className={settings.classificationMode === "manual" ? "contents" : "hidden"}>
          <div className="min-w-0 2xl:row-span-2">
          <CrawlerCollectionPicker key={activeStoreId} collections={availableCollections} selectedIds={activeCollectionIds}
            isLoading={isLoadingCollections} onToggle={toggleCollection} onSelectAll={handleSelectAllCollections} onClear={handleClearCollections} />
          </div>

          {/* Product Type selector */}
          {!usesJeminisePreset && !usesChillgenPreset && <div className="min-w-0 space-y-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-4">
            <div className="flex items-center justify-between">
              <label className="text-sm font-medium text-slate-900 dark:text-slate-100">
                Loại sản phẩm
              </label>
              {settings.productType ? (
                <button
                  type="button"
                  onClick={() => updateSetting("productType", "")}
                  className="text-xs text-slate-600 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-300 transition-colors"
                >
                  Theo gốc Amazon
                </button>
              ) : (
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  Mặc định Amazon
                </span>
              )}
            </div>

            {/* Store-Scoped Quick Pills & Inline Add */}
            <div className="flex flex-wrap items-center gap-1.5">
              {currentStoreProductTypes.map((pill) => {
                const isActive = settings.productType?.toLowerCase() === pill.toLowerCase();
                return (
                  <div key={pill} className="group relative inline-flex items-center">
                    <button
                      type="button"
                      className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                        isActive
                          ? "bg-slate-100 dark:bg-slate-700 text-slate-950 dark:text-slate-100 font-semibold shadow-sm"
                          : "bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-slate-100"
                      }`}
                      onClick={() => updateSetting("productType", isActive ? "" : pill)}
                    >
                      {pill}
                    </button>
                    {currentStoreProductTypes.length > 1 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemoveProductType(pill);
                        }}
                        className="hidden group-hover:inline-flex ml-0.5 text-xs text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-300 px-0.5"
                        title={`Bỏ loại '${pill}' khỏi store ${currentStoreId}`}
                      >
                        ×
                      </button>
                    )}
                  </div>
                );
              })}

              {/* Inline Add Button or Input */}
              {isAddingNewType ? (
                <div className="inline-flex items-center gap-1 rounded bg-slate-50 dark:bg-slate-800 px-2 py-0.5 text-xs border border-slate-300 dark:border-slate-700 shadow-sm">
                  <input
                    type="text"
                    autoFocus
                    placeholder="Loại mới..."
                    value={newProductTypeInput}
                    onChange={(e) => setNewProductTypeInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddProductType(newProductTypeInput);
                      } else if (e.key === "Escape") {
                        setIsAddingNewType(false);
                        setNewProductTypeInput("");
                      }
                    }}
                    className="w-20 bg-transparent text-xs text-slate-900 dark:text-slate-100 focus-visible:ring-2 focus-visible:ring-blue-600/30 placeholder:text-slate-500 dark:placeholder:text-slate-400"
                  />
                  <button
                    type="button"
                    onClick={() => handleAddProductType(newProductTypeInput)}
                    className="text-xs text-slate-700 dark:text-slate-300 font-bold hover:text-slate-900 dark:hover:text-slate-100"
                  >
                    ✓
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setIsAddingNewType(false);
                      setNewProductTypeInput("");
                    }}
                    className="text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                  >
                    ✕
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setIsAddingNewType(true)}
                  className="rounded border border-dashed border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2 py-0.5 text-xs text-slate-600 dark:text-slate-400 hover:border-slate-300 dark:hover:border-slate-700 hover:text-slate-900 dark:hover:text-slate-100 transition-colors"
                  title={`Thêm loại sản phẩm mới cho store ${currentStoreId}`}
                >
                  + Thêm
                </button>
              )}
            </div>

            {/* Dropdown & Direct Text Input Combo */}
            <div className="grid min-w-0 gap-1.5 sm:grid-cols-2">
              <input
                type="text"
                aria-label="Loại sản phẩm"
                placeholder="Hoặc nhập loại khác..."
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-slate-900 dark:text-slate-100 focus-visible:ring-2 focus-visible:ring-blue-600/30 focus:border-slate-300 dark:focus:border-slate-700 text-sm placeholder:text-slate-500 dark:placeholder:text-slate-400"
                value={settings.productType || ""}
                onChange={(e) => updateSetting("productType", e.target.value)}
              />
              <select
                aria-label="Chọn loại sản phẩm"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2 py-1.5 text-slate-900 dark:text-slate-100 focus-visible:ring-2 focus-visible:ring-blue-600/30 focus:border-slate-300 dark:focus:border-slate-700 text-xs cursor-pointer"
                value={settings.productType || ""}
                onChange={(e) => {
                  if (e.target.value) {
                    updateSetting("productType", e.target.value);
                  }
                }}
              >
                <option value="">{`-- Chọn loại SP (${currentStoreId.toUpperCase()}) --`}</option>
                {Boolean(settings.productType) &&
                  !storeFilteredProductTypes.some(
                    (t) => t.value.toLowerCase() === (settings.productType || "").toLowerCase(),
                  ) && (
                    <option value={settings.productType}>
                      {settings.productType} (Tùy chỉnh)
                    </option>
                  )}
                {storeFilteredProductTypes.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
          </div>}
        </div>

        {/* Row 2: Price Addition & Compare-At Discount */}
        <div className="grid gap-4 sm:grid-cols-2 2xl:col-span-2">
          {/* Price Addition */}
          <div className="space-y-2.5 rounded-xl border border-slate-200/80 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/70 p-3.5">
            <label className="block text-sm font-bold text-slate-900 dark:text-slate-100">
              Giá cộng thêm ($)
            </label>
            <div className="grid grid-cols-3 gap-1.5">
              {[
                { label: "+$0", value: 0 },
                { label: "+$5.99", value: 5.99 },
                { label: "+$6.95", value: 6.95 },
                { label: "+$9.99", value: 9.99 },
                { label: "+$14.99", value: 14.99 },
              ].map((btn) => (
                <button
                  key={btn.label}
                  type="button"
                  className={`rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                    (settings.priceAddition ?? 0) === btn.value
                      ? "border-blue-400 dark:border-blue-500 bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 shadow-2xs"
                      : "border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
                  }`}
                  onClick={() => updateSetting("priceAddition", btn.value)}
                >
                  {btn.label}
                </button>
              ))}
            </div>
            <div className="relative">
              <span className="absolute left-3 top-2 text-sm text-slate-500 dark:text-slate-400 pointer-events-none font-mono">$</span>
              <input
                type="number"
                step="0.01"
                min="0"
                placeholder="0.00"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 pl-7 pr-3 py-2 text-slate-900 dark:text-slate-100 focus-visible:ring-2 focus-visible:ring-blue-600/30 focus:border-slate-300 dark:focus:border-slate-700 font-mono text-sm"
                value={settings.priceAddition ?? 0}
                aria-label="Giá cộng thêm ($)"
                onChange={(e) => {
                  const val = Math.max(0, Number(e.target.value) || 0);
                  updateSetting("priceAddition", val);
                }}
              />
            </div>
          </div>

          {/* Compare-At Discount % */}
          <div className="space-y-2.5 rounded-xl border border-slate-200/80 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/70 p-3.5">
            <div className="flex items-center justify-between">
              <label className="text-sm font-bold text-slate-900 dark:text-slate-100">
                Giá gạch ngang (Compare-At)
              </label>
              <span className="text-xs font-mono text-slate-800 dark:text-slate-200 font-bold">
                {settings.discountPercent ?? 0}%
              </span>
            </div>
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-2">
              <select
                className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-slate-900 dark:text-slate-100 focus-visible:ring-2 focus-visible:ring-blue-600/30 focus:border-slate-300 dark:focus:border-slate-700 text-sm"
                value={
                  [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95].includes(
                    settings.discountPercent ?? 0
                  )
                    ? settings.discountPercent ?? 0
                    : "custom"
                }
                onChange={(e) => {
                  if (e.target.value !== "custom") {
                    updateSetting("discountPercent", Number(e.target.value));
                  }
                }}
              >
                <option value={0}>0% (Không dùng)</option>
                {Array.from({ length: 19 }, (_, i) => (i + 1) * 5).map((pct) => (
                  <option key={pct} value={pct}>
                    Giảm {pct}%
                  </option>
                ))}
                {![0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95].includes(
                  settings.discountPercent ?? 0
                ) && (
                  <option value="custom">Tự nhập: {settings.discountPercent}%</option>
                )}
              </select>
              <div className="relative">
                <input
                  type="number"
                  step="1"
                  min="0"
                  max="95"
                  placeholder="%"
                  className="w-24 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 pr-7 text-slate-900 dark:text-slate-100 focus-visible:ring-2 focus-visible:ring-blue-600/30 focus:border-slate-300 dark:focus:border-slate-700 font-mono text-sm text-center"
                  value={settings.discountPercent ?? 0}
                  aria-label="Giá gạch ngang (%)"
                  onChange={(e) => {
                    const val = Math.min(95, Math.max(0, Number(e.target.value) || 0));
                    updateSetting("discountPercent", val);
                  }}
                />
                <span className="absolute right-2.5 top-2.5 text-xs text-slate-500 dark:text-slate-400 pointer-events-none">%</span>
              </div>
            </div>
          </div>
        </div>

        {/* Live Calculation Preview Box */}
        {(() => {
          const sampleBase = 20.0;
          const addition = settings.priceAddition ?? 0;
          const discount = settings.discountPercent ?? 0;
          const selling = sampleBase + addition;
          const compareAt = discount > 0 && discount < 100 ? selling / (1 - discount / 100) : undefined;

          return (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200/80 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-800/80 px-3.5 py-2 text-xs text-slate-600 dark:text-slate-400 2xl:col-span-2">
              <div className="flex flex-wrap items-center gap-2">
                <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-4 w-4 text-slate-500">
                  <circle cx="9" cy="21" r="1" />
                  <circle cx="20" cy="21" r="1" />
                  <path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6" />
                </svg>
                <span className="text-slate-600 dark:text-slate-400">
                  Ví dụ giá cuối:
                </span>
                <span className="text-slate-900 dark:text-slate-100">
                  Bán <strong className="font-bold text-slate-900 dark:text-slate-100">${selling.toFixed(2)}</strong>
                </span>
                <span className="text-slate-500 dark:text-slate-400">(Gốc: $20.00)</span>
                <span>·</span>
                {compareAt !== undefined ? (
                  <span className="text-slate-600 dark:text-slate-400">
                    Compare-at: <span className="line-through">${compareAt.toFixed(2)}</span>
                    <span className="ml-1 text-slate-700 dark:text-slate-300 font-semibold">(-{discount}%)</span>
                  </span>
                ) : (
                  <span className="text-slate-600 dark:text-slate-400">Compare-at: Không dùng</span>
                )}
              </div>
              <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <span>{settings.storeId || "capozen"}</span>
                {settings.productType && <span>• {settings.productType}</span>}
              </div>
            </div>
          );
        })()}
      </section></div>
                <label className="flex cursor-pointer items-start gap-3 text-sm text-slate-900 dark:text-slate-100">
                  <input type="checkbox" className="peer sr-only" checked={settings.autoSyncAfterSeo ?? true}
                    onChange={(event) => updateSetting("autoSyncAfterSeo", event.target.checked)} />
                  <span aria-hidden="true" className="relative mt-0.5 h-6 w-11 shrink-0 rounded-full bg-slate-300 dark:bg-slate-700 transition-colors peer-checked:bg-blue-600 peer-focus-visible:ring-2 peer-focus-visible:ring-blue-400 after:content-[''] after:absolute after:left-0.5 after:top-0.5 after:h-5 after:w-5 after:rounded-full after:bg-white after:shadow-xs after:transition-transform peer-checked:after:translate-x-5" />
                  <span><strong className="font-bold">Tự sync sau Codex SEO</strong>
                    <span className="mt-0.5 block max-w-[85ch] text-xs leading-5 text-slate-600 dark:text-slate-400">Chờ SEO và ảnh hoàn tất, tự sync lên Shopify ở trạng thái nháp (Draft). Áp dụng cho job mới của store này; SEO Review vẫn giữ để theo dõi.</span>
                  </span>
                </label>
              </section>
            <div className="min-w-0 space-y-3 lg:col-span-2">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-3 text-xs text-slate-600 dark:text-slate-400 shadow-xs">
        <div className="flex min-w-0 items-center gap-2.5">
          <span aria-hidden="true" className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white ${startBlockers.length === 0 ? "bg-blue-600" : "bg-amber-500"}`}>
            {startBlockers.length === 0 ? "i" : "!"}
          </span>
          <p className="min-w-0">
            <strong className="mr-2 font-bold text-slate-900 dark:text-slate-100">{startBlockers.length === 0 ? "Sẵn sàng chạy crawl" : "Chưa sẵn sàng chạy crawl"}</strong>
            <span>{startBlockers.length === 0 ? `Đã cấu hình nguồn ASIN, store, collection và quy tắc giá. Nhấn "Bắt đầu cào" để tạo phiên crawl và gửi ${urls.length} link vào hàng đợi.` : startBlockers.join(" ")}</span>
          </p>
        </div>
        <button aria-expanded={isAdvancedOpen} className="shrink-0 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100" type="button" onClick={toggleCrawlerAdvancedOpen}>
          {isAdvancedOpen ? "Ẩn" : "Hiện"} cài đặt nâng cao
        </button>
      </div>
      {isAdvancedOpen ? (
        <div className="grid gap-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 p-4 shadow-xs sm:grid-cols-3">
          <NumberSetting label="Product threads" min={1} max={16} value={settings.productThreads} onChange={(value) => updateSetting("productThreads", value)} />
          <NumberSetting label="Variant threads" min={1} max={32} value={settings.variantThreads} onChange={(value) => updateSetting("variantThreads", value)} />
          <NumberSetting label="HTTP threads" min={1} max={64} value={settings.urllibThreads} onChange={(value) => updateSetting("urllibThreads", value)} />
          <NumberSetting label="Direct browser profiles" min={1} max={8} value={settings.browserProfiles} onChange={(value) => updateSetting("browserProfiles", value)} />
          <NumberSetting label="Tabs / profile" min={1} max={12} value={settings.browserTabs} onChange={(value) => updateSetting("browserTabs", value)} />
          <NumberSetting label="CAPTCHA timeout (s)" min={30} max={900} value={settings.captchaTimeoutSeconds} onChange={(value) => updateSetting("captchaTimeoutSeconds", value)} />
          <NumberSetting label="Matrix cap" min={1} max={5000} value={settings.maxMatrixVariants} onChange={(value) => updateSetting("maxMatrixVariants", value)} />
          <label className="grid gap-1 text-sm text-slate-700 dark:text-slate-300">Amazon ZIP<input className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2" value={settings.amazonZip} onChange={(event) => updateSetting("amazonZip", event.target.value)} /></label>
          <label className="grid gap-1 text-sm text-slate-700 dark:text-slate-300">Chỉ định Agent group (không bắt buộc)<input className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2" value={settings.allowedAgentGroup ?? ""} onChange={(event) => updateSetting("allowedAgentGroup", event.target.value.trim() || undefined)} placeholder="Ví dụ: amazon-us" /></label>
          <p className="self-end text-xs text-slate-600 dark:text-slate-400">Chế độ ẩn/hiện Chrome được đặt riêng trên từng Windows Agent.</p>
          <details className="sm:col-span-3">
            <summary className="cursor-pointer text-sm font-semibold text-blue-700 dark:text-blue-300">Giới hạn thời gian xử lý</summary>
            <p className="mt-2 text-xs text-slate-600 dark:text-slate-400">Đơn vị giây. Mỗi bước tuân theo thời gian còn lại của child, family và job. Tăng giới hạn family hoặc job khi crawl nhiều variants.</p>
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <NumberSetting label="DNS" min={1} max={120} value={settings.dnsTimeoutSeconds ?? 10} onChange={(value) => updateSetting("dnsTimeoutSeconds", value)} />
              <NumberSetting label="Kết nối" min={1} max={120} value={settings.connectTimeoutSeconds ?? 15} onChange={(value) => updateSetting("connectTimeoutSeconds", value)} />
              <NumberSetting label="HTTP response" min={1} max={600} value={settings.httpResponseTimeoutSeconds ?? 90} onChange={(value) => updateSetting("httpResponseTimeoutSeconds", value)} />
              <NumberSetting label="Browser navigation" min={1} max={300} value={settings.navigationTimeoutSeconds ?? 60} onChange={(value) => updateSetting("navigationTimeoutSeconds", value)} />
              <NumberSetting label="Selector" min={1} max={120} value={settings.selectorTimeoutSeconds ?? 15} onChange={(value) => updateSetting("selectorTimeoutSeconds", value)} />
              <NumberSetting label="Customization" min={1} max={900} value={settings.customizationTimeoutSeconds ?? 120} onChange={(value) => updateSetting("customizationTimeoutSeconds", value)} />
              <NumberSetting label="Một child ASIN" min={1} max={3600} value={settings.childTimeoutSeconds ?? 300} onChange={(value) => updateSetting("childTimeoutSeconds", value)} />
              <NumberSetting label="Toàn ASIN / family" min={1} max={14400} value={settings.asinTimeoutSeconds ?? 1800} onChange={(value) => updateSetting("asinTimeoutSeconds", value)} />
              <NumberSetting label="Toàn job" min={1} max={86400} value={settings.jobTimeoutSeconds ?? 21600} onChange={(value) => updateSetting("jobTimeoutSeconds", value)} />
            </div>
          </details>
        </div>
      ) : null}
            </div>
          </section>
          <CrawlerDialog title="Thay danh sách cào?" isOpen={pendingFilterAsin !== null} onClose={() => handleResolveFilterAsin(false)}>
            <p className="text-sm leading-6 text-slate-600 dark:text-slate-400">Danh sách hiện tại có {urls.length} dòng. Dùng ASIN {pendingFilterAsin} sẽ thay toàn bộ danh sách này. Collection và giá vẫn giữ nguyên; thao tác này chưa bắt đầu cào.</p>
            <div className="mt-5 flex justify-end gap-3">
              <button type="button" onClick={() => handleResolveFilterAsin(false)} className="min-h-9 rounded-lg border border-slate-300 dark:border-slate-700 px-4 py-2 text-sm">Giữ danh sách hiện tại</button>
              <button type="button" disabled={isRunning || isCheckingAsins} onClick={() => handleResolveFilterAsin(true)} className="min-h-9 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">Thay bằng ASIN này</button>
            </div>
          </CrawlerDialog>
      {asinPreflightError ? <p role="alert" className="rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 p-3 text-sm text-rose-700 dark:text-rose-300">{asinPreflightError}</p> : null}
      {asinPreflightMatches.length > 0 ? (
        <div role="alert" className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 p-3 text-sm text-amber-700 dark:text-amber-300">
          <p className="font-semibold">Shopify đã có {asinPreflightMatches.length} ASIN trong family. Hệ thống vẫn kiểm tra family mới nhất và sẽ bỏ qua các sản phẩm này khi agent gửi kết quả.</p>
          <ul className="mt-2 space-y-1">
            {asinPreflightMatches.map((match) => (
              <li key={`${match.parentAsin}-${match.productId}`}>{match.asin} · family {match.parentAsin} — <a className="underline" href={match.adminUrl} rel="noreferrer" target="_blank">{match.title}</a></li>
            ))}
          </ul>
        </div>
      ) : null}
      {asinPreflightFamilies.some((family) => family.status === "available" &&
        (family.hasExistingFamilyProducts || family.recoveredStaleRegistry)) ? (
        <div role="status" className="rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/60 p-3 text-sm text-blue-700 dark:text-blue-300">
          <p className="font-semibold">Đang cào bổ sung những ASIN chưa có trên Shopify:</p>
          <ul className="mt-2 space-y-1">
            {asinPreflightFamilies.filter((family) => family.status === "available" &&
              (family.hasExistingFamilyProducts || family.recoveredStaleRegistry)).map((family) => (
              <li key={family.parentAsin}>
                {family.inputAsins.join(", ")} · family {family.parentAsin} — {family.recoveredStaleRegistry
                  ? "registry cũ không còn job/dữ liệu pipeline; đã cho phép cào lại an toàn"
                  : "family đã có sản phẩm khác; sản phẩm đã sync sẽ được bỏ qua"}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {asinPreflightFamilies.filter((family) => family.status === "available" && family.hasSyncedFamilyMembers).map((family) => (
        <div key={`reconcile-${family.parentAsin}`} className="rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/60 p-3 text-sm text-blue-700 dark:text-blue-300">
          <p>Family {family.parentAsin} có liên kết Shopify trong DB. Nếu đã xóa sản phẩm trên Shopify, kiểm tra và mở lại riêng ASIN đó trước khi cào lại.</p>
          <button type="button" className="mt-2 rounded border border-blue-300 dark:border-blue-800 px-2 py-1 disabled:opacity-50"
            disabled={recoveringFamilyAsin !== null || !amazonCrawlerJobs?.recoverClearedFamily}
            onClick={() => void handleRecoverClearedFamily(family, "recrawl")}>Kiểm tra Shopify / mở cào lại ASIN</button>
        </div>
      ))}
      {asinPreflightFamilies.some(family => (family.activeSeoAsins?.length ?? 0) > 0) ? (
        <div role="status" className="rounded-lg border border-blue-300 bg-blue-50 p-4 text-sm text-blue-900 dark:border-blue-800 dark:bg-blue-950/30 dark:text-blue-200">
          Đã bỏ qua ASIN đang có trong SEO Queue/Review: {asinPreflightFamilies.flatMap(family => family.activeSeoAsins ?? []).join(", ")}.
          <button type="button" className="ml-2 underline" onClick={() => navigate(`/gpt-seo?storeId=${encodeURIComponent(activeStoreId)}`)}>Mở SEO Queue →</button>
        </div>
      ) : null}
      {asinPreflightFamilies.some((family) => family.status !== "existing" && family.status !== "available" &&
        family.inputAsins.some(asin => !family.activeSeoAsins?.includes(asin))) ? (
        <div role="status" className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 p-3 text-sm text-amber-700 dark:text-amber-300">
          <p className="font-semibold">Một số family chưa thể tạo job mới:</p>
          <ul className="mt-2 space-y-1">
            {asinPreflightFamilies.filter((family) => family.status !== "existing" && family.status !== "available" &&
              family.inputAsins.some(asin => !family.activeSeoAsins?.includes(asin))).map((family) => (
              <li key={family.parentAsin}>
                {family.inputAsins.join(", ")} · family {family.parentAsin} — {family.status === "processing"
                  ? "đang được xử lý"
                  : family.status === "queue_cleared"
                    ? "có sản phẩm đã dọn khỏi SEO Queue; có thể phục hồi riêng phần đủ điều kiện"
                  : family.status === "crawled_pending_sync"
                    ? "đã cào; SEO hoặc đồng bộ Shopify chưa hoàn tất"
                    : "ASIN có liên kết cũ nhưng chưa tìm thấy trên Shopify; cần kiểm tra trước khi mở cào lại"}
                {family.status !== "processing" && amazonCrawlerJobs?.recoverClearedFamily ? (
                  <span className="ml-2 inline-flex gap-2">
                    <button type="button" className="rounded border border-emerald-300 dark:border-emerald-800 px-2 py-1 text-emerald-700 dark:text-emerald-300 disabled:opacity-50"
                      disabled={recoveringFamilyAsin !== null}
                      onClick={() => void handleRecoverClearedFamily(family, "retry")}>Xử lý lại từ dữ liệu đã cào</button>
                    <button type="button" className="rounded border border-amber-300 dark:border-amber-800 px-2 py-1 text-amber-700 dark:text-amber-300 disabled:opacity-50"
                      disabled={recoveringFamilyAsin !== null}
                      onClick={() => void handleRecoverClearedFamily(family, "recrawl")}>Kiểm tra / mở cào lại ASIN</button>
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {hydrateMessage && (
        <div className="flex items-center gap-2 rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/60 px-3 py-2 text-xs text-blue-700 dark:text-blue-300">
          {isHydratingJob && <span className="inline-block h-3 w-3 animate-spin rounded-full border border-blue-300 dark:border-blue-800 border-r-transparent" />}
          <span>{hydrateMessage}</span>
        </div>
      )}
      {handoverError === null ? null : (
        <div className="rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 p-4 text-sm text-rose-700 dark:text-rose-300">
          <p className="font-semibold text-rose-700 dark:text-rose-300">Không thể bàn giao sang SEO Review</p>
          <p className="mt-1">{handoverError}</p>
        </div>
      )}
          <div aria-label="Thao tác phiên cào" className="sticky bottom-0 z-20 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 px-4 py-2.5 shadow-[0_-4px_24px_-12px_#0f172a40] backdrop-blur-sm">
            <div className="w-full min-w-0 text-xs text-slate-600 dark:text-slate-400 2xl:w-auto 2xl:flex-1">
              <p className="sr-only">{statusJob ? `Phiên ${statusJob.jobId.slice(0, 8)} · Store ${statusJob.settings.storeId || "capozen"}` : `${activeStoreId} · ${inputAnalysis.validCount} ASIN`} · {settings.classificationMode !== "manual" ? "Codex tự phân loại" : `${activeCollectionIds.length} collection · ${settings.productType || "Loại gốc Amazon"}`}</p>
              <CrawlStatusNotice id="crawler-start-readiness" status={crawlStatus} errors={isCheckingAsins && !isRunning && !statusJob ? [] : statusErrors} />
              {statusJob && <CrawlTaskControls tasks={stickyTaskControls} isDisabled={isJobSnapshotStale || controlledJobId !== null}
                pendingTaskId={controlledTaskId} sourceLabel={sourceIdLabel} onStop={task => void handleCancelTask(statusJob.jobId, task.taskId, task.asin)} />}
              {finishedBeforeStop && (statusJob?.jobId ?? recentStoreJob?.jobId) === finishedBeforeStop.jobId &&
                <p role="status" className="mt-1">{finishedBeforeStop.asin} đã kết thúc trước khi nhận yêu cầu dừng.</p>}
            </div>
            <div className="flex w-full flex-wrap items-center justify-end gap-4 2xl:w-auto">
              {!hasSavedStoreConfig ? <button type="button" className="min-h-9 text-sm font-medium text-blue-700 dark:text-blue-300" onClick={() => document.getElementById("crawler-store-settings")?.scrollIntoView({ behavior: "smooth", block: "center" })}>Cấu hình store</button> : null}
              <button type="button" className="min-h-9 text-sm font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100" onClick={() => setWorkspaceSection("results")}>{progress ? `${progress.completed}/${progress.total} link · ` : urls.length > 0 ? `${urls.length}/${urls.length} link · ` : ""}Phiên & kết quả →</button>
              {startCrawlButton}
            </div>
          </div>
          </div>
          <aside aria-label={isEtsy ? "Kiểm tra listing Etsy" : "Kiểm tra ASIN trên Shopify"} className="min-w-0 xl:sticky xl:top-20 xl:max-h-[calc(100dvh-6rem)] xl:overflow-y-auto">
            {isEtsy ? <EtsyListingPanel key={`etsy:${activeStoreId}`} storeId={activeStoreId} client={etsyClient} isBusy={isRunning || isCheckingAsins}
              onUseListing={listingId => { setCrawlerUrlText(listingId); setAsinPreflightError(null); crawlerInputRef.current?.focus(); }} />
              : <ShopifyAsinFilterPanel key={activeStoreId} storeId={activeStoreId} filterShopifyAsins={filterShopifyAsins}
                onSelectAsin={handleSelectFilterAsin} isSelectionDisabled={isRunning || isCheckingAsins} />}
          </aside>
          </div>
        </>}
        results={<>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div><h2 className="text-lg font-semibold tracking-tight text-slate-900 dark:text-slate-100">Phiên & kết quả</h2><p className="mt-1 text-sm text-slate-600 dark:text-slate-400">Cào xong, bàn giao SEO Queue và đồng bộ Shopify là các bước riêng biệt.</p></div>
            <button type="button" onClick={() => setWorkspaceSection("crawl")} className="min-h-9 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-sm">← Về cấu hình cào</button>
          </div>
          {!progress && !output && resultProducts.length === 0 ? <p className="rounded-lg bg-slate-50 dark:bg-slate-800 p-5 text-sm text-slate-600 dark:text-slate-400">Chưa có kết quả trong phiên này. Nhập link và chọn collection tại Cào sản phẩm để bắt đầu.</p> : null}
      {progress === null ? null : (
        <div className={`space-y-4 rounded-lg border p-4 ${progress.phase === "captcha" ? "border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60" : "border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"}`}>
          <div>
            <div className="flex flex-wrap justify-between gap-2 text-sm">
              <span>{crawlStatus.title}</span>
              <strong>Tiến độ cào link: {progress.completed}/{progress.total}</strong>
            </div>
            <p className="mt-1 text-sm">{crawlStatus.detail}</p>
            {progress.currentAsin || progress.errors ? (
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                {progress.currentAsin ? `Đang xử lý: ${progress.currentAsin}` : ""}
                {progress.currentAsin && progress.errors ? " · " : ""}
                {progress.errors ? `${progress.errors} lỗi` : ""}
              </p>
            ) : null}
            <div className="mt-2 h-2 overflow-hidden rounded bg-slate-50 dark:bg-slate-800">
              <div className="h-full bg-blue-600 transition-[width]" style={{ width: `${progress.total > 0 ? Math.min(100, (progress.completed / progress.total) * 100) : 0}%` }} />
            </div>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Thanh tiến độ chỉ tính link đã cào; bàn giao SEO Queue được tính riêng theo sản phẩm.</p>
            {progress.browserPool ? (
              <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600 dark:text-slate-400">
                <span>Direct: {progress.browserPool.directActive} active · {progress.browserPool.directQueued} queued / {progress.browserPool.directProfiles * progress.browserPool.tabsPerProfile} slots</span>
                <span>Proxy: {progress.browserPool.proxyActive} active · {progress.browserPool.proxyQueued} queued / {progress.browserPool.proxyProfiles * progress.browserPool.tabsPerProfile} fallback slots</span>
              </div>
            ) : null}
          </div>
          {!isRunning && progress.batch && progress.items?.some(item => item.status === "failed") ? (
            <button type="button" className="rounded-lg border border-amber-300 px-3 py-2 text-sm text-amber-700 dark:text-amber-300"
              onClick={() => { setCrawlerUrlText((progress.items ?? []).filter(item => item.status === "failed").map(item => item.asin).join("\n")); crawlerInputRef.current?.focus(); }}>
              Nạp các link lỗi để thử lại
            </button>
          ) : null}
          {(progress.items ?? []).length === 0 ? null : (
            <details>
              <summary className="cursor-pointer text-sm text-slate-700 dark:text-slate-300">Tiến độ từng ASIN ({progress.items?.length ?? 0}){progress.errors ? ` · ${progress.errors} lỗi cần kiểm tra` : ""}</summary>
            <div className="mt-3 grid gap-3 lg:grid-cols-2">
              {(progress.items ?? []).map((progressItem) => {
                const variantPercent = progressItem.variantTotal > 0
                  ? Math.min(100, (progressItem.variantCompleted / progressItem.variantTotal) * 100)
                  : 0;
                const statusStyle = progressItem.skipReason === "attention"
                  ? "border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60"
                  : progressItem.status === "completed"
                  ? "border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/60"
                  : progressItem.status === "failed"
                    ? "border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60"
                    : progressItem.phase === "captcha"
                      ? "border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60"
                      : "border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800";
                return (
                  <article className={`min-w-0 rounded-lg border p-3 ${statusStyle}`} key={progressItem.source}>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate font-mono text-xs text-blue-700 dark:text-blue-300" title={progressItem.source}>{progressItem.asin}</p>
                        <p className="mt-1 text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-400">{progressPhaseLabel(progressItem.phase)}</p>
                      </div>
                      <strong className="shrink-0 text-sm">
                        {progressItem.skipReason ? progressItem.skipReason === "attention" ? "Cần kiểm tra" : progressItem.skipReason === "product_unavailable" ? "Không khả dụng · Đã bỏ qua" : progressItem.skipReason === "captcha_unverified" ? "Chưa xác minh · Đã bỏ qua lượt này" : progressItem.skipReason === "product_not_found" ? "Không tồn tại · Đã bỏ qua" : "Đã bỏ qua" : progressItem.variantTotal > 0 ? `${progressItem.variantCompleted}/${progressItem.variantTotal}` : progressItem.status}
                      </strong>
                    </div>
                    <p className="mt-2 text-sm text-slate-900 dark:text-slate-100">{progressItem.message}</p>
                    {progressItem.currentOptions === undefined ? null : (
                      <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                        {optionLabel(progressItem.currentOptions)}{progressItem.currentAsin ? ` · ${progressItem.currentAsin}` : ""}
                      </p>
                    )}
                    {progressItem.networkRoute === undefined ? null : (
                      <p className="mt-1 text-xs text-blue-700 dark:text-blue-300">
                        Browser: {progressItem.networkRoute}{progressItem.browserProfile ? ` · ${progressItem.browserProfile}` : ""}
                      </p>
                    )}
                    {progressItem.variantTotal > 0 ? (
                      <div className="mt-2 h-1.5 overflow-hidden rounded bg-slate-50 dark:bg-slate-800">
                        <div className="h-full bg-blue-600 transition-[width]" style={{ width: `${variantPercent}%` }} />
                      </div>
                    ) : null}
                    {(progressItem.activeVariants ?? []).length === 0 ? null : (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {(progressItem.activeVariants ?? []).map((variant) => (
                          <span className="rounded bg-slate-50 dark:bg-slate-800 px-2 py-1 text-xs text-slate-700 dark:text-slate-300" key={variant.asin}>
                            {optionLabel(variant.options)} · {variant.asin}
                          </span>
                        ))}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
            </details>
          )}
        </div>
      )}
      {error === null ? null : <p className="rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 p-4 text-rose-700 dark:text-rose-300">{error}</p>}
          {shouldShowStandaloneJobControlMessage(jobControlTone, jobControlMessage) ? <p role="status" className={jobControlTone === "error" ? "text-sm text-rose-700 dark:text-rose-300" : "text-sm text-slate-700 dark:text-slate-300"}>{jobControlMessage}</p> : null}
          {resultsPanel}
          <div className="flex flex-wrap items-center gap-3">
        {output === null && resultProducts.length === 0 ? null : (
          <>
            {onHandoverToSeo ? (
              <button
                className="flex items-center gap-2 rounded-lg bg-emerald-700 px-5 py-2 font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:opacity-50"
                disabled={isRunning || isHandingOver || resultProducts.length === 0}
                type="button"
                onClick={() => void handleHandover()}
              >
                {isHandingOver ? (
                  <>
                    <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-slate-200 dark:border-slate-700 border-r-transparent" />
                    <span>Đang xử lý SEO ({resultProducts.length} SP)...</span>
                  </>
                ) : (
                  <>
                    <span><AppIcon name="seo" /> Bàn giao sang SEO Review ({resultProducts.length})</span>
                  </>
                )}
              </button>
            ) : null}
            <button className="rounded-lg border border-blue-300 dark:border-blue-800 px-5 py-2 font-semibold text-blue-700 dark:text-blue-300" type="button" onClick={handleDownload}>Tải JSON</button>
            <button className="rounded-lg border border-slate-300 dark:border-slate-700 px-5 py-2 font-semibold text-slate-700 dark:text-slate-300 hover:border-rose-300 dark:hover:border-rose-800 hover:text-rose-700 dark:hover:text-rose-300 disabled:opacity-50" disabled={isRunning || isHandingOver} type="button" onClick={resetCrawlerOutput}>Xóa kết quả</button>
          </>
        )}

          </div>
          {historyPanel}
        </>}
        agents={agentPanel}
        diagnostics={<>
          <section className="space-y-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-4">
            <h2 className="font-semibold text-slate-900 dark:text-slate-100">Cache & dữ liệu tạm</h2>
            <p className="text-sm text-slate-600 dark:text-slate-400">Chỉ dùng khi cần làm mới dữ liệu crawl. Xóa cache không xóa sản phẩm trên Shopify và không thay thế thao tác mở cào lại ASIN.</p>
            <div className="flex flex-wrap items-center gap-3">
        {amazonCrawlerJobs ? (
          <>
            <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300">ASIN (ZIP hiện tại)
              <input className="w-32 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-2 font-mono text-slate-900 dark:text-slate-100" maxLength={10} value={cacheAsin} onChange={(event) => setCacheAsin(event.target.value.toUpperCase())} />
            </label>
            <button className="rounded-lg border border-amber-300 dark:border-amber-800 px-4 py-2 font-semibold text-amber-700 dark:text-amber-300 disabled:opacity-50" disabled={isRunning || coordinatorActiveJob !== undefined || isMaintainingCache || cacheAsin.trim().length !== 10} type="button" onClick={() => void handleInvalidateProductCache()}>{isInvalidatingCache ? "Đang làm mới..." : "Xóa cache ASIN"}</button>
            <button className="rounded-lg border border-slate-300 dark:border-slate-700 px-4 py-2 font-semibold text-slate-700 dark:text-slate-300 disabled:opacity-50" disabled={isRunning || coordinatorActiveJob !== undefined || isMaintainingCache} type="button" onClick={() => void handleClearTemporaryData()}>{isClearingTemporaryData ? "Đang dọn..." : "Dọn dữ liệu tạm"}</button>
          </>
        ) : null}
        <button className="rounded-lg border border-rose-300 dark:border-rose-800 px-5 py-2 font-semibold text-rose-700 dark:text-rose-300 disabled:opacity-50" disabled={isRunning || coordinatorActiveJob !== undefined || isMaintainingCache} type="button" onClick={() => void handleClearCache()}>{isClearingCache ? "Đang xóa cache..." : "Xóa toàn bộ cache"}</button>
            </div>
            {cacheMessage ? <p role="status" className="text-sm text-amber-700 dark:text-amber-300">{cacheMessage}</p> : null}
          </section>
          {output ? <section className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-4">
            <button className="text-sm text-blue-700 dark:text-blue-300" type="button" onClick={toggleCrawlerBatchJsonOpen}>{isBatchJsonOpen ? "Ẩn" : "Hiện"} JSON kỹ thuật của phiên cào</button>
            {isBatchJsonOpen ? <pre className="mt-3 max-h-[32rem] overflow-auto rounded-lg bg-white dark:bg-slate-900 p-4 text-xs text-slate-700 dark:text-slate-300">{JSON.stringify(output, null, 2)}</pre> : null}
          </section> : null}
          <AmazonCrawlerDeadLetterPanel controller={amazonCrawlerJobs} isActive={workspaceSection === "diagnostics"} />
          <CrawlerObservability controller={amazonCrawlerJobs} isActive={workspaceSection === "diagnostics"}
            jobId={selectedProduct?.diagnostics.jobId ?? activeJobId ?? lastJobId ?? undefined}
            requestId={selectedProduct?.diagnostics.familyRequestId ?? selectedProduct?.diagnostics.requestId} />
        </>}
      />
      {editingImageProfile ? (
        <CrawlerDialog title="Cấu hình xử lý ảnh" isOpen={isImageProfileEditorOpen} onClose={() => setIsImageProfileEditorOpen(false)}><div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-semibold text-blue-700 dark:text-blue-300">Image profile · {editingImageProfile.slug}</h2>
            <span className="text-xs text-slate-500 dark:text-slate-400">Revision {editingImageProfile.revision}</span>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="grid gap-1 text-sm">Tên<input className="rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2" value={editingImageProfile.name} onChange={(event) => setEditingImageProfile({ ...editingImageProfile, name: event.target.value })} /></label>
            <label className="flex items-center gap-2 self-end p-2 text-sm"><input checked={editingImageProfile.enabled} type="checkbox" onChange={(event) => setEditingImageProfile({ ...editingImageProfile, enabled: event.target.checked })} /> Bật xử lý ảnh</label>
            <label className="grid gap-2 text-sm">
              Logo PNG/JPEG/WebP
              {editingImageProfile.logoUrl ? (
                <span className="flex h-24 items-center justify-center overflow-hidden rounded-lg border border-slate-300 dark:border-slate-700 bg-white/90 dark:bg-slate-900/90 p-2">
                  <img alt={`Logo hiện tại của ${editingImageProfile.name}`} className="max-h-full max-w-full object-contain" src={editingImageProfile.logoUrl} />
                </span>
              ) : (
                <span className="flex h-24 items-center justify-center rounded-lg border border-dashed border-slate-300 dark:border-slate-700 text-xs text-slate-500 dark:text-slate-400">Chưa có logo</span>
              )}
              <input accept="image/png,image/jpeg,image/webp" className="text-xs" type="file" onChange={(event) => void handleImageProfileLogo(event.target.files?.[0])} />
            </label>
            <label className="grid gap-1 text-sm">Ảnh thử preview<input accept="image/png,image/jpeg,image/webp" className="text-xs" type="file" onChange={(event) => void handleImageProfilePreview(event.target.files?.[0])} /></label>
            <NumberSetting label="Random pixels" min={0} max={10000} value={editingImageProfile.randomPixels} onChange={(value) => setEditingImageProfile({ ...editingImageProfile, randomPixels: value })} />
            <NumberSetting label="Pixel delta" min={1} max={20} value={editingImageProfile.pixelDelta} onChange={(value) => setEditingImageProfile({ ...editingImageProfile, pixelDelta: value })} />
            <NumberSetting label="JPEG quality" min={70} max={98} value={editingImageProfile.jpegQuality} onChange={(value) => setEditingImageProfile({ ...editingImageProfile, jpegQuality: value })} />
            <NumberSetting label="Output width" min={100} max={4000} value={editingImageProfile.output.width} onChange={(value) => setEditingImageProfile({ ...editingImageProfile, output: { ...editingImageProfile.output, width: value } })} />
            <NumberSetting label="Output height" min={100} max={4000} value={editingImageProfile.output.height} onChange={(value) => setEditingImageProfile({ ...editingImageProfile, output: { ...editingImageProfile.output, height: value } })} />
            <label className="grid gap-1 text-sm">Fit<select className="rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2" value={editingImageProfile.output.fit} onChange={(event) => setEditingImageProfile({ ...editingImageProfile, output: { ...editingImageProfile.output, fit: event.target.value === "cover" ? "cover" : "contain" } })}><option value="contain">Contain</option><option value="cover">Cover</option></select></label>
            <label className="grid gap-1 text-sm">Background<input className="h-10 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900" type="color" value={editingImageProfile.output.background} onChange={(event) => setEditingImageProfile({ ...editingImageProfile, output: { ...editingImageProfile.output, background: event.target.value } })} /></label>
            <label className="flex items-center gap-2 self-end p-2 text-sm"><input checked={editingImageProfile.logo.enabled} disabled={!editingImageProfile.hasLogo} type="checkbox" onChange={(event) => setEditingImageProfile({ ...editingImageProfile, logo: { ...editingImageProfile.logo, enabled: event.target.checked } })} /> Bật logo {editingImageProfile.hasLogo ? "" : "(chưa có file)"}</label>
            <label className="grid gap-1 text-sm">Vị trí logo<select className="rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2" value={editingImageProfile.logo.position} onChange={(event) => setEditingImageProfile({ ...editingImageProfile, logo: { ...editingImageProfile.logo, position: event.target.value as ImageProcessingProfile["logo"]["position"] } })}><option value="top-left">Top left</option><option value="top-right">Top right</option><option value="bottom-left">Bottom left</option><option value="bottom-right">Bottom right</option></select></label>
            <NumberSetting label="Logo max %" min={1} max={100} value={editingImageProfile.logo.maxPercent} onChange={(value) => setEditingImageProfile({ ...editingImageProfile, logo: { ...editingImageProfile.logo, maxPercent: value } })} />
            <NumberSetting label="Logo padding" min={0} max={4000} value={editingImageProfile.logo.padding} onChange={(value) => setEditingImageProfile({ ...editingImageProfile, logo: { ...editingImageProfile.logo, padding: value } })} />
          </div>
        {imageProfilePreview ? <img alt="Image processing preview" className="max-h-80 rounded-lg border border-slate-300 dark:border-slate-700 object-contain" src={imageProfilePreview} /> : null}
          <div className="flex gap-2">
            <button className="rounded bg-blue-600 px-4 py-2 font-semibold text-white" type="button" onClick={() => void handleSaveImageProfile()}>Lưu profile</button>
            <button className="rounded border border-rose-200 dark:border-rose-800 px-4 py-2 text-rose-700 dark:text-rose-300 disabled:opacity-40" disabled={editingImageProfile.slug === "default"} type="button" onClick={() => void handleDeleteImageProfile()}>Xóa profile</button>
          </div>
          {imageProfileMessage ? <p className="text-sm text-amber-700 dark:text-amber-300">{imageProfileMessage}</p> : null}
        </div></CrawlerDialog>
      ) : null}
      <AddStoreModal
        isOpen={isAddStoreOpen || isEditStoreOpen}
        editStoreId={isEditStoreOpen ? activeStoreId : null}
        onClose={() => {
          setIsAddStoreOpen(false);
          setIsEditStoreOpen(false);
        }}
        onStoreAdded={(newStore) => {
          setAvailableStores((prev) => {
            const filtered = prev.filter((s) => s.storeId.toLowerCase() !== newStore.storeId.toLowerCase());
            return [
              ...filtered,
              {
                storeId: newStore.storeId,
                shopDomain: newStore.shopDomain,
                productTypes: newStore.productTypes,
                defaultProductType: newStore.defaultProductType,
              },
            ];
          });
          if (newStore.productTypes && newStore.productTypes.length > 0) {
            const newMap = {
              ...customStoreProductTypes,
              [newStore.storeId.toLowerCase()]: [...newStore.productTypes],
            };
            setCustomStoreProductTypes(newMap);
            try {
              localStorage.setItem("ffp_store_product_types", JSON.stringify(newMap));
            } catch {}
          }
          handleStoreChange(newStore.storeId);
          notifyUser({
            title: "Store mới đã kết nối",
            message: `Store ${newStore.storeId} (${newStore.shopDomain}) đã sẵn sàng hoạt động!`,
            type: "success",
          });
        }}
        onStoreUpdated={(updatedStore) => {
          setAvailableStores((prev) =>
            prev.map((s) =>
              s.storeId.toLowerCase() === updatedStore.storeId.toLowerCase()
                ? {
                    ...s,
                    shopDomain: updatedStore.shopDomain,
                    productTypes: updatedStore.productTypes || s.productTypes,
                    defaultProductType: updatedStore.defaultProductType || s.defaultProductType,
                  }
                : s
            )
          );
          if (updatedStore.productTypes && updatedStore.productTypes.length > 0) {
            const newMap = {
              ...customStoreProductTypes,
              [updatedStore.storeId.toLowerCase()]: [...updatedStore.productTypes],
            };
            setCustomStoreProductTypes(newMap);
            try {
              localStorage.setItem("ffp_store_product_types", JSON.stringify(newMap));
            } catch {}
          }
          notifyUser({
            title: "Cập nhật store thành công",
            message: `Store ${updatedStore.storeId} (${updatedStore.shopDomain}) đã được cập nhật cấu hình!`,
            type: "success",
          });
        }}
      />

      <DeleteStoreModal
        isOpen={isDeleteStoreOpen}
        storeId={activeStoreId}
        shopDomain={activeShopDomain}
        onClose={() => setIsDeleteStoreOpen(false)}
        onStoreDeleted={(deletedId) => {
          setAvailableStores((prev) => {
            const remaining = prev.filter((s) => s.storeId.toLowerCase() !== deletedId.toLowerCase());
            if ((settings.storeId || "").toLowerCase() === deletedId.toLowerCase()) {
              const fallback = remaining[0]?.storeId || "capozen";
              handleStoreChange(fallback);
            }
            return remaining;
          });
          notifyUser({
            title: "Đã xóa store",
            message: `Store ${deletedId} đã được xóa thành công.`,
            type: "info",
          });
        }}
      />
    </>
  );
}

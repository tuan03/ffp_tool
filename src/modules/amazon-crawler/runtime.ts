import { amazonCrawlerMockAgentRelease } from "./mocks/data";
import { mockEtsyClient } from "./mocks/etsy";
import { createEtsyCrawlerClient } from "./service";
import type { EtsyCrawlerClient } from "./etsy-types";
import { clearMockAmazonCrawlerCache, createMockAmazonCrawlerJobLoader, filterMockShopifyAsins, runMockAmazonCrawler } from "./mocks/runner";
import { crawlerMockMetrics } from "./mocks/observability";
import { createAmazonCrawlerAgentReleaseLoader, createAmazonCrawlerCacheClearer, createAmazonCrawlerClientsLoader, createAmazonCrawlerJobController, createAmazonCrawlerJobLoader, createAmazonCrawlerReviewClient, createAmazonCrawlerRunner, createAmazonCrawlerSyncRetrier, createImageProcessingProfileManager, createShopifyAsinFilter } from "./service";

import type { AppEnvironment } from "../../shared/types";
import type { AmazonCrawlerStoreCrawlSettings } from "./types";
import type { AmazonCrawlerAgentReleaseLoader, AmazonCrawlerCacheClearer, AmazonCrawlerClientsLoader, AmazonCrawlerJobController, AmazonCrawlerJobLoader, AmazonCrawlerReviewClient, AmazonCrawlerRunner, AmazonCrawlerSyncRetrier, ImageProcessingProfileManager, ShopifyAsinFilter } from "./types";

export function getShopifyAsinFilter(environment: AppEnvironment, engineUrl = ""): ShopifyAsinFilter {
  return environment === "mock" ? filterMockShopifyAsins : createShopifyAsinFilter(fetch, { engineUrl });
}

export function getEtsyCrawlerClient(environment: AppEnvironment, engineUrl = ""): EtsyCrawlerClient {
  return environment === "mock" ? mockEtsyClient : createEtsyCrawlerClient({ engineUrl });
}

export function getAmazonCrawlerRunner(environment: AppEnvironment, engineUrl: string): AmazonCrawlerRunner {
  return environment === "mock" ? runMockAmazonCrawler : createAmazonCrawlerRunner({ engineUrl });
}

export function getAmazonCrawlerClientsLoader(environment: AppEnvironment, engineUrl: string): AmazonCrawlerClientsLoader {
  return environment === "mock"
    ? async () => [{ id: "mock-client", capabilities: { amazon: true, etsy: true }, displayName: "Mock crawler", agentVersion: "5.0.0", status: "online", isConnected: true, maxConcurrentInputs: 4, activeTasks: 0, leasedTasks: 0, availableSlots: 4, lastSeenAt: new Date(0).toISOString() }]
    : createAmazonCrawlerClientsLoader({ engineUrl });
}

export function getAmazonCrawlerAgentReleaseLoader(
  environment: AppEnvironment,
  releaseApiUrl: string,
): AmazonCrawlerAgentReleaseLoader {
  return environment === "mock"
    ? async () => structuredClone(amazonCrawlerMockAgentRelease)
    : createAmazonCrawlerAgentReleaseLoader({ releaseApiUrl });
}

export function getAmazonCrawlerJobController(environment: AppEnvironment, engineUrl: string): AmazonCrawlerJobController {
  if (environment !== "mock") return createAmazonCrawlerJobController({ engineUrl });
  const vendors = new Map<string, string>();
  const storeSettings = new Map<string, AmazonCrawlerStoreCrawlSettings>();
  let settingsRevision = 0;
  return {
    storeCrawlSettings: {
      get: async (storeId) => structuredClone(storeSettings.get(storeId) ?? { storeId, vendor: vendors.get(storeId) ?? null, defaults: null, updatedAt: null }),
      save: async (storeId, input) => {
        if (!storeId.trim() || !input.vendor.trim() || input.vendor.trim().length > 255 || /[\u0000-\u001f\u007f]/.test(input.vendor)
          || !["default", "jeminise", "preaurem", "chillgen"].includes(input.profileSlug) || !input.imageProfileSlug.trim()
          || typeof input.applyJeminisePreset !== "boolean" || (input.applyJeminisePreset && input.profileSlug !== "jeminise")) throw new Error("Invalid store configuration.");
        const saved: AmazonCrawlerStoreCrawlSettings = { storeId, vendor: input.vendor.trim(),
          defaults: { profileSlug: input.profileSlug, imageProfileSlug: input.imageProfileSlug, applyJeminisePreset: input.applyJeminisePreset },
          updatedAt: new Date(++settingsRevision).toISOString() };
        storeSettings.set(storeId, saved);
        vendors.set(storeId, saved.vendor ?? "");
        return structuredClone(saved);
      },
    },
    storeVendors: {
      get: async (storeId) => ({ storeId, vendor: vendors.get(storeId) ?? "Demo Brand", updatedAt: null }),
      save: async (storeId, vendor) => {
        if (!vendor.trim() || vendor.trim().length > 255 || /[\u0000-\u001f\u007f]/.test(vendor)) throw new Error("Invalid vendor.");
        vendors.set(storeId, vendor.trim());
        const existing = storeSettings.get(storeId);
        if (existing) storeSettings.set(storeId, { ...existing, vendor: vendor.trim(), updatedAt: new Date(++settingsRevision).toISOString() });
        return { storeId, vendor: vendor.trim(), updatedAt: null };
      },
    },
    metrics: async (jobId) => ({ ...structuredClone(crawlerMockMetrics), jobId: jobId ?? null }),
    trace: async () => ({ events: [], nextCursor: null }),
    monitor: async () => ({ jobs: [], activeJobId: null, trackedJobId: null, unchangedJobId: null }),
    history: async () => ({ jobs: [], total: 0 }),
    inputs: async () => [],
    list: async () => [],
    get: async () => { throw new Error("Mock job was not found."); },
    pause: async () => { throw new Error("Mock job was not found."); },
    resume: async () => { throw new Error("Mock job was not found."); },
    cancel: async () => { throw new Error("Mock job was not found."); },
    cancelTask: async () => { throw new Error("Mock task was not found."); },
    invalidateProductCache: async () => ({ removedFiles: 0, removedBytes: 0 }),
    clearTemporaryData: async () => ({ removedFiles: 0, removedBytes: 0, discardedJobs: 0 }),
    replace: async () => { throw new Error("Mock job was not found."); },
    archive: async () => undefined,
    delete: async () => undefined,
  };
}

export function getAmazonCrawlerCacheClearer(environment: AppEnvironment, engineUrl: string): AmazonCrawlerCacheClearer {
  return environment === "mock" ? clearMockAmazonCrawlerCache : createAmazonCrawlerCacheClearer({ engineUrl });
}

export function getAmazonCrawlerSyncRetrier(environment: AppEnvironment, engineUrl: string): AmazonCrawlerSyncRetrier {
  return environment === "mock" ? async () => ({ retried: 0 }) : createAmazonCrawlerSyncRetrier({ engineUrl });
}

export function getAmazonCrawlerJobLoader(environment: AppEnvironment, engineUrl: string): AmazonCrawlerJobLoader {
  return environment === "mock" ? createMockAmazonCrawlerJobLoader() : createAmazonCrawlerJobLoader({ engineUrl });
}

export function getAmazonCrawlerReviewClient(environment: AppEnvironment, engineUrl: string): AmazonCrawlerReviewClient {
  if (environment !== "mock") return createAmazonCrawlerReviewClient({ engineUrl });
  return {
    list: async () => [],
    subscribe: () => () => undefined,
    update: async () => { throw new Error("Mock review item was not found."); },
    decide: async () => { throw new Error("Mock review item was not found."); },
    sync: async () => { throw new Error("Mock review item was not found."); },
    reconcile: async () => { throw new Error("Mock review item was not found."); },
    syncAllApproved: async () => ({ queued: 0, itemIds: [] }),
    markSynced: async () => { throw new Error("Mock review item was not found."); },
    markFailed: async () => { throw new Error("Mock review item was not found."); },
    delete: async () => ({ deleted: true }),
    deleteAll: async () => ({ deleted: 0, skipped: 0 }),
    imageUrl: (fileToken) => fileToken,
  };
}

export function getImageProcessingProfileManager(environment: AppEnvironment, engineUrl: string): ImageProcessingProfileManager {
  if (environment !== "mock") return createImageProcessingProfileManager({ engineUrl });
  const profile = {
    slug: "default", name: "Default image profile", enabled: false, revision: "mock", hasLogo: false,
    randomPixels: 100, pixelDelta: 3, jpegQuality: 92,
    output: { width: 1500, height: 1500, fit: "contain" as const, upscale: true, background: "#ffffff" },
    logo: { enabled: false, width: 120, height: 60, maxPercent: 15, percentBasis: "width" as const, padding: 0, position: "bottom-right" as const, opacity: 1 },
  };
  return {
    list: async () => [{ ...profile }],
    save: async (_slug, value) => ({ ...value }),
    delete: async () => undefined,
    uploadLogo: async (_slug, dataUrl) => ({ ...profile, hasLogo: true, logoUrl: dataUrl }),
    preview: async (_slug, _value, dataUrl) => dataUrl,
  };
}

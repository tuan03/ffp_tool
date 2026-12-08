/**
 * Types and ViewModels for the MAIN SEO Content Review UI.
 *
 * Enforces strict separation between raw SEO Content Output and UI display models.
 * Tracks data provenance ("real" vs "mock") per field to ensure transparent reviews.
 */

import type { CrawlProduct } from "../../modules/customization-normalizer";
import type { AmazonCrawlerReviewTarget } from "../../modules/amazon-crawler";
import type { PodDeliverableItem } from "../../modules/pinterest-pod";
import type { GeneratedFaqItem, SeoContentOutput } from "../../modules/seo-content";
import type { SeoPublishReceipt } from "../../modules/custom-gpt-seo";
import type { ShopifyCategoryReview } from "../../shared/shopify-category-review";
import type { AutoSeoTagReview } from "../../shared/product-search-tags";
import type { SeoReviewActions, SeoReviewListItem, SeoReviewStage } from "../../shared/seo-review-list";

export type ProductSourceOrigin = "all" | "distributed_crawler" | "pinterest_pod" | "auto_seo";

export type FieldSource = "real" | "mock";

export type SeoProcessingStatus = "processing" | "completed" | "failed";

export type ReviewDecision = "pending" | "approved" | "rejected";

export type SeoReviewViewMode = "cards" | "table" | "split";

export type ShopifySyncStatus = "idle" | "queued" | "syncing" | "synced" | "failed";

export interface StoreProfile {
  readonly storeId: string;
  readonly shopDomain: string;
  readonly productTypes?: readonly string[];
  readonly defaultProductType?: string;
}

export interface DisplayField<T> {
  readonly value: T;
  readonly source: FieldSource;
}

export interface SeoImageUiViewModel {
  readonly id: string;
  readonly previewUrl: DisplayField<string>;
  readonly alt: DisplayField<string>;
  readonly webpUrl: DisplayField<string>;
  readonly webpFilename: DisplayField<string>;
}

export interface SeoProductBackup {
  readonly productTitle: string;
  readonly productDescription: string;
  readonly handle?: string;
  readonly seoTitle?: string;
  readonly seoDescription?: string;
  readonly backedUpAt?: number;
}

export interface SeoProductUiViewModel {
  readonly keywordDecisions?: SeoContentOutput["keywordDecisions"];
  /** Catalog-only row. Hydrate from its owning backend before reading SEO or performing writes. */
  readonly reviewListItem?: SeoReviewListItem;
  readonly reviewActions?: SeoReviewActions;
  readonly reviewArchivedAt?: number;
  readonly reviewLifecycleStage?: SeoReviewStage;
  readonly id: string;
  readonly gptJobId?: string;
  readonly backendPublishRequired?: boolean;
  readonly category?: ShopifyCategoryReview;
  readonly tagging?: AutoSeoTagReview;
  readonly backendPublish?: SeoPublishReceipt;
  readonly storeId?: string;
  readonly productId?: string;
  readonly asin?: string;
  readonly sourceNiche?: string;
  readonly sourceOrigin?: "distributed_crawler" | "pinterest_pod" | "auto_seo";
  readonly coordinatorReview?: {
    readonly itemId: string;
    readonly jobId: string;
    readonly version: number;
    readonly target: AmazonCrawlerReviewTarget;
  };

  // Core Display Fields
  readonly productTitle: DisplayField<string>;
  readonly productDescription: DisplayField<string>;
  readonly seoTitle: DisplayField<string>;
  readonly seoDescription: DisplayField<string>;
  readonly handle: DisplayField<string>;
  readonly images: readonly SeoImageUiViewModel[];

  // AEO Suite Fields
  readonly aeoQuickSummary?: DisplayField<string>;
  readonly aeoFaq?: DisplayField<readonly GeneratedFaqItem[]>;
  readonly aeoJsonLd?: DisplayField<string>;

  // Progress & Review State
  readonly seoStatus: DisplayField<SeoProcessingStatus>;
  readonly reviewDecision: ReviewDecision;
  readonly rejectionReason?: string;
  readonly updatedAt: number;

  // Crawl source product (if originated from Amazon Crawler)
  readonly sourceCrawlProduct?: CrawlProduct;

  // Pinterest POD source item (if originated from Pinterest POD Studio)
  readonly sourcePinterestItem?: PodDeliverableItem;

  // Shopify Store Sync State
  readonly shopifySyncStatus?: ShopifySyncStatus;
  readonly shopifyAdminUrl?: string;
  readonly shopifySyncError?: string;
  readonly salesChannelPublication?: {
    readonly status: "completed" | "partial" | "failed";
    readonly channels: readonly { readonly id: string; readonly name: string; readonly published: boolean; readonly error?: string }[];
    readonly error?: string;
  } | null;
  readonly shopifySyncedAt?: number;
  readonly sourceShopifyUpdatedAt?: string;

  // Syncing State (Cách 1: Sync ngay khi duyệt)
  readonly isSyncing?: boolean;
  readonly syncError?: string;
  readonly lastSyncedAt?: number;

  // Rollback / Undo State
  readonly isReverting?: boolean;
  readonly revertError?: string;
  readonly lastRevertedAt?: number;
  readonly originalBackup?: SeoProductBackup;

  // SEO Version tracking (incremented upon sync to Shopify)
  readonly seoVersion?: number;
}

export interface SeoReviewFilterState {
  readonly searchQuery: string;
  readonly statusFilter: "all" | SeoProcessingStatus;
  readonly decisionFilter: "all" | ReviewDecision | "sync_failed";
  readonly onlyMockData: boolean;
  readonly sourceOriginFilter?: ProductSourceOrigin;
  readonly stageFilter?: "all" | SeoReviewStage;
}

export interface SeoProductEditInput {
  readonly classification?: { readonly collectionIds: readonly string[]; readonly productType: string };
  readonly productTitle: string;
  readonly productDescription: string;
  readonly seoTitle: string;
  readonly seoDescription: string;
  readonly handle: string;
  readonly imageAlts: readonly { readonly id: string; readonly alt: string }[];
}

export interface ZoomImageItem {
  readonly url: string;
  readonly altText?: string;
  readonly title?: string;
}

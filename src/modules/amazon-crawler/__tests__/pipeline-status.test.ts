import assert from "node:assert/strict";
import test from "node:test";

import type { AmazonCrawlerProduct, ProductPipelineMetadata } from "../types";
import {
  crawlerSeoHandoffLabel,
  crawlerSeoHandoffState,
  resolveCrawlerSeoHandoffSummary,
  resolveInlineCrawlerHandoff,
  summarizeCrawlerSeoHandoffs,
} from "../ui/pipeline-status";

test("inline handoff hides the previous result on start and shows only the new completed job", () => {
  const input = { completedJobId: "old", dismissedJobId: null, isBusy: false, storeId: "store-a", resultStoreId: "store-a",
    summary: { totalProducts: 6, handedOver: 6, pending: 0, notHandedOver: 0 } };
  assert.equal(resolveInlineCrawlerHandoff(input)?.label, "Đã bàn giao 6/6 sản phẩm sang SEO Queue");
  assert.equal(resolveInlineCrawlerHandoff({ ...input, isBusy: true }), null);
  assert.equal(resolveInlineCrawlerHandoff({ ...input, dismissedJobId: "old" }), null);
  assert.equal(resolveInlineCrawlerHandoff({ ...input, completedJobId: null }), null);
  assert.equal(resolveInlineCrawlerHandoff({ ...input, resultStoreId: "other-store" }), null);
  assert.equal(resolveInlineCrawlerHandoff({ ...input, completedJobId: "new", dismissedJobId: "old" })?.tone, "success");
});

test("inline handoff reports partial transfer and skips without a misleading zero-over-zero success", () => {
  const input = { completedJobId: "new", dismissedJobId: null, isBusy: false, storeId: "store-a", resultStoreId: "store-a" };
  const partial = resolveInlineCrawlerHandoff({ ...input, summary: { totalProducts: 6, handedOver: 3, pending: 2, notHandedOver: 1 } });
  assert.equal(partial?.tone, "warning");
  assert.match(partial?.label ?? "", /3\/6.*2 chờ bàn giao.*1 chưa bàn giao/);
  const skipped = resolveInlineCrawlerHandoff({ ...input, summary: { totalProducts: 0, handedOver: 0, pending: 0, notHandedOver: 0, skippedExistingShopify: 4, skippedExistingPipeline: 10 } });
  assert.match(skipped?.label ?? "", /Không có sản phẩm mới.*4 đã có Shopify.*10 giữ dữ liệu cũ/);
  assert.doesNotMatch(skipped?.label ?? "", /0\/0/);
});

function pipeline(overrides: Partial<ProductPipelineMetadata> = {}): ProductPipelineMetadata {
  return {
    status: "retry_wait",
    normalization: { status: "completed", assetsNormalized: 1 },
    seo: { status: "pending", engine: "codex_mcp" },
    imageProcessing: { status: "pending" },
    shopify: { attempts: 0 },
    ...overrides,
  };
}

test("crawler treats a durable external SEO job as the end of its responsibility", () => {
  const handedOver = pipeline();
  assert.equal(crawlerSeoHandoffState(handedOver), "handed_over");
  assert.equal(crawlerSeoHandoffLabel(handedOver), "Đã bàn giao SEO Queue");
});

test("pre-SEO evidence review stays outside the delivered count", () => {
  const held = pipeline({ status: "waiting_review", needsPreSeoReview: true });
  assert.equal(crawlerSeoHandoffLabel(held), "Cần kiểm tra trước SEO");
  const products = [{ pipeline: held }, { pipeline: pipeline() }] as AmazonCrawlerProduct[];
  assert.deepEqual(summarizeCrawlerSeoHandoffs(products), { handedOver: 1, pending: 0, notHandedOver: 1, needsReview: 1 });
});

test("crawler keeps the handoff complete while SEO, images, review, and Shopify continue", () => {
  const downstreamStatuses: readonly ProductPipelineMetadata["status"][] = [
    "image_processing", "waiting_review", "sync_queued", "syncing", "shopify_writing", "completed",
  ];

  for (const status of downstreamStatuses) {
    assert.equal(crawlerSeoHandoffState(pipeline({
      status,
      seo: { status: "completed", engine: "codex_mcp" },
      imageProcessing: { status: status === "image_processing" ? "running" : "completed" },
    })), "handed_over");
  }
});

test("crawler summary reports only SEO Queue handoff progress", () => {
  const products = [
    { pipeline: pipeline() },
    { pipeline: pipeline({ status: "received", seo: { status: "pending" } }) },
    { pipeline: pipeline({ status: "seo", seo: { status: "running" } }) },
    { pipeline: pipeline({ status: "failed", seo: { status: "failed" } }) },
  ] as AmazonCrawlerProduct[];
  assert.deepEqual(summarizeCrawlerSeoHandoffs(products), {
    handedOver: 1,
    pending: 2,
    notHandedOver: 1,
  });
});

test("crawler does not reclassify a downstream failure after queue handoff", () => {
  const downstreamFailure = pipeline({ status: "failed", seo: { status: "completed", engine: "codex_mcp" } });
  assert.equal(crawlerSeoHandoffState(downstreamFailure), "handed_over");
  assert.equal(crawlerSeoHandoffLabel(downstreamFailure), "Đã bàn giao SEO Queue");
});

test("crawler prefers the durable coordinator handoff count when product details are not loaded", () => {
  assert.deepEqual(resolveCrawlerSeoHandoffSummary([], {
    totalProducts: 3,
    handedOver: 3,
    pending: 0,
    notHandedOver: 0,
  }), {
    totalProducts: 3,
    handedOver: 3,
    pending: 0,
    notHandedOver: 0,
  });
});

test("crawler preserves skip counts when every detected product already exists on Shopify", () => {
  const summary = { totalProducts: 0, handedOver: 0, pending: 0, notHandedOver: 0,
    skippedExistingShopify: 10, totalDetected: 10 };
  assert.deepEqual(resolveCrawlerSeoHandoffSummary([], summary), summary);
});

test("crawler preserves counts for retained downstream products", () => {
  const summary = { totalProducts: 0, handedOver: 0, pending: 0, notHandedOver: 0,
    skippedExistingPipeline: 2, totalDetected: 2 };
  assert.deepEqual(resolveCrawlerSeoHandoffSummary([], summary), summary);
});

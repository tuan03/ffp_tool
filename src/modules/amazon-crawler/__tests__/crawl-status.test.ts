import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { resolveCrawlStatus } from "../ui/crawl-status";
import { CrawlStatusNotice } from "../ui/components/CrawlStatusNotice";

const base = { isRunning: false, isChecking: false, isStale: false, blockers: [], errors: [], summary: { totalProducts: 18, handedOver: 10, pending: 8, notHandedOver: 0 } };
test("the sticky shows checked variants under their input and distinguishes a network retry", () => {
  const progress = { completed: 0, total: 1, phase: "product" as const, message: "", currentAsin: "B012345679",
    batch: { skippedShopify: 0, skippedPipeline: 0, covered: 0, attention: 0 },
    variantProgress: { sourceAsin: "B012345678", completed: 2, total: 24 } };
  const active = resolveCrawlStatus({ ...base, isRunning: true, progress });
  assert.match(active.detail, /2\/24 biến thể/);
  assert.match(active.title, /B012345678/);
  assert.match(active.detail, /0\/1 link/);
  const waiting = resolveCrawlStatus({ ...base, isRunning: true, progress: {
    ...progress, amazonAccessRetry: { asin: "B012345678", retryAt: "2026-01-03T11:35:16Z", reason: "timeout" },
  } });
  assert.match(waiting.detail, /hết thời gian/i);
  assert.equal(waiting.tone, "warning");
});
test("the crawler shows the automatic Amazon recheck and preserves handoff progress during cooldown", () => {
  const progress = { completed: 1, total: 8, phase: "product" as const, message: "",
    amazonAccessRetry: { asin: "B012345678", retryAt: "2026-01-03T11:35:16Z" } };
  const status = resolveCrawlStatus({ ...base, isRunning: true, progress });
  assert.equal(status.title, "Đang chờ kiểm tra lại Amazon");
  assert.equal(status.tone, "warning");
  assert.match(status.detail, /B012345678.*\d{2}:\d{2}/);
  assert.match(status.detail, /10\/18/);
  assert.notEqual(resolveCrawlStatus({ ...base, isRunning: true, progress, isStale: true }).title, status.title);
});
test("a stopped input reports agent confirmation independently of SEO handoff and sibling progress", () => {
  const task = { taskId: "task-1", asin: "B0FR4MSS2H", agentName: "Station A", state: "stopped" as const };
  const progress = { completed: 1, total: 1, phase: "export" as const, message: "", taskControls: [task] };
  const done = resolveCrawlStatus({ ...base, progress });
  assert.match(done.title, /Đã dừng/);
  assert.match(done.detail, /10\/18 sản phẩm/);
  assert.equal(done.tone, "warning");
  const waiting = resolveCrawlStatus({ ...base,
    progress: { ...progress, taskControls: [{ ...task, state: "awaiting_agent" }] } });
  assert.match(waiting.title, /Chờ agent xác nhận/);
  const ongoing = resolveCrawlStatus({ ...base, isRunning: true, progress: { ...progress, total: 2 } });
  assert.equal(ongoing.tone, "working");
  assert.match(ongoing.detail, /1 link đã dừng/);
});
test("captcha skip ends the spinner without claiming that a product is missing", () => {
  const status = resolveCrawlStatus({ ...base,
    progress: { completed: 1, total: 1, phase: "export", message: "",
      batch: { skippedShopify: 0, skippedPipeline: 0, covered: 0, attention: 0, captchaSkipped: 1 } },
    summary: { totalProducts: 0, handedOver: 0, pending: 0, notHandedOver: 0 } });
  assert.match(status.detail, /1 link chưa xác minh do CAPTCHA/);
  assert.doesNotMatch(status.detail, /không tồn tại/);
  assert.equal(status.tone, "warning");
});
test("confirmed missing products are skipped without a failure or running spinner", () => {
  const status = resolveCrawlStatus({ ...base,
    progress: { completed: 1, total: 1, phase: "export", message: "",
      batch: { skippedShopify: 0, skippedPipeline: 0, covered: 0, attention: 0, notFound: 1 } },
    summary: { totalProducts: 0, handedOver: 0, pending: 0, notHandedOver: 0 } });
  assert.match(status.detail, /1 link có ASIN không tồn tại/);
  assert.doesNotMatch(status.detail, /cần kiểm tra/);
  assert.equal(status.tone, "warning");
});
test("unavailable ASINs are reported separately from technical failures", () => {
  const status = resolveCrawlStatus({ ...base,
    progress: { completed: 2, total: 2, phase: "export", message: "",
      batch: { skippedShopify: 0, skippedPipeline: 0, covered: 0, attention: 0, unavailable: 1 } },
    summary: { totalProducts: 1, handedOver: 1, pending: 0, notHandedOver: 0 } });
  assert.match(status.detail, /1 link có ASIN không khả dụng/);
  assert.doesNotMatch(status.detail, /cần kiểm tra/);
  assert.equal(status.tone, "warning");
});
test("unavailable handoff worker replaces spinner without losing received counts", () => {
  const status = resolveCrawlStatus({ ...base, isRunning: true,
    summary: { ...base.summary, workerStatus: "unavailable" } });
  assert.equal(status.tone, "warning");
  assert.match(status.title, /bàn giao.*gián đoạn/);
  assert.match(status.detail, /10\/18/);
  assert.match(status.detail, /không cần cào lại/i);
  assert.equal(resolveCrawlStatus({ ...base, isRunning: true,
    summary: { ...base.summary, pending: 0, workerStatus: "unavailable" } }).tone, "working");
});
test("batch sticky separates input coverage from products and keeps skip counts after completion", () => {
  const progress = { completed: 6, total: 10, phase: "product" as const, message: "", currentAsin: "B0CHILD003",
    batch: { skippedShopify: 2, skippedPipeline: 1, covered: 3, attention: 0 } };
  const running = resolveCrawlStatus({ ...base, progress, isRunning: true });
  assert.match(running.title, /tự động/);
  assert.match(running.detail, /6\/10 link/);
  assert.match(running.detail, /3 link lấy qua link khác/);
  assert.match(running.detail, /10\/18 sản phẩm/);
  const done = resolveCrawlStatus({ ...base, progress: { ...progress, completed: 10 },
    summary: { totalProducts: 0, handedOver: 0, pending: 0, notHandedOver: 0 } });
  assert.equal(done.tone, "success");
  assert.match(done.detail, /2 link đã có Shopify/);
  assert.equal(resolveCrawlStatus({ ...base, progress: { ...progress, completed: 10, batch: { ...progress.batch, attention: 1 } },
    summary: { totalProducts: 0, handedOver: 0, pending: 0, notHandedOver: 0 } }).tone, "warning");
});
test("zero new handoffs stay explicit and link skips cannot be confused with product skips", () => {
  const status = resolveCrawlStatus({ ...base,
    progress: { completed: 19, total: 19, phase: "review", message: "",
      batch: { skippedShopify: 10, skippedPipeline: 0, covered: 0, attention: 0 } },
    summary: { totalProducts: 0, handedOver: 0, pending: 0, notHandedOver: 0, skippedExistingPipeline: 85 },
  });
  assert.match(status.detail, /10 link đã có Shopify/);
  assert.match(status.detail, /Bàn giao mới: 0 sản phẩm/);
  assert.match(status.detail, /85 sản phẩm.*Queue\/Review/);
});
test("completed links remain handing over until products reach Queue", () => {
  const status = resolveCrawlStatus({ ...base, isRunning: true, progress: { completed: 1, total: 1, phase: "seo", message: "" } });
  assert.match(status.title, /bàn giao/);
  assert.match(status.detail, /10\/18/);
  assert.equal(status.tone, "working");
});
test("errors and stale snapshots override completion without discarding counts", () => {
  assert.equal(resolveCrawlStatus({ ...base, errors: ["network"], completion: { label: "done", tone: "success" } }).tone, "error");
  assert.equal(resolveCrawlStatus({ ...base, isStale: true, completion: { label: "done", tone: "success" } }).tone, "warning");
});
test("new preflight hides old results and completion keeps warning tone", () => {
  const next = resolveCrawlStatus({ ...base, isChecking: true, completion: { label: "old", tone: "success" } });
  assert.doesNotMatch(next.detail, /old|10\/18/);
  assert.equal(resolveCrawlStatus({ ...base, summary: { totalProducts: 18, handedOver: 16, pending: 0, notHandedOver: 2 }, completion: { label: "16/18", tone: "warning" } }).tone, "warning");
});
test("pausing and captcha are not reported as normal crawling or success", () => {
  assert.match(resolveCrawlStatus({ ...base, isRunning: true, executionState: "paused" }).title, /Tạm dừng/);
  assert.equal(resolveCrawlStatus({ ...base, isRunning: true, progress: { completed: 0, total: 1, phase: "captcha", message: "" } }).tone, "warning");
});

test("sticky keeps readable errors in expandable details and never renders error HTML", () => {
  const errors = ["ASIN: <script>bad()</script>"];
  const markup = renderToStaticMarkup(createElement(CrawlStatusNotice, { status: resolveCrawlStatus({ ...base, errors }), errors }));
  assert.match(markup, /Xem lỗi/);
  assert.match(markup, /aria-live="polite"/);
  assert.match(markup, /&lt;script&gt;/);
  assert.doesNotMatch(markup, /<script>/);
});

test("a finished crawl with pending handoffs stays working, not success", () => {
  assert.equal(resolveCrawlStatus({ ...base, completion: { label: "10/18", tone: "warning" } }).tone, "working");
});

test("live crawl progress overrides a lingering preflight flag", () => {
  const status = resolveCrawlStatus({ ...base, isChecking: true, isRunning: true,
    progress: { completed: 1, total: 1, phase: "seo", message: "Đang bàn giao" } });
  assert.doesNotMatch(status.title, /kiểm tra ASIN/);
  assert.match(status.title, /bàn giao/);
  assert.match(status.detail, /10\/18/);
});

test("live errors remain visible even if preflight has not finished unwinding", () => {
  assert.equal(resolveCrawlStatus({ ...base, isChecking: true, isRunning: true, errors: ["Upload failed"] }).tone, "error");
});

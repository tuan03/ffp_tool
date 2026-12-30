import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { mockJobs } from "../mocks/data";
import { QueueJobsTable } from "../ui/components/QueueJobsTable";
import { applyConfirmedQueueRemoval } from "../ui/queue-retry";
import { canDeleteQueueJob, canProcessCliJob, filterQueueJobs, getJobIdentityLabel } from "../ui/seo-queue-view-model";

test("Amazon siblings display and open their own ASIN in the catalog and full job", () => {
  const seed = { ...mockJobs[0], source: "amazon" as const, original: null };
  const jobs = ["B000000002", "B000000003"].map((sourceAsin, index) => ({
    ...seed, id: sourceAsin, sourceIdentity: "amazon:B000000001:color:v" + index,
    queueDisplay: { sourceAsin, sourceTitle: null, sourceHandle: null, checkpointStages: [] },
  }));
  const html = renderToStaticMarkup(createElement(QueueJobsTable, {
    jobs, isBusy: false, onOpenJob: () => undefined, onRetryJob: () => undefined,
  }));
  assert.doesNotMatch(html, /amazon\.com\/dp\/B000000001/);
  for (const job of jobs) {
    const asin = job.queueDisplay.sourceAsin;
    assert.ok(html.includes('href="https://www.amazon.com/dp/' + asin + '" target="_blank"'));
    assert.ok(html.includes(">" + asin + "</a>"));
    const detail = { ...job, queueDisplay: undefined, original: { asin: asin.toLowerCase() } };
    assert.equal(getJobIdentityLabel(detail), getJobIdentityLabel(job));
    assert.ok(getJobIdentityLabel(detail).includes(" · color:v"));
    assert.deepEqual(filterQueueJobs(jobs, { query: asin, group: "all", provider: "all" }), [job]);
  }
  assert.equal(filterQueueJobs(jobs, { query: "B000000001", group: "all", provider: "all" }).length, 2);
});

test("Etsy cards link only listing IDs and keep numeric Amazon and Shopify identities separate", () => {
  const seed = mockJobs[0];
  assert.ok(seed);
  const html = renderToStaticMarkup(createElement(QueueJobsTable, {
    jobs: [
      { ...seed, id: "etsy", source: "etsy", sourceIdentity: "etsy:4649601440" },
      { ...seed, id: "numeric", source: "etsy", sourceIdentity: "4650062706" },
      { ...seed, id: "malformed", source: "etsy", sourceIdentity: "etsy:1234567/other" },
      { ...seed, id: "amazon", source: "amazon", sourceIdentity: "amazon:1234567890" },
      { ...seed, id: "shopify", source: "auto_seo", sourceIdentity: "gid://shopify/Product/9876543210" },
    ],
    isBusy: false, onOpenJob: () => undefined, onRetryJob: () => undefined,
  }));
  assert.deepEqual(html.match(/href="https:\/\/www\.etsy\.com\/listing\/\d+"/g), [
    'href="https://www.etsy.com/listing/4649601440"', 'href="https://www.etsy.com/listing/4650062706"',
  ]);
  assert.match(html, /listing\/4649601440" target="_blank" rel="noopener noreferrer"[^>]*>4649601440<\/a>/);
  assert.deepEqual(html.match(/href="https:\/\/www\.amazon\.com\/dp\/\d+"/g), ['href="https://www.amazon.com/dp/1234567890"']);
});

test("the next runner can select only the free cards when six of thirteen products are assigned", () => {
  const jobs = Array.from({ length: 13 }, (_, i) => ({
    ...mockJobs[0], id: String(i), status: "PENDING" as const,
    settings: { ...mockJobs[0].settings, provider: "codex_mcp" as const },
  }));
  const assignments = new Map(jobs.slice(0, 6).map(job => [job.id, { owner: "Codex · Test", phase: "paused" as const }]));
  const html = renderToStaticMarkup(createElement(QueueJobsTable, {
    jobs, assignments, isBusy: false, canSelectJob: canProcessCliJob, selectedJobIds: new Set(["1"]),
    onToggleSelection: () => undefined, onTogglePage: () => undefined, onProcessJob: () => undefined,
    onOpenJob: () => undefined, onRetryJob: () => undefined,
  }));
  assert.equal((html.match(/<input[^>]+type="checkbox"[^>]*\bdisabled=""/g) ?? []).length, 6);
  assert.equal((html.match(/>Xử lý<\/button>/g) ?? []).length, 7);
  assert.equal((html.match(/Đã giao · Codex · Test/g) ?? []).length, 6);
  assert.doesNotMatch(html, /checked=""/);
});

test("queue numbers later pages and keeps waiting cards selectable while the CLI is occupied", () => {
  const seed = mockJobs[0];
  assert.ok(seed);
  const jobs = (["PENDING", "IN_PROGRESS"] as const).map((status, index) => ({
    ...seed, id: String(index), status, settings: { ...seed.settings, provider: "codex_mcp" as const },
  }));
  const html = renderToStaticMarkup(createElement(QueueJobsTable, {
    jobs, offset: 50, isBusy: false, cliBlockedReason: "Máy đang chạy lô", canSelectJob: canProcessCliJob,
    selectedJobIds: new Set(["0"]), onToggleSelection: () => undefined, onTogglePage: () => undefined,
    onProcessJob: () => undefined, onOpenJob: () => undefined, onRetryJob: () => undefined,
  }));
  assert.match(html, />#51</);
  assert.match(html, />#52</);
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 2);
  assert.match(html, /<button[^>]*disabled=""[^>]*>Xử lý<\/button>/);
  assert.equal((html.match(/>Xử lý<\/button>/g) ?? []).length, 1);
  assert.equal((html.match(/>Xem<\/button>/g) ?? []).length, 2);
});

test("compact queue grid renders image cards, safe issue summaries, and retry only for eligible jobs", () => {
  const seed = mockJobs[0];
  assert.ok(seed);
  const jobs = [
    { ...seed, id: "pending", status: "PENDING" as const, original: null },
    { ...seed, id: "failed", status: "FAILED" as const, error: "QUOTA_EXHAUSTED secret-value", queueDisplay: { sourceTitle: "Record Round Rug", sourceHandle: "record-rug", checkpointStages: ["analysis" as const, "research" as const] } },
  ];
  const html = renderToStaticMarkup(createElement(QueueJobsTable, { jobs, isBusy: false, onOpenJob: () => undefined, onRetryJob: () => undefined }));
  assert.match(html, /Record Round Rug/);
  assert.match(html, /chạm giới hạn quota/);
  assert.equal((html.match(/>Xem<\/button>/g) ?? []).length, 2);
  assert.equal((html.match(/>Thử lại<\/button>/g) ?? []).length, 1);
  assert.doesNotMatch(html, /secret-value|Dọn Queue|Chờ AI nhận việc/);
});

test("retry only disables the selected product card and marks it busy", () => {
  const seed = mockJobs[0];
  assert.ok(seed);
  const jobs = ["first", "second"].map(id => ({ ...seed, id, status: "FAILED" as const }));
  const html = renderToStaticMarkup(createElement(QueueJobsTable, {
    jobs, isBusy: false, retryingJobIds: new Set(["first"]),
    onOpenJob: () => undefined, onRetryJob: () => undefined,
  }));
  assert.equal((html.match(/disabled=""/g) ?? []).length, 1);
  assert.match(html, /aria-busy="true"/);
  assert.equal((html.match(/>Thử lại<\/button>/g) ?? []).length, 1);
});

test("queue cards show instant delete button only for free deletable rows and mark in-flight deletes", () => {
  const seed = mockJobs[0];
  assert.ok(seed);
  const jobs = [
    { ...seed, id: "pending", status: "PENDING" as const },
    { ...seed, id: "assigned", status: "PENDING" as const },
    { ...seed, id: "ready", status: "REVIEW_READY" as const },
    { ...seed, id: "active", status: "IN_PROGRESS" as const },
  ];
  const assignments = new Map([["assigned", { owner: "AGY · Test", phase: "running" as const }]]);
  const html = renderToStaticMarkup(createElement(QueueJobsTable, {
    jobs, assignments, isBusy: false, canSelectJob: canDeleteQueueJob, deletingJobIds: new Set(["ready"]),
    onToggleSelection: () => undefined, onTogglePage: () => undefined,
    onOpenJob: () => undefined, onRetryJob: () => undefined, onDeleteJob: () => undefined,
  }));
  assert.equal((html.match(/>×<\/button>/g) ?? []).length, 1);
  assert.equal((html.match(/>…<\/button>/g) ?? []).length, 1);
  // 4 card checkboxes; assigned and active cards are disabled
  assert.equal((html.match(/<input[^>]+type="checkbox"[^>]*\bdisabled=""/g) ?? []).length, 2);
});

test("applyConfirmedQueueRemoval drops removed jobs and updates counts and filteredCount", () => {
  const seed = mockJobs[0];
  assert.ok(seed);
  const page = {
    jobs: [
      { ...seed, id: "j1", status: "PENDING" as const },
      { ...seed, id: "j2", status: "REVIEW_READY" as const },
    ],
    filteredCount: 2,
    counts: { PENDING: 3, REVIEW_READY: 1 },
    activeBatch: null,
    activeBatches: [],
    nextOffset: null,
  };
  const next = applyConfirmedQueueRemoval(page, ["j2"]);
  assert.deepEqual(next.jobs.map(job => job.id), ["j1"]);
  assert.equal(next.filteredCount, 1);
  assert.deepEqual(next.counts, { PENDING: 3, REVIEW_READY: 0 });
});

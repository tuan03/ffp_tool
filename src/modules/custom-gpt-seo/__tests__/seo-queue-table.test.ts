import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { mockJobs } from "../mocks/data";
import { QueueJobsTable } from "../ui/components/QueueJobsTable";
import { applyConfirmedQueueRemoval } from "../ui/queue-retry";
import { canDeleteQueueJob, canProcessCliJob } from "../ui/seo-queue-view-model";

test("the next runner can select only the free rows when six of thirteen products are assigned", () => {
  const jobs = Array.from({length: 13}, (_, i) => ({
    ...mockJobs[0], id: String(i), status: "PENDING" as const,
    settings: { ...mockJobs[0].settings, provider: "codex_mcp" as const },
  }));
  const assignments = new Map(jobs.slice(0, 6).map(job => [job.id, {owner: "Codex · Test", phase: "paused" as const}]));
  const html = renderToStaticMarkup(createElement(QueueJobsTable, {
    jobs, assignments, isBusy: false, canSelectJob: canProcessCliJob, selectedJobIds: new Set(["1"]),
    onToggleSelection: () => undefined, onTogglePage: () => undefined, onProcessJob: () => undefined,
    onOpenJob: () => undefined, onRetryJob: () => undefined,
  }));
  assert.equal((html.match(/<input[^>]+type="checkbox"[^>]*disabled/g) ?? []).length, 6);
  assert.equal((html.match(/>Xử lý bằng CLI</g) ?? []).length, 7);
  assert.equal((html.match(/Đã giao Codex · Test/g) ?? []).length, 6);
  assert.doesNotMatch(html, /checked=""/);
});

test("queue numbers later pages and keeps waiting rows selectable while the CLI is occupied", () => {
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
  assert.match(html, />STT</);
  assert.match(html, />51</);
  assert.match(html, />52</);
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 3);
  assert.match(html, /<button[^>]*disabled=""[^>]*>Xử lý bằng CLI</);
  assert.equal((html.match(/>Xử lý bằng CLI</g) ?? []).length, 1);
});

test("desktop queue presents source labels, real checkpoint summaries and retry only for eligible jobs", () => {
  const seed = mockJobs[0];
  assert.ok(seed);
  const jobs = [
    { ...seed, id: "pending", status: "PENDING" as const, original: null },
    { ...seed, id: "failed", status: "FAILED" as const, error: "QUOTA_EXHAUSTED secret-value", queueDisplay: { sourceTitle: "Record Round Rug", sourceHandle: "record-rug", checkpointStages: ["analysis" as const, "research" as const] } },
  ];
  const html = renderToStaticMarkup(createElement(QueueJobsTable, { jobs, isBusy: false, onOpenJob: () => undefined, onRetryJob: () => undefined }));
  assert.match(html, /Record Round Rug/);
  assert.match(html, /Chờ AI nhận việc/);
  assert.match(html, /Đã lưu: Nghiên cứu/);
  assert.match(html, /2\/4 bước đã có checkpoint/);
  assert.match(html, /chạm giới hạn quota/);
  assert.equal((html.match(/>Thử lại<\/button>/g) ?? []).length, 1);
  assert.doesNotMatch(html, /secret-value|0\/4|Dọn Queue/);
  assert.match(html, /Sao chép job ID/);
});

test("retry only disables the selected product and shows its pending action", () => {
  const seed = mockJobs[0];
  assert.ok(seed);
  const jobs = ["first", "second"].map(id => ({ ...seed, id, status: "FAILED" as const }));
  const html = renderToStaticMarkup(createElement(QueueJobsTable, {
    jobs, isBusy: false, retryingJobIds: new Set(["first"]),
    onOpenJob: () => undefined, onRetryJob: () => undefined,
  }));
  assert.equal((html.match(/disabled=""/g) ?? []).length, 1);
  assert.match(html, /Đang thử lại/);
  assert.equal((html.match(/>Thử lại<\/button>/g) ?? []).length, 1);
});

test("queue table shows per-row delete only for free deletable rows and marks in-flight deletes", () => {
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
  assert.equal((html.match(/>Xóa<\/button>/g) ?? []).length, 1);
  assert.equal((html.match(/>Đang xóa…<\/button>/g) ?? []).length, 1);
  // Header checkbox + 4 row checkboxes; assigned and active rows are disabled
  assert.equal((html.match(/<input[^>]+type="checkbox"[^>]*disabled/g) ?? []).length, 2);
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

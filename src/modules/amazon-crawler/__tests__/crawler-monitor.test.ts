import assert from "node:assert/strict";
import test from "node:test";

import { getAmazonCrawlerJobController } from "../runtime";
import { createAmazonCrawlerJobController } from "../service";
import { DEFAULT_AMAZON_CRAWLER_SETTINGS } from "../types";
import { refreshCrawlerMonitor, startVisiblePolling, watchCrawlerMonitor } from "../ui/crawler-monitor";
import { clearCrawlerSession, getCrawlerSessionState, startCrawlerJob } from "../ui/crawler-session";

test("visibility changes coalesce behind the pending read and hiding never cancels a crawl", async () => {
  const visibility = new class extends EventTarget { hidden = false; }();
  let reads = 0;
  let finish: () => void = () => {};
  let readSignal: AbortSignal | undefined;
  const stop = startVisiblePolling(async (signal) => {
    reads++;
    readSignal = signal;
    await new Promise<void>(resolve => { finish = resolve; });
    return 60_000;
  }, visibility);
  try {
    assert.equal(reads, 1);
    visibility.hidden = true;
    visibility.dispatchEvent(new Event("visibilitychange"));
    assert.equal(readSignal?.aborted, false);
    visibility.hidden = false;
    visibility.dispatchEvent(new Event("visibilitychange"));
    assert.equal(reads, 1);
    finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2);
    visibility.hidden = true;
    visibility.dispatchEvent(new Event("visibilitychange"));
    finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2);
  } finally { stop(); }
});

test("a slow read that fails after Stop does not override the refreshed controls", async () => {
  let failOldRead: (reason: Error) => void = () => {};
  let reads = 0;
  const jobs = createAmazonCrawlerJobController({ engineUrl: "http://test", fetchImplementation: async () => {
    if (++reads === 1) await new Promise<never>((_, reject) => { failOldRead = reject; });
    return Response.json({ jobs: [], activeJobId: null, trackedJobId: null, unchangedJobId: null });
  } });
  const updates: string[] = [];
  const stop = watchCrawlerMonitor(jobs, { storeId: "north", platform: "amazon" }, response => {
    updates.push(response ? "refreshed" : "unavailable");
  });
  try {
    refreshCrawlerMonitor(jobs);
    assert.equal(reads, 1);
    failOldRead(new Error("request lost before Stop"));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(updates, ["refreshed"]);
    assert.equal(reads, 2);
  } finally { stop(); }
});

test("the initiating job and its page share one outstanding read and submit no product downloads", async () => {
  clearCrawlerSession();
  let finish: (status: string) => void = () => {};
  const requests: string[] = [];
  const jobs = createAmazonCrawlerJobController({ engineUrl: "http://test", fetchImplementation: async (url, init) => {
    const path = new URL(String(url)).pathname;
    requests.push(path);
    if (path.endsWith("/clients")) return Response.json([{ id: "a", displayName: "Agent", isConnected: true, status: "online" }]);
    if (init?.method === "POST") return Response.json({ id: "batch" });
    assert.match(path, /\/monitor$/);
    const status = await new Promise<string>(done => { finish = done; });
    return Response.json({ activeJobId: status === "running" ? "batch" : null, trackedJobId: "batch", unchangedJobId: null,
      jobs: [{ id: "batch", status, resultRevision: status, progress: { completed: 100, total: 100 },
        seoQueueHandoff: { totalProducts: 24, handedOver: status === "running" ? 18 : 24, pending: status === "running" ? 6 : 0, notHandedOver: 0 } }] });
  } });
  const settings = { ...DEFAULT_AMAZON_CRAWLER_SETTINGS, storeId: "north" };
  const run = startCrawlerJob({ managedJobs: jobs, runAmazonCrawler: async () => { throw new Error("Unexpected second runner"); },
    urls: ["B012345678"], settings });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(getCrawlerSessionState().activeJobId, "batch");
  let handedOver = 0;
  const stop = watchCrawlerMonitor(jobs, { storeId: "north", platform: "amazon", jobId: "batch" },
    response => { handedOver = response?.jobs[0]?.seoQueueHandoff?.handedOver ?? 0; });
  try {
    assert.equal(requests.filter(path => path.endsWith("/monitor")).length, 1);
    finish("running");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(handedOver, 18);
    refreshCrawlerMonitor(jobs);
    finish("review_pending");
    await run;
    assert.equal(handedOver, 24);
    assert.equal(getCrawlerSessionState().lastJobId, "batch");
    assert.equal(getCrawlerSessionState().isRunning, false);
    assert.deepEqual(requests, ["/api/v1/clients", "/api/v1/crawl-jobs", "/api/v1/crawl-jobs/monitor", "/api/v1/crawl-jobs/monitor"]);
  } finally { stop(); clearCrawlerSession(); }
});

test("mock history and monitor return independent empty pages", async () => {
  const jobs = getAmazonCrawlerJobController("mock", "");
  assert.deepEqual(await jobs.history({ limit: 10, offset: 10 }), { jobs: [], total: 0 });
  assert.equal((await jobs.monitor({ storeId: "north", platform: "etsy" })).trackedJobId, null);
});

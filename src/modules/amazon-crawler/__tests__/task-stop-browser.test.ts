import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";

import type { CrawlTaskControl } from "../types";

const base = process.env.FFP_CRAWLER_UI_TEST_URL;

test("the sticky stops the chosen input and follows its owner while another link continues", { skip: !base, timeout: 60000 }, async () => {
  assert.ok(base && ["127.0.0.1", "localhost"].includes(new URL(base).hostname));
  const browser = await chromium.launch({ headless: true, channel: process.env.FFP_CRAWLER_UI_BROWSER_CHANNEL || undefined });
  try {
    const page = await browser.newPage();
    let state: CrawlTaskControl["state"] = "running";
    const writes: string[] = [];
    const task = { taskId: "first", asin: "B0CHILD001", agentName: "Station A" };
    const next = { taskId: "second", asin: "B0CHILD002", agentName: "Station B", state: "running" };
    await page.route("**/api/**", route => {
      const url = new URL(route.request().url());
      if (route.request().method() === "POST" && url.pathname.includes("/crawl-")) {
        writes.push(url.pathname);
        state = "requested";
        return route.fulfill({ json: { taskId: task.taskId, jobId: "this-store", state } });
      }
      if (url.pathname.endsWith("/operator/security")) return route.fulfill({ json: { authRequired: false, authProtocol: 1 } });
      if (url.pathname.endsWith("/crawl-jobs") && url.searchParams.get("limit") === "100") {
        const job = { id: "this-store", status: "running", settings: { storeId: "capozen" }, currentAsin: "B0FAMILY099",
          progress: { total: 2, completed: state === "stopped" ? 1 : 0, phase: "product",
            taskControls: [{ ...task, state }, ...(state === "stopped" ? [next] : [])] } };
        return route.fulfill({ json: [{ ...job, id: "other-store", settings: { storeId: "jeminise" },
          progress: { ...job.progress, taskControls: [{ ...task, asin: "B0OTHER001", taskId: "wrong", state: "running" }] } }, job] });
      }
      return route.fulfill({ json: [] });
    });
    await page.goto(base + "/amazon-crawler", { waitUntil: "domcontentloaded" });
    const sticky = page.getByLabel("Thao tác phiên cào");
    const stop = sticky.getByRole("button", { name: "Dừng cào ASIN " + task.asin, exact: true });
    await stop.waitFor();
    assert.equal(await sticky.getByText("Station A").count(), 1);
    assert.equal(await sticky.getByText("B0OTHER001").count(), 0);
    await stop.click();
    await sticky.getByText("Đã gửi yêu cầu dừng", { exact: true }).waitFor();
    assert.equal(await stop.count(), 0);
    state = "received";
    await sticky.getByText("Agent đã nhận lệnh dừng", { exact: true }).waitFor();
    state = "awaiting_agent";
    await sticky.getByText("Chờ agent xác nhận dừng", { exact: true }).waitFor();
    state = "stopped";
    await sticky.getByText("Đã dừng", { exact: true }).waitFor();
    assert.ok(await sticky.getByRole("button", { name: "Dừng cào ASIN " + next.asin }).isEnabled());
    assert.deepEqual(writes, ["/api/v1/crawl-tasks/first/cancel"]);
  } finally {
    await browser.close();
  }
});

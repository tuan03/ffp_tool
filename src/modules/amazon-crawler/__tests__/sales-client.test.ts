import assert from "node:assert/strict";
import test from "node:test";

import { createAmazonSalesClient, createEtsySalesClient } from "../sales-client";

const scope = { mode: "filtered", status: "draft", search: "", since: "", until: "" } as const;
const run = {
  id: "first", created: "2026-01-01T09:00:00Z", total: 1, covered: 0, marketplace: "US", scope,
  reusable: false, source: null, asOf: null, imported: null, rows: [
    { gid: "1", source: "amazon:B000000001:none:none", title: "Bag", rank: null, units: null,
      reason: "missing", revenue: null, trend: null, entries: [{ asin: "B000000001" }] },
  ],
};

test("Etsy keeps sidebar evidence and fallback score separate from 24-hour orders", async () => {
  const row = { gid: "1", title: "Bag", listingId: "123456", measured: null, rank: 1, totalViews: 277,
    views24h: 7, favorites: 3, conversionRate: 1, revenueUsd: 79.98, createdOn: "2026-11-16", fallbackScore: 72 };
  const client = createEtsySalesClient(async () => ({ ...run, marketplace: "ETSY", rows: [row] }));
  assert.deepEqual((await client.details("first")).rows[0], row);
});

test("Etsy keeps full listing IDs and zero orders, rejecting Amazon responses", async () => {
  const listingId = "12345678901234567890";
  const client = createEtsySalesClient(async (path) => {
    if (path.endsWith("/wrong")) return run;
    assert.equal(path, "/drafts/etsy-sales");
    return { ...run, marketplace: "ETSY", rows: [
      { gid: "1", title: "Bag", listingId, measured: null, rank: 1, orders24h: 0 },
    ] };
  });
  const etsy = await client.create({ gids: ["1"], scope });
  assert.equal(etsy.rows[0].listingId, listingId);
  assert.equal(etsy.rows[0].orders24h, 0);
  await assert.rejects(client.details("wrong"));
});

test("ranking uses the store's existing authenticated Review transport and restricts reports to US 30 days", async () => {
  const requests: { path: string; body: unknown }[] = [];
  const client = createAmazonSalesClient("demo test", async (path, body) => {
    requests.push({ path, body });
    if (path.includes("?offset=")) return { runs: [run], more: false };
    return run;
  });
  const created = await client.create({ gids: ["1"], scope });
  assert.equal(created.id, run.id);
  assert.equal((await client.history(0)).runs.length, 1);
  assert.equal((await client.details(run.id)).rows[0].entries[0].asin, "B000000001");
  const input = { source: "xray", asOf: "2026-01-01", files: [{ name: "x.csv", content: "aA==" }], allowGeneric: false } as const;
  await client.importReports(run.id, input);
  assert.deepEqual(requests[3], { path: "/drafts/amazon-sales/first/reports", body: { ...input, marketplace: "US", days: 30 } });
  assert.equal(client.exportLink(run.id, true), "/api/v1/operator/seo-cli/demo%20test/drafts/amazon-sales/first/export?missing=true");
  assert.match(client.rankingLink(run.id, 25), /first\/ranking.xlsx\?percent=25$/);
});

test("Xray keeps live progress and assignment scoped to the selected machine and run", async () => {
  const client = createAmazonSalesClient("sample", async (path, body) => {
    if (path === "/drafts/amazon-sales/first/progress") return { status: "running", completed: 2, waitingCaptcha: true };
    if (path.endsWith("/chrome/machines")) return { machines: [
      { agent: "pc", name: "Local", profiles: [{ id: "Default", name: "Work" }], ready: true, busy: false },
    ] };
    assert.equal(path, "/drafts/amazon-sales/first/collect");
    assert.deepEqual(body, { action: "start", agent: "pc", profile: "Default" });
    return { ...run, collection: { agent: "pc", name: "Local", profile: "Default", status: "running",
      completed: 0, total: 1, cached: 0, reason: "", errors: {}, current: "B000000001" } };
  });
  assert.equal((await client.machines())[0].profiles[0].name, "Work");
  const active = await client.collect("first", { action: "start", agent: "pc", profile: "Default" });
  assert.equal(active.collection?.current, "B000000001");
  assert.deepEqual(await client.progress("first"), { status: "running", completed: 2, waitingCaptcha: true });
});

test("a malformed response is reported without exposing the transport payload", async () => {
  const client = createAmazonSalesClient("demo", async () => ({ ...run, marketplace: "other" }));
  await assert.rejects(client.details("first"), /Không đọc được/);
});

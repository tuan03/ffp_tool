import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { asinGroups, matchesSalesFilters, proposedCount, selectTop, salesTargets, shouldRefreshSalesMachines, summarizeSalesScope, xrayPages } from "../amazon-sales";
import { XrayProgress } from "../XrayProgress";

test("HeyEtsy waits for the assigned profile even with another free machine", () => {
  const offline = { agent: "local", ready: false, busy: false, profiles: [{ id: "Sang" }] };
  const another = { ...offline, agent: "other", ready: true };
  assert.equal(shouldRefreshSalesMachines([offline, another], "local/Sang"), true);
  assert.equal(shouldRefreshSalesMachines([{ ...offline, ready: true }, another], "local/Sang"), false);
});

test("refreshes stale machine availability until the selected agent is ready", () => {
  const busy = { agent: "a", ready: false, busy: false, profiles: [{ id: "Default" }] };
  const ready = { ...busy, agent: "b", ready: true };
  assert.equal(shouldRefreshSalesMachines([busy, ready], "a/Default"), true);
  assert.equal(shouldRefreshSalesMachines([busy, ready], "b/Default"), false);
  assert.equal(shouldRefreshSalesMachines([{ ...ready, busy: true }], ""), true);
  assert.equal(shouldRefreshSalesMachines([ready], ""), false);
});

test("paused Xray exports direct operators to the machine-specific CSV folder", () => {
  for (const reason of ["XRAY_DOWNLOAD_PENDING", "XRAY_AMBIGUOUS", "XRAY_INVALID_REPORT", "XRAY_SAVE_INCOMPLETE"]) {
    const html = renderToStaticMarkup(createElement(XrayProgress, { job: {
      agent: "pc", name: "Office", profile: "Default", status: "paused", total: 2,
      completed: 1, cached: 0, current: null, errors: {}, reason,
    } }));
    assert.match(html, /CSV/);
    assert.doesNotMatch(html, /Kiểm tra máy và kết nối/);
  }
  for (const reason of ["NO_NEW_EXPORT", "CHECK_SAVE_DIALOG"]) {
    const html = renderToStaticMarkup(createElement(XrayProgress, { job: {
      agent: "pc", name: "Office", profile: "Default", status: "paused", total: 2,
      completed: 1, cached: 0, current: null, errors: {}, reason,
    } }));
    assert.match(html, /Cấu hình CLI → Helium 10 → Thư mục CSV/);
    assert.doesNotMatch(html, /Downloads/);
  }
});

test("Etsy and Amazon use independent Draft cohorts and explicit selections", () => {
  const rows = [{ gid: "a", source: "amazon:B000000001" }, { gid: "e", source: "etsy:123456" }];
  const etsy = summarizeSalesScope(rows, ["a", "e"], () => true, "etsy");
  assert.deepEqual(etsy.selection, ["e"]);
  assert.deepEqual(etsy.filtered, ["e"]);
  assert.deepEqual(summarizeSalesScope(rows, [], () => false, "etsy").filtered, []);
  assert.deepEqual(summarizeSalesScope(rows, ["a"], () => true, "etsy").selection, []);
});

test("threshold filters exclude missing sales values but include zero sales", () => {
  const row = { units: 0, revenue: 0, trend: null };
  const defaults = { units: "0", revenue: "", trend: "" };
  assert.equal(matchesSalesFilters(row, defaults), true);
  assert.equal(matchesSalesFilters(row, { ...defaults, trend: "0" }), false);
  assert.equal(matchesSalesFilters(row, { ...defaults, units: "1" }), false);
});

test("Xray opens one real child per family and can target missing sales only", () => {
  const rows = [
    { source: "amazon:B000000001:color:white", entries: [{ asin: "B000000011", units: 0 }] },
    { source: "amazon:B000000001:color:blue", entries: [{ asin: "B000000012", units: null }] },
    { source: "amazon:B000000002:none:none", entries: [{ asin: "B000000002", units: 0 }] },
  ];
  assert.deepEqual(xrayPages(rows, false), [{ asin: "B000000011", count: 2 }, { asin: "B000000002", count: 1 }]);
  assert.deepEqual(xrayPages(rows, true), [{ asin: "B000000012", count: 1 }]);
});

test("Top is calculated on the full frozen cohort, capped by coverage", () => {
  assert.equal(proposedCount(103, 99, 25), 26);
  assert.equal(proposedCount(100, 20, 25), 20);
  assert.equal(proposedCount(100, 95, 25), 25);
  assert.equal(proposedCount(100, 95, 10), 10);
  assert.equal(proposedCount(0, 0, 25), 0);
  assert.equal(proposedCount(100, 95, 100), 95);
});

test("selection works across pages, manual additions and exclusions survive an explicit Top change", () => {
  const rows = Array.from({ length: 300 }, (_, index) => ({ gid: String(index), rank: index + 1 }));
  const choices = new Map([["0", false], ["299", true]]);
  const top = selectTop(rows, 75, choices);
  assert.equal(top.size, 75);
  assert.ok(top.has("74") && top.has("299") && !top.has("0"));
  assert.equal(selectTop(rows, 10, choices).size, 10);
  const next = salesTargets(rows, selectTop(rows, 260, choices), (gid) => gid !== "1" && gid !== "60");
  assert.equal(next.ids.length, 258);
  assert.equal(next.ids[0], "2");
  assert.equal(next.blocked, 2);
  assert.equal(next.remaining, 0);
});

test("exports unique source ASINs in 500 code groups, zero is not missing", () => {
  const entries = Array.from({ length: 501 }, (_, i) => ({ asin: "B" + String(i).padStart(9, "0"), units: i ? null : 0 }));
  const rows = [{ entries }, { entries: entries.slice(0, 3) }];
  assert.deepEqual(asinGroups(rows, false).map((part) => part.length), [500, 1]);
  assert.equal(asinGroups(rows, true)[0].length, 500);
});

test("restrict analysis to visible verified Amazon drafts and explicit selection", () => {
  const rows = ["amazon:1", "etsy:2", "amazon:3", "amazon:4"].map((source, i) => ({ source, gid: String(i) }));
  const scope = summarizeSalesScope(rows, ["0", "1", "2", "hidden"], (gid) => gid !== "2");
  assert.deepEqual(scope.filtered, ["0", "3"]);
  assert.deepEqual(scope.selection, ["0"]);
  assert.equal(scope.defaultMode, "selection");
});

test("the sales action follows the current selection across pages, including after reopening", () => {
  const rows = Array.from({ length: 86 }, (_, i) => ({ gid: String(i), source: "amazon:" + i }));
  const targets = (checked: string[]) => {
    const scope = summarizeSalesScope(rows, checked, () => true);
    return scope[scope.defaultMode];
  };
  assert.equal(targets([]).length, 86);
  assert.deepEqual(targets(["0", "85"]), ["0", "85"]);
  assert.deepEqual(targets(["4"]), ["4"]);
  assert.equal(targets([]).length, 86);
});

test("Etsy, unverified or filtered-out selections never expand to every Amazon draft", () => {
  const rows = [{ gid: "a", source: "amazon:1" }, { gid: "e", source: "etsy:2" }, { gid: "b", source: "amazon:3" }];
  for (const checked of [["e"], ["b"], ["b", "e"], ["hidden"]]) {
    const scope = summarizeSalesScope(rows, checked, (gid) => gid !== "b");
    assert.deepEqual(scope.filtered, ["a"]);
    assert.deepEqual(scope[scope.defaultMode], []);
  }
});

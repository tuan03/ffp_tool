import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";

const base = process.env.FFP_DISCOVERY_UI_TEST_URL;

test("discovery submits only the requested CLI and search intent", {skip: !base, timeout: 60000}, async () => {
  assert.ok(base && ["127.0.0.1", "localhost"].includes(new URL(base).hostname));
  const browser = await chromium.launch({headless: true, channel: process.env.FFP_CRAWLER_UI_BROWSER_CHANNEL || undefined});
  try {
    const page = await browser.newPage();
    let submitted: unknown;
    const models = {codex: ["model-a", "model-b"], agy: ["gemini-high", "gemini-low"]};
    const caps = {codex: {"model-a": {levels: ["low", "high"], default: "high"}, "model-b": {levels: ["medium"], default: "medium"}},
      agy: {"gemini-high": {levels: ["high"], default: "high"}, "gemini-low": {levels: ["low"], default: "low"}}};
    await page.route("**/api/v1/asin-discovery/**", async route => {
      if (route.request().method() === "POST") {
        submitted = route.request().postDataJSON();
        return route.fulfill({json: {id: "new"}});
      }
      return route.fulfill({json: {niche: "rug", agents: {Windows: models}, efforts: {Windows: caps}, runs: [], run: null, rows: []}});
    });
    await page.route("**/api/v1/operator/security", route => route.fulfill({json: {authRequired: false, authProtocol: 1}}));
    await page.goto(base + "/amazon-crawler", {waitUntil: "domcontentloaded"});
    await page.getByRole("button", {name: /Tìm ASIN tự động/}).click();
    assert.equal(await page.getByRole("combobox", {name: /^Model/}).count(), 0);
    assert.equal(await page.getByRole("combobox", {name: /^Mức suy luận/}).count(), 0);
    await page.getByLabel("Từ khóa muốn tìm", {exact: true}).fill("leather handbag christmas");
    await page.getByLabel("Số ASIN muốn tìm", {exact: true}).fill("5");
    await page.getByRole("combobox", {name: "Công cụ phân tích"}).selectOption("agy");
    await Promise.all([page.waitForResponse(r => r.request().method() === "POST" && r.url().includes("/asin-discovery/")),
      page.getByRole("button", {name: "Bắt đầu tìm", exact: true}).click()]);
    assert.deepEqual(submitted, {runner: "agy", keyword: "leather handbag christmas", target: 5});
  } finally { await browser.close(); }
});

test("crawler discovery keeps existing matches available and exports only selected missing ASINs", {skip: !base, timeout: 60000}, async () => {
  assert.ok(base && ["127.0.0.1", "localhost"].includes(new URL(base).hostname));
  const browser = await chromium.launch({headless: true, channel: process.env.FFP_CRAWLER_UI_BROWSER_CHANNEL || undefined});
  try {
    const page = await browser.newPage({permissions: ["clipboard-read", "clipboard-write"]});
    const rows = [
      {asin: "B000000001", title: "Fishing Rug", fit: "match", status: "missing", decision: "", shopify: null},
      {asin: "B000000003", title: "Fishing calendar", fit: "reject", status: "unknown", decision: "", shopify: null},
      {asin: "B000000002", title: "Fishing Mat", fit: "match", status: "existing", decision: "", shopify: {
        title: "Shopify mat", status: "DRAFT", adminUrl: "https://example.myshopify.com/admin/products/1"}},
    ].map(row => ({...row, collection: "Fishing", keywords: ["fish rug"], history: [], image: ""}));
    const actions: string[] = [];
    let deleted = false;
    await page.route("**/api/v1/asin-discovery/**", async route => {
      if (route.request().method() === "POST") {
        const action: unknown = route.request().postDataJSON()?.action;
        if (action === "remove_results") {
          const ids: string[] = route.request().postDataJSON().asins;
          for (const id of ids) rows.splice(rows.findIndex(r => r.asin === id), 1);
        }
        if (action === "delete_run") deleted = true;
        if (action === "select" || action === "exported") {
          actions.push(action);
          rows[0].decision = action === "select" ? "selected" : action;
        }
        return route.fulfill({json: {id: "job"}});
      }
      if (deleted) return route.fulfill({json: {niche: "rug", agents: {}, runs: [], run: null, rows: []}});
      return route.fulfill({json: {niche: "rug", agents: {Windows: {codex: ["model"]}},
        runs: [{id: "job", created: 1, request: "Fishing"}],
        run: {id: "job", screening: true, agent: "Windows", status: "done", runner: "codex", model: "model", niche: "rug",
          request: "Fishing", pages: 1, page: 1, index: 1, queries: ["fish rug"], collections: ["Fishing"], reason: ""}, rows}});
    });
    await page.route("**/api/v1/operator/security", route => route.fulfill({json: {authRequired: false, authProtocol: 1}}));
    await page.goto(base + "/amazon-crawler", {waitUntil: "domcontentloaded"});
    await page.getByRole("button", {name: /Tìm ASIN tự động/}).click();
    await page.getByRole("button", {name: "Không phù hợp (1)", exact: true}).click();
    await page.getByText("Fishing calendar", {exact: true}).waitFor();
    assert.equal(await page.getByRole("button", {name: "Chọn tất cả", exact: true}).count(), 0);
    await page.getByRole("button", {name: "Đã có trên Shopify (1)", exact: true}).click();
    assert.equal(await page.getByRole("link", {name: /Shopify mat/}).getAttribute("href"), rows.find(row => row.status === "existing")?.shopify?.adminUrl);
    await page.getByRole("button", {name: "Phù hợp · Chưa có trên Shopify (1)", exact: true}).click();
    await page.getByRole("button", {name: "Chọn tất cả", exact: true}).click();
    await page.getByRole("button", {name: "Sao chép (1)", exact: true}).click();
    await page.getByText("Đã xuất 1 ASIN.", {exact: true}).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "B000000001");
    assert.deepEqual(actions, ["select", "exported"]);
    await page.reload();
    await page.getByRole("button", {name: /Tìm ASIN tự động/}).click();
    await page.getByText("Đã từng xuất", {exact: true}).waitFor();
    const remove = page.getByRole("button", {name: "Xóa ASIN B000000001", exact: true});
    page.once("dialog", d => d.dismiss());
    await remove.click();
    assert.ok(await remove.isVisible());
    page.once("dialog", d => d.accept());
    await remove.click();
    await remove.waitFor({state: "detached"});
    page.once("dialog", d => d.accept());
    await page.getByRole("button", {name: "Xóa lượt tìm", exact: true}).click();
    await page.getByText("Đã xóa lượt tìm.", {exact: true}).waitFor();
    await page.reload();
    await page.getByRole("button", {name: /Tìm ASIN tự động/}).click();
    await page.getByLabel("Từ khóa muốn tìm").waitFor();
    assert.equal(await page.getByRole("button", {name: "Xóa lượt tìm", exact: true}).count(), 0);
  } finally { await browser.close(); }
});

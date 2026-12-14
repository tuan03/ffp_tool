import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";

const base = process.env.FFP_DISCOVERY_UI_TEST_URL;

test("discovery shows the selected machine's CLI and submits only its ID with the search intent", {skip: !base, timeout: 60000}, async () => {
  assert.ok(base && ["127.0.0.1", "localhost"].includes(new URL(base).hostname));
  const browser = await chromium.launch({headless: true, channel: process.env.FFP_CRAWLER_UI_BROWSER_CHANNEL || undefined});
  try {
    const page = await browser.newPage();
    let submitted: unknown;
    const machines = [
      {id: "a", name: "Windows A", runner: "codex", model: "local-a", effort: "low", reason: ""},
      {id: "b", name: "Windows B", runner: "agy", model: "local-b", etsyDiscovery: true, effort: "high", reason: ""},
    ];
    await page.route("**/api/v1/asin-discovery/**", async route => {
      if (route.request().method() === "POST") {
        submitted = route.request().postDataJSON();
        return route.fulfill({json: {id: "new"}});
      }
      return route.fulfill({json: {niche: "rug", agents: {}, machines, runs: [], run: null, rows: []}});
    });
    await page.route("**/api/v1/operator/security", route => route.fulfill({json: {authRequired: false, authProtocol: 1}}));
    await page.goto(base + "/amazon-crawler", {waitUntil: "domcontentloaded"});
    await page.getByRole("button", {name: /Tìm sản phẩm tự động/}).click();
    assert.equal(await page.getByRole("combobox", {name: /^Model/}).count(), 0);
    assert.equal(await page.getByRole("combobox", {name: /^Mức suy luận/}).count(), 0);
    assert.equal(await page.getByRole("combobox", {name: "Công cụ phân tích"}).count(), 0);
    const picker = page.getByRole("combobox", {name: "Máy xử lý", exact: true});
    await picker.selectOption("b");
    await page.getByText("AGY · local-b · high", {exact: true}).waitFor();
    await page.getByLabel("Từ khóa muốn tìm", {exact: true}).fill("leather handbag christmas");
    await page.getByLabel("Số ASIN muốn tìm", {exact: true}).fill("5");
    await Promise.all([page.waitForResponse(r => r.request().method() === "POST" && r.url().includes("/asin-discovery/")),
      page.getByRole("button", {name: "Bắt đầu tìm", exact: true}).click()]);
    assert.deepEqual(submitted, {agent: "b", sourcePlatform: "amazon", mode: "keyword_only", keyword: "leather handbag christmas", target: 5});
    await page.getByLabel("Nguồn tìm kiếm").selectOption("etsy");
    await picker.selectOption("b");
    await page.getByLabel("Từ khóa muốn tìm", {exact: true}).fill("custom leather handbag");
    await page.getByLabel("Số Listing ID muốn tìm", {exact: true}).fill("10");
    await Promise.all([page.waitForResponse(r => r.request().method() === "POST" && r.url().includes("/asin-discovery/")),
      page.getByRole("button", {name: "Bắt đầu tìm", exact: true}).click()]);
    assert.deepEqual(submitted, {agent: "b", sourcePlatform: "etsy", mode: "keyword_expand", keyword: "custom leather handbag", target: 10, maxSearchPages: 3});
    machines.pop();
    await page.reload();
    await page.getByRole("button", {name: /Tìm sản phẩm tự động/}).click();
    await page.getByText(/Máy bạn chọn đã ngắt kết nối/).waitFor();
    await page.getByLabel("Từ khóa muốn tìm", {exact: true}).fill("winter rugs");
    const start = page.getByRole("button", {name: "Bắt đầu tìm", exact: true});
    assert.equal(await start.isDisabled(), true);
    await picker.selectOption("a");
    assert.equal(await start.isEnabled(), true);
    machines[0].reason = "Máy đang xử lý một lô khác.";
    await page.reload();
    await page.getByRole("button", {name: /Tìm sản phẩm tự động/}).click();
    await page.getByText("Máy đang xử lý một lô khác.", {exact: true}).waitFor();
    await page.getByLabel("Từ khóa muốn tìm", {exact: true}).fill("winter rugs");
    assert.equal(await start.isDisabled(), true);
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
      {asin: "B000000004", title: "Fishing review rug", fit: "review", status: "missing", decision: "", shopify: null},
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
        if (action === "approve_review") {
          const ids: string[] = route.request().postDataJSON().asins;
          for (const row of rows) {
            if (ids.includes(row.asin) && row.fit === "review") row.fit = "match";
          }
        }
        if (action === "delete_run") deleted = true;
        if (action === "select" || action === "exported") {
          actions.push(action);
          const ids: string[] = route.request().postDataJSON().asins;
          for (const row of rows) {
            if (ids.includes(row.asin)) row.decision = action === "select" ? "selected" : action;
          }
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
    await page.getByRole("button", {name: /Tìm sản phẩm tự động/}).click();
    await page.getByRole("button", {name: "Không phù hợp (1)", exact: true}).click();
    await page.getByRole("link", {name: "B000000003 ↗", exact: true}).waitFor();
    assert.equal(await page.getByRole("button", {name: "Chọn tất cả", exact: true}).count(), 0);
    await page.getByRole("button", {name: "Đã có trên Shopify (1)", exact: true}).click();
    await page.getByRole("link", {name: "B000000002 ↗", exact: true}).waitFor();
    await page.getByRole("button", {name: "Cần xem lại (1)", exact: true}).click();
    await page.getByRole("button", {name: "Chuyển B000000004 sang Phù hợp", exact: true}).click();
    await page.getByRole("button", {name: "Phù hợp · Chưa có trên Shopify (2)", exact: true}).waitFor();
    await page.getByRole("button", {name: "Phù hợp · Chưa có trên Shopify (2)", exact: true}).click();
    await page.getByRole("button", {name: "Chọn ảnh B000000001", exact: true}).click();
    await page.getByRole("button", {name: "Sao chép (1)", exact: true}).click();
    await page.getByText("Đã xuất 1 ASIN.", {exact: true}).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "B000000001");
    assert.deepEqual(actions, ["select", "exported"]);
    const remove = page.getByRole("button", {name: "Xóa ASIN B000000001", exact: true});
    let unexpectedDialog = false;
    const onDialog = (d: { dismiss(): Promise<void> }) => { unexpectedDialog = true; void d.dismiss(); };
    page.on("dialog", onDialog);
    await remove.click();
    await remove.waitFor({state: "detached"});
    page.off("dialog", onDialog);
    assert.equal(unexpectedDialog, false);
    page.once("dialog", d => d.accept());
    await page.getByRole("button", {name: "Xóa lượt tìm", exact: true}).click();
    await page.getByText("Đã xóa lượt tìm.", {exact: true}).waitFor();
    await page.reload();
    await page.getByRole("button", {name: /Tìm sản phẩm tự động/}).click();
    await page.getByLabel("Từ khóa muốn tìm").waitFor();
    assert.equal(await page.getByRole("button", {name: "Xóa lượt tìm", exact: true}).count(), 0);
  } finally { await browser.close(); }
});

test("resuming a saved search names the destination and sends the operator's selected machine", {skip: !base, timeout: 60000}, async () => {
  assert.ok(base && ["127.0.0.1", "localhost"].includes(new URL(base).hostname));
  const browser = await chromium.launch({headless: true, channel: process.env.FFP_CRAWLER_UI_BROWSER_CHANNEL || undefined});
  try {
    const page = await browser.newPage();
    let command: unknown;
    const machines = ["one", "two"].map(id => ({id, name: "Windows " + id, runner: "codex", model: "local", effort: null, reason: ""}));
    const run = {id: "saved", agent: "one", agentName: "Windows one", runner: "codex", model: "local", status: "paused",
      niche: "", request: "winter rugs", reason: "", pages: 1, page: 2, index: 0, queries: ["winter rugs"], collections: []};
    await page.route("**/api/v1/asin-discovery/**", route => {
      if (route.request().method() === "POST") {
        command = route.request().postDataJSON();
        assert.ok(route.request().url().endsWith("/saved"));
        return route.fulfill({json: {id: "saved"}});
      }
      return route.fulfill({json: {niche: "", agents: {}, machines, runs: [{...run, created: 1}], run, rows: []}});
    });
    await page.route("**/api/v1/operator/security", route => route.fulfill({json: {authRequired: false, authProtocol: 1}}));
    await page.goto(base + "/amazon-crawler", {waitUntil: "domcontentloaded"});
    await page.getByRole("button", {name: /Tìm sản phẩm tự động/}).click();
    await page.getByRole("combobox", {name: "Máy xử lý", exact: true}).selectOption("two");
    assert.equal(command, undefined);
    await Promise.all([page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/saved")),
      page.getByRole("button", {name: "Tiếp tục trên Windows two"}).click()]);
    assert.deepEqual(command, {action: "resume", asins: [], agent: "two"});
  } finally { await browser.close(); }
});

test("Etsy discovery transfers only eligible listing IDs and leaves the Amazon input intact", {skip: !base, timeout: 30000}, async () => {
  assert.ok(base && ["127.0.0.1", "localhost"].includes(new URL(base).hostname));
  const browser = await chromium.launch({headless: true, channel: process.env.FFP_CRAWLER_UI_BROWSER_CHANNEL || undefined});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    await page.route("**/api/v1/operator/security", route => route.fulfill({json: {authRequired: false, authProtocol: 1}}));
    await page.route("**/api/v1/asin-discovery/**", route => {
      if (!route.request().url().includes("sourcePlatform=etsy")) {
        return route.fulfill({json: {niche: "bag", agents: {}, runs: [], run: null, rows: []}});
      }
      const row = {asin: "12345678", listingId: "12345678", title: "Blue custom leather handbag", personalizable: true,
        image: "", priceUsd: 27.99, collection: "Blue bags", reason: "Matches the selected design",
        fit: "match", decision: "selected", keywords: ["bag"], history: [], status: "missing"};
      return route.fulfill({json: {
        niche: "bag", agents: {}, runs: [{id: "job", created: 1, request: "bag"}],
        run: {id: "job", screening: true, agent: "Windows", status: "done", runner: "codex", model: "model", niche: "bag",
          request: "bag", pages: 1, page: 1, index: 1, queries: ["bag"], collections: [], reason: ""},
        rows: [row, {...row, asin: "12345679", listingId: "12345679", status: "existing", activity: "processing"}],
      }});
    });
    await page.goto(base + "/amazon-crawler", {waitUntil: "domcontentloaded"});
    const amazon = page.getByLabel("Amazon URLs hoặc ASIN, mỗi dòng một giá trị");
    await amazon.fill("B0MOCK1234");
    await page.getByRole("button", {name: /Tìm sản phẩm tự động/}).click();
    await page.getByLabel("Nguồn tìm kiếm").selectOption("etsy");
    await page.getByRole("button", {name: "Đã có trên Shopify hoặc FFP (1)"}).waitFor();
    const card = page.getByRole("listitem").filter({has: page.getByRole("checkbox", {name: "Chọn 12345678"})});
    const details = await card.getAttribute("title");
    assert.doesNotMatch(await card.innerText(), /custom leather|27\.99|cá nhân hóa|Blue bags|Matches the selected/);
    for (const detail of ["Blue custom leather handbag", "$27.99", "Có cá nhân hóa", "Blue bags", "Matches the selected design"]) {
      assert.ok(details?.includes(detail));
    }
    assert.equal(await card.getByRole("link").getAttribute("href"), "https://www.etsy.com/listing/12345678");
    await page.getByRole("button", {name: "Chuyển sang cào (1)"}).click();
    assert.equal(await page.getByLabel("URL Etsy hoặc listing ID, mỗi dòng một giá trị").inputValue(), "12345678");
    await page.getByLabel("Nguồn cào", {exact: true}).selectOption("amazon");
    assert.equal(await amazon.inputValue(), "B0MOCK1234");
  } finally { await browser.close(); }
});

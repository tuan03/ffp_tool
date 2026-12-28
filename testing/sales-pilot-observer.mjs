// Test the browser-side reader against local markup. Block every external request.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

const extension = new URL("../browser-extension/amazon-sales/", import.meta.url);

test("only the target child in a visible Xray table supplies sales", async () => {
  const browser = await chromium.launch({
    executablePath: process.env.FFP_TEST_CHROMIUM || undefined,
    headless: true,
  });
  try {
    const page = await browser.newPage();
    const url = "https://www.amazon.com/dp/B000000001";
    await page.route("**/*", route => route.request().url() === url ?
      route.fulfill({ contentType: "text/html", body:
        '<input id="ASIN" value="B000000001"><div id="h10-xray"><div></div></div>' }) : route.abort());
    await page.goto(url);
    await page.addScriptTag({ content: await readFile(new URL("observe.js", extension), "utf8") });
    const sample = await page.evaluate(() => {
      const root = document.querySelector("#h10-xray div").attachShadow({mode:"open"});
      root.innerHTML = '<div data-field-name="s">ASIN Sales</div>' +
        '<div data-field-name="p">Parent Level Sales</div>' +
        '<div data-testid="table-row"><a href="/dp/B000000002">Ad</a><div data-testid="table-cell-s">111</div></div>' +
        '<div data-testid="table-row"><a href="/dp/B000000001">Design</a>' +
        '<div data-testid="table-cell-s">0</div><div data-testid="table-cell-p">333</div>' +
        '<div data-testid="table-row"><a href="/dp/B000000004">Nested</a><div data-testid="table-cell-s">42</div></div></div>' +
        '<div data-testid="table-row" hidden><a href="/dp/B000000001">Hidden</a><div data-testid="table-cell-s">888</div></div>';
      return observeProduct("B000000001");
    });
    assert.deepEqual(sample.rows, [{asin: "B000000001", "ASIN Sales":"0", "Parent Level Sales":"333"}]);
    assert.deepEqual(await page.evaluate(() => observeProduct("B000000002")), {asin:"B000000001"});
    await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<input id="continueCheck">'));
    assert.deepEqual(await page.evaluate(() => observeProduct("B000000001")), {error:"USER_CHECK"});
  } finally {
    await browser.close();
  }
});

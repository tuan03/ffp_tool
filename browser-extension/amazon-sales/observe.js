// Runs only in the Amazon tab created for the current assignment. Never read
// cookies, extension internals or unrelated products from the comparison table.
function observeProduct(expected) {
  if (location.origin !== "https://www.amazon.com") return { error: "OTHER_ASIN" };
  if (document.querySelector("#captchacharacters, #continueCheck, form[action*='validateCaptcha']")) {
    return { error: "USER_CHECK" };
  }
  if (location.pathname.startsWith("/ap/")) return { error: "AUTH_REQUIRED" };
  const asin = document.querySelector("input#ASIN")?.value;
  if (asin !== expected) return { asin };
  const visible = (node) => node?.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden";
  const widget = document.getElementById("h10-product-score");
  const xray = document.getElementById("h10-xray");
  const root = xray?.firstElementChild?.shadowRoot || xray?.shadowRoot || xray;
  const summary = visible(widget) ? widget.innerText.slice(0, 1500) : "";
  const rows = [];
  const columns = new Map();
  for (const cell of root?.querySelectorAll("[data-field-name]") ?? []) {
    if (!visible(cell)) continue;
    const name = cell.dataset.fieldName;
    const title = cell.innerText.trim().replace(/\s+/g, " ");
    if (!/^(?:asin|child asin|parent)\b/i.test(title) || title.length > 60) continue;
    if (!columns.has(name)) columns.set(name, title);
    else if (columns.get(name) !== title) columns.set(name, "");
  }
  for (const row of root?.querySelectorAll('[data-testid="table-row"]') ?? []) {
    if (!visible(row)) continue;
    const codes = new Set();
    for (const link of row.querySelectorAll("a[href]")) {
      if (link.closest('[data-testid="table-row"]') !== row) continue;
      const url = new URL(link.href, location.href);
      const child = url.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/|$)/)?.[1];
      if (child && url.hostname === "www.amazon.com") codes.add(child);
    }
    const reading = { asin };
    for (const cell of row.querySelectorAll('[data-testid^="table-cell-"]')) {
      if (!visible(cell) || cell.closest('[data-testid="table-row"]') !== row) continue;
      const label = columns.get(cell.dataset.testid.slice("table-cell-".length));
      const value = cell.innerText.trim();
      if (!label || value.length > 45) continue;
      if (/^(?:child )?asin$/i.test(label)) {
        if (/^[A-Z0-9]{10}$/.test(value)) codes.add(value);
      } else if (/sales|revenue/i.test(label)) reading[label] = value;
    }
    if (codes.size === 1 && codes.has(asin)) rows.push(reading);
  }
  return { asin, summary, rows, xray: Boolean(root), columns: [...columns.values()].slice(0, 30) };
}

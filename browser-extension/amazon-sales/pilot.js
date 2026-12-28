const state = document.querySelector("#state");
const note = document.querySelector("#note");
const progress = document.querySelector("progress");
const table = document.querySelector("tbody");
const stop = document.querySelector("#stop");
const check = document.querySelector("#check");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const labels = {
  OK: "Đủ số liệu", NO_CHILD_SALES: "Thiếu số bán riêng", OTHER_ASIN: "Amazon đổi mẫu",
  CHROME_CLOSED: "Tab đã đóng", TIMEOUT: "Hết thời gian", NO_EXTENSION: "Chưa thấy Helium 10",
  USER_CHECK: "Amazon cần xác minh", AUTH_REQUIRED: "Cần đăng nhập",
};
let current;
let owned;

async function cleanTab() {
  const tab = owned;
  owned = undefined;
  if (!tab) return;
  try {
    const info = await chrome.tabs.get(tab.id);
    if (info.url?.startsWith(tab.prefix) && !info.pendingUrl) await chrome.tabs.remove(tab.id);
  } catch { /* The user closed this tab. */ }
}

async function inspect(asin, port) {
  const prefix = "https://www.amazon.com/dp/" + asin;
  const { id } = await chrome.tabs.create({ active: false, url: prefix + "?th=1&psc=1" });
  owned = { id, prefix };
  let latest;
  let firstSummary;
  const deadline = Date.now() + 30000;
  while (current === port && Date.now() < deadline) {
    await pause(750);
    if (current !== port) return;
    let tab;
    try { tab = await chrome.tabs.get(id); }
    catch { return { error: "CHROME_CLOSED" }; }
    if (tab.status === "loading" && !tab.url) continue;
    if (!tab.url?.startsWith("https://www.amazon.com/")) return { error: "CHROME_CLOSED" };
    try {
      // Amazon's media can keep the document loading long after the widget is visible.
      const response = await Promise.race([
        chrome.scripting.executeScript({
          target: { tabId: id }, func: observeProduct, args: [asin], injectImmediately: true,
        }),
        pause(Math.max(1, deadline - Date.now())),
      ]);
      if (!response) break;
      const [{ result }] = response;
      if (result?.error) return result;
      if (result?.asin && result.asin !== asin && tab.status === "complete") return result;
      if (result?.asin !== asin) continue;
      latest = result;
      if (result.rows.some((row) => Object.entries(row).some(([k, v]) =>
        /^(?:child )?asin (?:level )?sales(?: \(30d\))?$/i.test(k) && /^[0-9.,]+$/.test(v)))) return result;
      if (result.summary.includes("Unit Sales") || result.xray) {
        firstSummary ??= Date.now();
        if (Date.now() - firstSummary > 4500) return result;
      }
    } catch { /* Amazon can replace a document during navigation. */ }
  }
  if (!latest) return { error: "TIMEOUT" };
  return latest.summary || latest.xray ? latest : { error: "NO_EXTENSION" };
}

function display({ asin, metrics, status }) {
  const row = table.insertRow();
  if (status === "OK") row.className = "ok";
  const usd = (n) => n == null ? "—" : "$" + n.toLocaleString("en-US");
  const reference = metrics.summaryUnits == null ? "—" : metrics.summaryUnits + " · " + usd(metrics.summaryRevenue);
  for (const text of [asin, metrics.units ?? "—", usd(metrics.revenue), reference, labels[status]]) {
    row.insertCell().textContent = String(text);
  }
  progress.value = table.rows.length;
}

function finish(message) {
  state.textContent = message;
  stop.disabled = true;
  check.hidden = false;
  stop.hidden = true;
  current?.disconnect();
  current = undefined;
}

function start() {
  if (current) return;
  const port = chrome.runtime.connectNative("com.ffp.amazon_sales_pilot");
  current = port;
  check.hidden = true;
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (port === current) {
      finish("Mất kết nối. Hãy kiểm tra chương trình thử nghiệm FFP trên Windows.");
      void cleanTab();
    }
  });
  let ids = [];
  let verified = 0;
  port.onMessage.addListener(async (message) => {
    if (port !== current) return;
    if (message.type === "idle") return finish("Không có lô thử đang chờ trên máy này.");
    if (message.type === "error") return finish("Không đọc được lô thử. Hãy kiểm tra lại trên Windows.");
    if (message.type === "batch") {
      ids = message.samples;
      if (!ids.length || ids.length > 10 || ids.some((v) => !/^[A-Z0-9]{10}$/.test(v))) return finish("Lô ASIN không hợp lệ.");
      table.replaceChildren();
      progress.max = ids.length;
      progress.value = 0;
      stop.disabled = false;
      stop.hidden = false;
      note.textContent = "Giữ trang này mở trong lúc chạy. Bạn có thể chuyển sang tab khác.";
    } else if (message.type === "row") {
      display(message.row);
      if (message.row.status === "OK") verified++;
      if (message.status !== "running") {
        note.textContent = message.status === "paused" ? "Hãy kiểm tra tab Amazon trước khi chạy lại." : "";
        return finish((message.status === "paused" ? "Đã dừng" : "Đã kiểm tra") + " " +
          progress.value + "/" + ids.length + " ASIN · " + verified + " mẫu có số bán riêng.");
      }
    } else return;
    const index = progress.value;
    state.textContent = "Đang kiểm tra " + ids[index] + " · " + (index + 1) + "/" + ids.length;
    try {
      const sample = await inspect(ids[index], port);
      if (port !== current) return;
      if (!["USER_CHECK", "AUTH_REQUIRED"].includes(sample?.error)) await cleanTab();
      else owned = undefined;
      if (port === current) port.postMessage({ index, sample });
    } catch {
      if (port === current) {
        finish("Không thể kiểm tra tab Amazon trên profile này.");
        await cleanTab();
      }
    }
  });
  port.postMessage({ type: "ready" });
}

stop.onclick = async () => {
  current?.postMessage({ type: "stop" });
  finish("Đã dừng lô.");
  await cleanTab();
};
check.onclick = start;
start();

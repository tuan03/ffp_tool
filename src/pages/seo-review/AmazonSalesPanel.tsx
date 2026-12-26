import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { createAmazonSalesClient } from "../../modules/amazon-crawler";
import { AppIcon } from "../../shared/components/AppIcon";

import type { SalesHistory, SalesRun, SalesSummary } from "../../modules/amazon-crawler";

import { matchesSalesFilters, proposedCount, salesTargets, selectTop } from "./amazon-sales";
import type { SalesCard, SalesMode, SalesScope } from "./amazon-sales";
import { SalesLedger } from "./SalesLedger";
import { SalesExport, SalesImport } from "./SalesReportTools";
import { SyncDatePicker } from "./SyncDatePicker";
import type { SyncDateFilter } from "./sync-date";

const base = "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-3 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45";
const button = base + " border border-slate-200 bg-white text-slate-700 hover:border-blue-400 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100";
const primary = base + " bg-blue-600 text-white hover:bg-blue-700";
const analyze = base + " bg-[#6043a3] text-white hover:bg-[#50358f] dark:bg-[#7455ba]";
const input = "h-9 min-w-0 rounded-lg border border-slate-200 bg-white px-3 text-sm focus:border-blue-500 dark:border-slate-600 dark:bg-slate-900";
const panel = "rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900";
const muted = "text-xs leading-5 text-slate-600 dark:text-slate-300";
const noThresholds = { units: "", revenue: "", rating: "", trend: "" };
const thresholdFields = [
  ["units", "Số bán tối thiểu"],
  ["revenue", "Doanh thu tối thiểu (USD)"],
  ["rating", "Số sao tối thiểu mỗi ASIN"],
  ["trend", "Thay đổi tối thiểu (%)"],
] as const;
const formatDate = (iso: string) => new Date(iso).toLocaleString("vi-VN", { dateStyle: "short", timeStyle: "short" });

export type SalesView = "background" | "results" | "history" | SalesMode;

interface Props {
  store: string;
  request: (path: string, body?: unknown) => Promise<unknown>;
  view: SalesView;
  onViewChange: (view: SalesView) => void;
  cards: ReadonlyMap<string, SalesCard>;
  scope: SalesScope;
  filters: Omit<SalesSummary["scope"], "mode">;
  syncFilter: SyncDateFilter;
  onSyncFilter: (filter: SyncDateFilter) => void;
  blocked: boolean;
  agentPicker: ReactNode;
  canAssign: boolean;
  onAssign: (gids: string[]) => void;
  onPublish: (gids: string[], onPublished: (published: string[]) => void) => void;
  onInspect: (gid: string) => void;
  onBack: (showFilters: boolean) => void;
}

export function AmazonSalesPanel({
  store, request, view, onViewChange, cards, scope, filters, syncFilter, onSyncFilter,
  blocked, agentPicker, canAssign, onAssign, onPublish, onInspect, onBack,
}: Props): React.JSX.Element | null {
  const [run, setRun] = useState<SalesRun>();
  const client = createAmazonSalesClient(store, request);
  const [history, setHistory] = useState<SalesHistory>();
  const [thresholds, setThresholds] = useState(noThresholds);
  const creating = view !== "results";
  const mode = view === "selection" || view === "filtered" ? view : scope.defaultMode;
  const [dialog, setDialog] = useState<"export" | "import">();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const [note, setNote] = useState("");
  const [percent, setPercent] = useState("25");
  const [tab, setTab] = useState("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [selection, setSelection] = useState(new Set<string>());
  const [manual, setManual] = useState(new Map<string, boolean>());
  const lock = useRef(false);

  // The history shortcut stays available even when there are no Drafts left to analyse.
  useEffect(() => {
    if (view !== "history") return;
    let cancelled = false;
    async function loadHistory() {
      setPending(true);
      try {
        const firstPage = await createAmazonSalesClient(store, request).history(0);
        if (!cancelled) setHistory(firstPage);
      } catch {
        if (!cancelled) setFailure("Không đọc được lịch sử phân tích. Hãy thử lại.");
      } finally {
        if (!cancelled) setPending(false);
      }
    }
    void loadHistory();
    return () => { cancelled = true; };
  }, [view, store, request]);

  if (view === "background") return null;

  function handleBack(showFilters: boolean) {
    setHistory(undefined);
    setFailure("");
    setNote("");
    onBack(showFilters);
  }

  async function execute(operation: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    setFailure("");
    setNote("");
    try {
      await operation();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Không đọc được kết quả phân tích. Hãy thử lại.");
    } finally {
      lock.current = false;
      setPending(false);
    }
  }

  function openRun(next: SalesRun) {
    setSelection(new Set());
    setManual(new Map());
    setRun(next);
    onViewChange("results");
    setTab("all");
    setQuery("");
    setPage(1);
    setHistory(undefined);
    setPercent("25");
    setThresholds(noThresholds);
  }

  function create(reuse?: string) {
    void execute(async () => {
      const next = await client.create({ gids: scope[mode], scope: { ...filters, mode }, reuse });
      openRun(next);
      setNote([
        reuse && "Đã dùng lại số liệu gần đây cho các ASIN trùng khớp.",
        next.excluded ? "Đã loại " + next.excluded + " sản phẩm không còn là Draft Amazon." : "",
      ].filter(Boolean).join(" "));
    });
  }

  function listHistory(extend: boolean) {
    void execute(async () => {
      const previous = extend ? history?.runs ?? [] : [];
      const next = await client.history(previous.length);
      setHistory({ runs: [...previous, ...next.runs], more: next.more });
    });
  }

  function toggle(ids: string[], checked: boolean) {
    const choices = new Map(manual);
    const next = new Set(selection);
    for (const id of ids) {
      choices.set(id, checked);
      if (checked) next.add(id);
      else next.delete(id);
    }
    setManual(choices);
    setSelection(next);
  }

  const valid = /^(?:[1-9]\d?|100)$/.test(percent);
  const invalidDates = Boolean(filters.since && filters.until && filters.since > filters.until);
  const canCreate = !blocked && !pending && !invalidDates && scope[mode].length > 0 && scope[mode].length <= 5000;
  const top = run && valid ? proposedCount(run.total, run.covered, Number(percent)) : 0;
  const activeRows = run?.rows ?? [];
  const boundary = activeRows[top - 1];
  const tied = boundary && activeRows[top]?.units === boundary.units;
  const tiedByRevenue = tied && activeRows.every((row) => row.units !== boundary.units || row.revenue !== null) &&
    boundary.revenue !== activeRows[top].revenue;
  const ready = (gid: string) => Boolean(cards.get(gid)?.ready);
  const proposed = [...selectTop(activeRows, top, manual)].filter(ready);
  const lockedTop = activeRows.slice(0, top).filter((row) => !ready(row.gid)).length;
  const targets = salesTargets(activeRows, selection, ready);
  const chosen = activeRows.filter((row) => selection.has(row.gid) && ready(row.gid));
  const warnings = chosen.filter((row) => cards.get(row.gid)?.state !== "passed").length;
  const totals = [
    ["all", "Tổng mẫu", activeRows.length],
    ["top", "Top đề xuất", top],
    ["other", "Ngoài Top", (run?.covered ?? 0) - top],
    ["missing", "Thiếu dữ liệu", activeRows.length - (run?.covered ?? 0)],
  ] as const;
  const text = query.trim().toLowerCase();
  const rows = activeRows.filter((row) => {
    if (!matchesSalesFilters(row, thresholds)) return false;
    if (tab === "chosen") return selection.has(row.gid);
    if (tab === "missing") return row.rank == null;
    if (tab === "other") return row.rank != null && row.rank > top;
    return tab === "all" || (row.rank != null && row.rank <= top);
  }).filter((row) => !text || [row.title, row.source, cards.get(row.gid)?.title, ...row.entries.map((e) => e.asin)]
    .join(" ").toLowerCase().includes(text));

  return (
    <section aria-label="Phân tích bán chạy Amazon" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button className={button} type="button" onClick={() => handleBack(false)} disabled={pending}>
            <AppIcon name="chevron" className="size-4 rotate-180" />Kiểm duyệt Draft
          </button>
          <h2 className="text-lg font-semibold tracking-tight">Phân tích bán chạy</h2>
          <span className={muted}>Amazon US · {store}</span>
        </div>
        <div className="flex gap-2">
          <button className={button} type="button" onClick={() => history ? setHistory(undefined) : listHistory(false)} disabled={pending}>
            <AppIcon name="clock" className="size-4" />Lịch sử
          </button>
          {run && <button className={button} type="button" disabled={pending}
            onClick={() => { onViewChange(creating ? "results" : scope.defaultMode); setFailure(""); setNote(""); }}>
            {creating ? "Về kết quả" : "Tạo lô mới"}
          </button>}
        </div>
      </div>
      {pending && <p role="status" className={muted}>Đang mở lô và kiểm tra dữ liệu…</p>}
      {failure && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{failure}</p>}
      {note && <p role="status" className="text-sm text-blue-700 dark:text-blue-300">{note}</p>}
      {history && <div className={panel + " max-h-72 space-y-2 overflow-y-auto"}>
        {!history.runs.length && <p>Store này chưa có lô phân tích.</p>}
        {history.runs.map((past) => (
          <div key={past.id} className="flex flex-wrap items-center gap-2">
            <button type="button" className="flex grow flex-wrap items-center justify-between gap-2 rounded-lg px-2 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800"
              disabled={pending} onClick={() => void execute(async () => { openRun(await client.details(past.id)); })}>
              <strong>{formatDate(past.created)} · {past.total} mẫu</strong>
              <span className={muted}>{past.asOf ? (past.source === "xray" ? "Xray" : "Black Box") + " · " + past.asOf : "Chưa nhập báo cáo"} · {past.covered}/{past.total} đủ số liệu</span>
            </button>
            {creating && past.reusable && <button type="button" className={button} disabled={!canCreate} onClick={() => create(past.id)}>
              Dùng số liệu cho {scope[mode].length} mẫu mới
            </button>}
          </div>
        ))}
        {history.more && <button type="button" className={button} onClick={() => listHistory(true)} disabled={pending}>Xem thêm</button>}
      </div>}
      {creating || !run ? (
        <div className={panel + " grid gap-6 p-5 lg:grid-cols-[1.2fr_1fr]"}>
          <div className="space-y-4">
            <div>
              <h3 className="text-base font-semibold">Chọn Draft để so sánh</h3>
              <p className={muted}>Áp dụng cho tất cả các trang khớp bộ lọc. Mỗi màu hay thiết kế đã tách là một mẫu.</p>
            </div>
            <SyncDatePicker filter={syncFilter} onChange={onSyncFilter} disabled={pending} />
            {(["filtered", "selection"] as const).map((choice) => (
              <label key={choice} className={"flex min-h-14 items-center gap-3 rounded-lg border px-4 " +
                (mode === choice ? "border-blue-500 bg-blue-50/60 dark:bg-blue-950/40" : "border-slate-200 dark:border-slate-700")}>
                <input type="radio" name="analysis-scope" disabled={pending} checked={mode === choice} onChange={() => onViewChange(choice)} />
                <span className="grow">{choice === "selection" ? "Chỉ các mẫu đã tích trong bộ lọc" : "Draft Amazon theo bộ lọc hiện tại"}</span>
                <strong className="tabular-nums">{scope[choice].length}</strong>
              </label>
            ))}
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" className={analyze} disabled={!canCreate}
                onClick={() => create()}>Phân tích {scope[mode].length} mẫu</button>
              <button type="button" className="text-sm font-medium text-blue-700 dark:text-blue-300" disabled={pending} onClick={() => handleBack(true)}>Đổi bộ lọc</button>
            </div>
            {scope[mode].length > 5000 && <p role="alert">Mỗi lô tối đa 5.000 mẫu. Hãy thu hẹp khoảng ngày sync lên Shopify.</p>}
            {!blocked && !invalidDates && !scope[mode].length && <p className={muted}>Chưa có mẫu trong lựa chọn này. Hãy đổi ngày hoặc chọn lại Draft Amazon.</p>}
            {blocked && <p className={muted}>Cần xác minh trạng thái Draft trên Shopify trước khi tạo lô.</p>}
          </div>
          <div className="space-y-3 rounded-lg bg-slate-50 p-5 leading-6 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
            <h3 className="font-semibold">Lấy số liệu từ Helium 10</h3>
            <p>Sau khi tạo lô, bấm <strong>Xuất ASIN</strong> để mở từng nhóm trên Amazon. Chạy Xray trên Chrome rồi xuất tất cả biến thể.</p>
            <p>Nếu có Black Box, bạn có thể tra cứu theo nhóm 500 ASIN trong mục Product Identifiers.</p>
            <p className={muted}>Nhập các file vào cùng lô, hoặc mở Lịch sử để dùng lại báo cáo trong 24 giờ. Chỉ khi bạn xác nhận đăng bán, FFP mới cập nhật Shopify.</p>
          </div>
        </div>
      ) : (
        <>
          <div className={panel + " space-y-4"}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-semibold">Lô {formatDate(run.created)} · {run.total} mẫu</h3>
                <p className={muted}>{run.imported
                  ? (run.source === "xray" ? "Xray" : "Black Box") + " · 30 ngày đến " + run.asOf + " · Cập nhật " + formatDate(run.imported)
                  : "Chưa có báo cáo. Nhập file Xray hoặc Black Box để xếp hạng."}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                {run.imported && valid && <a className={button} download
                  href={client.rankingLink(run.id, Number(percent))}>
                  Tải bảng xếp hạng
                </a>}
                <button type="button" className={button} onClick={() => setDialog("export")}><AppIcon name="download" className="size-4" />Xuất ASIN</button>
                <button type="button" className={primary} onClick={() => setDialog("import")} disabled={pending}>
                  <AppIcon name="upload" className="size-4" />{run.imported ? "Nhập bổ sung" : "Nhập báo cáo"}
                </button>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
              {totals.map(([key, label, total]) => (
                <button key={key} type="button" aria-pressed={tab === key} onClick={() => { setTab(key); setPage(1); }}
                  className={"flex flex-wrap items-center justify-between gap-1 rounded-lg border px-3 py-2 text-left text-sm " +
                    (tab === key ? "border-blue-500 bg-blue-50/70 dark:bg-blue-950/40" : "border-slate-200 hover:border-blue-300 dark:border-slate-700")}>
                  <span>{label}</span><strong className={"text-xl tabular-nums " + (key === "top" ? "text-blue-600 dark:text-blue-300" : "")}>{total}</strong>
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 font-semibold">Top</span>
                {[10, 25, 50].map((p) => <button key={p} type="button" aria-pressed={percent === String(p)}
                  className={percent === String(p) ? primary : button} onClick={() => { setPercent(String(p)); setPage(1); }}>{p}%</button>)}
                <label className="flex items-center gap-1"><input type="number" className={input + " w-[4.5rem]"} min={1} max={100}
                  aria-label="Tỷ lệ Top tùy chỉnh" value={percent} onChange={(event) => { setPercent(event.target.value); setPage(1); }} />%</label>
                <button type="button" className={button} disabled={!top || blocked || !proposed.length}
                  onClick={() => setSelection(new Set(proposed))}>Chọn Top {valid ? percent + "%" : ""}</button>
              </div>
              <input type="search" aria-label="Tìm trong lô" placeholder="Tìm tên, ASIN…" className={input + " w-full sm:w-64"}
                value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} />
            </div>
            {run.imported && <details className={muted}>
              <summary className="cursor-pointer py-2 font-medium sm:py-1">Lọc theo số liệu {Object.values(thresholds).some(Boolean) && "· " + rows.length + " mẫu khớp"}</summary>
              <div className="mt-2 grid items-end gap-2 sm:grid-cols-2 xl:grid-cols-[repeat(4,1fr)_auto]">
                {thresholdFields.map(([key, label]) => <label key={key} className="grid gap-1">
                  {label}
                  <input type="number" step="any" min={key === "trend" ? undefined : 0} max={key === "rating" ? 5 : undefined}
                    value={thresholds[key]} placeholder="Tất cả" className={input}
                    onChange={(event) => { setThresholds({ ...thresholds, [key]: event.target.value }); setPage(1); }} />
                </label>)}
                <button type="button" className={button} onClick={() => { setThresholds(noThresholds); setPage(1); }}>Xóa bộ lọc</button>
              </div>
            </details>}
            <p className={muted}>
              {valid ? run.covered + "/" + run.total + " mẫu đủ số liệu (" + Math.round(100 * run.covered / run.total) + "%). " : "Nhập tỷ lệ nguyên từ 1 đến 100%. "}
              {run.imported && run.covered < run.total && "Hạng tạm tính. "}
              {!blocked && lockedTop > 0 && lockedTop + " mẫu Top đã ra khỏi Draft hoặc tạm khóa. "}
              {run.imported && !run.covered && "Chưa đủ số bán riêng để chọn Top. Bạn vẫn có thể tích từng mẫu. "}
              {tied && "Hai mẫu ở ngưỡng Top cùng bán " + boundary.units + " đơn vị. Phân hạng theo " + (tiedByRevenue ? "doanh thu. " : "mã Shopify. ")}
              {manual.size ? "Chọn Top giữ những thay đổi thủ công. Bỏ chọn tất cả để đặt lại." : "Chọn Top áp dụng cho toàn lô, kể cả các trang khác."}
            </p>
          </div>
          <div className={panel + " sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 py-3 shadow-sm"}>
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" aria-pressed={tab === "chosen"} className="min-h-9 font-semibold text-blue-700 dark:text-blue-300"
                onClick={() => { setTab(tab === "chosen" ? "all" : "chosen"); setPage(1); setQuery(""); setThresholds(noThresholds); }}>
                {tab === "chosen" ? "Xem toàn lô" : "Đã chọn"} ({selection.size})
              </button>
              {!!warnings && <span className="text-xs text-amber-700 dark:text-amber-400">{warnings} chưa đạt hoặc chưa duyệt</span>}
              {!!targets.blocked && <span className={muted}>{targets.blocked} tạm khóa</span>}
              {(selection.size > 0 || manual.size > 0) && <button type="button" className={muted + " min-h-9 underline"}
                onClick={() => { setSelection(new Set()); setManual(new Map()); setTab("all"); setPage(1); }}>Bỏ chọn tất cả</button>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {agentPicker}
              <button type="button" className={base + " border border-blue-200 text-blue-700 hover:bg-blue-50 dark:border-blue-800 dark:text-blue-300 dark:hover:bg-blue-950"} disabled={blocked || !canAssign || !chosen.length}
                onClick={() => onAssign(chosen.map((row) => row.gid))}>Duyệt AI ({chosen.length})</button>
              <button type="button" className={base + " border border-emerald-200 text-emerald-800 hover:bg-emerald-50 dark:border-emerald-900 dark:text-emerald-300 dark:hover:bg-emerald-950"} disabled={blocked || !targets.ids.length}
                onClick={() => onPublish(targets.ids, (published) => toggle(published, false))}>
                Đăng bán {targets.ids.length}{targets.remaining ? "/" + chosen.length : ""} mẫu
              </button>
            </div>
            {targets.remaining > 0 && <p className={muted}>Mỗi lần xác nhận tối đa 200 mẫu theo thứ hạng. {targets.remaining} mẫu còn lại sẽ giữ lựa chọn.</p>}
          </div>
          <SalesLedger key={run.id} rows={rows} cards={cards} selection={selection} top={top} imported={!!run.imported}
            page={page} onPage={setPage} onToggle={toggle} onInspect={onInspect} />
          {dialog === "export" && <SalesExport run={run} client={client} onClose={() => setDialog(undefined)} />}
          {dialog === "import" && <SalesImport run={run} client={client} onClose={() => setDialog(undefined)}
            onSaved={(next) => {
              setRun(next);
              setThresholds(noThresholds);
              setHistory(undefined);
              setDialog(undefined);
              setTab("all");
              setQuery("");
              setPage(1);
              setFailure("");
              setNote("Khớp " + next.matched + " ASIN · Cập nhật " + next.changed + " · Ngoài lô " + next.ignored + ". " +
                (selection.size ? "Đã giữ lựa chọn trước khi nhập." : ""));
            }} />}
        </>
      )}
    </section>
  );
}

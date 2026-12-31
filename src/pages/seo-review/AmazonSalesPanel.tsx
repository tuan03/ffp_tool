import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { createAmazonSalesClient } from "../../modules/amazon-crawler";
import { AppIcon } from "../../shared/components/AppIcon";
import { notifyUser } from "../../shared/utils";

import type { SalesHistory, SalesMachine, SalesRun, SalesSummary } from "../../modules/amazon-crawler";

import { matchesSalesFilters, proposedCount, salesTargets, selectTop, shouldRefreshSalesMachines } from "./amazon-sales";
import type { SalesCard, SalesMode, SalesScope } from "./amazon-sales";
import { RankedSelection } from "./RankedSelection";
import { useSalesSelection } from "./useSalesSelection";
import { CopyProductId } from "./CopyProductId";
import { SalesLedger } from "./SalesLedger";
import { SalesExport, SalesImport } from "./SalesReportTools";
import { SyncDatePicker } from "./SyncDatePicker";
import type { SyncDateFilter } from "./sync-date";
import { XrayProgress } from "./XrayProgress";

const base = "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-3 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45";
const button = base + " border border-slate-200 bg-white text-slate-700 hover:border-blue-400 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100";
const primary = base + " bg-blue-600 text-white hover:bg-blue-700";
const analyze = base + " bg-[#6043a3] text-white hover:bg-[#50358f] dark:bg-[#7455ba]";
const input = "h-9 min-w-0 rounded-lg border border-slate-200 bg-white px-3 text-sm focus:border-blue-500 dark:border-slate-600 dark:bg-slate-900";
const panel = "rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900";
const muted = "text-xs leading-5 text-slate-600 dark:text-slate-300";
const noThresholds = { units: "", revenue: "", trend: "" };
const thresholdFields = [
  ["units", "Số bán tối thiểu"],
  ["revenue", "Doanh thu tối thiểu (USD)"],
  ["trend", "Thay đổi tối thiểu (%)"],
] as const;
const formatDate = (iso: string) => new Date(iso).toLocaleString("vi-VN", { dateStyle: "short", timeStyle: "short" });

export type SalesView = "background" | "results" | "history" | SalesMode;

export interface SalesPanelProps {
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
}: SalesPanelProps): React.JSX.Element | null {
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
  const { selection, setSelection, manual, setManual, restore, change } =
    useSalesSelection(store + ":amazon", run?.id);
  const lock = useRef(false);
  const [machines, setMachines] = useState<SalesMachine[]>();
  const [machineError, setMachineError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [destination, setDestination] = useState("");
  const [pollFailed, setPollFailed] = useState(false);
  const job = run?.collection;
  const running = job?.status === "running";
  const completed = job?.completed;
  const visible = view !== "background";
  const runId = run?.id;
  const revision = useRef(0);
  const waitingCaptcha = running && Boolean(job?.waitingCaptcha);
  const challenge = waitingCaptcha ? runId + "/" + completed : "";
  const lastNotice = useRef("");

  useEffect(() => {
    if (lastNotice.current === challenge) return;
    lastNotice.current = challenge;
    if (challenge) notifyUser({
      title: "Xray cần xác minh Amazon",
      message: "Mở tab Amazon trên " + job?.name + " và xác minh trong 3 phút để Xray tự tiếp tục.",
      type: "warning",
      sound: "alert",
      url: "/seo-review",
    });
  }, [challenge, job?.name]);

  const machineKey = destination || (job && !creating ? job.agent + "/" + job.profile : "");
  useEffect(() => {
    if (!visible || (running && !creating) || view === "history") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    setMachines(undefined);
    setMachineError(false);
    async function loadMachines() {
      try {
        const online = await createAmazonSalesClient(store, request).machines();
        if (cancelled) return;
        setMachines(online);
        setMachineError(false);
        if (!shouldRefreshSalesMachines(online, machineKey)) return;
      } catch {
        if (!cancelled) { setMachines([]); setMachineError(true); }
      }
      if (!cancelled) timer = setTimeout(loadMachines, 5000);
    }
    void loadMachines();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [store, request, visible, refresh, running, creating, machineKey, view]);

  useEffect(() => {
    setPollFailed(false);
    if (!running || !runId || pending) return;
    const id = runId;
    const version = revision.current;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const sales = createAmazonSalesClient(store, request);
        const progress = await sales.progress(id);
        if (cancelled || version !== revision.current) return;
        if (progress.status !== "running" || progress.completed !== completed || Boolean(progress.waitingCaptcha) !== waitingCaptcha) {
          const next = await sales.details(id);
          if (cancelled || version !== revision.current) return;
          setRun(next);
        }
        setPollFailed(false);
      } catch {
        if (!cancelled && version === revision.current) setPollFailed(true);
      }
      if (!cancelled) timer = setTimeout(poll, 4000);
    }
    timer = setTimeout(poll, 2500);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [runId, store, request, running, pending, completed, waitingCaptcha]);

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
    revision.current += 1;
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
    restore(next.id);
    setRun(next);
    onViewChange("results");
    setTab("all");
    setQuery("");
    setPage(1);
    setHistory(undefined);
    setPercent("25");
    setThresholds(noThresholds);
  }

  const choices = (machines ?? []).flatMap((machine) => machine.profiles.map((profile) => ({
    key: machine.agent + "/" + profile.id, agent: machine.agent, profile: profile.id,
    label: machine.name + " · " + profile.name, ready: machine.ready && !machine.busy,
  })));
  const targetKey = machineKey || (choices.length === 1 ? choices[0].key : "");
  const target = choices.find((choice) => choice.key === targetKey);
  const picker = (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Máy và profile Chrome" className={input + " max-w-full flex-1"} disabled={pending || !choices.length}
          value={target?.key ?? ""} onChange={(event) => setDestination(event.target.value)}>
          <option disabled value="">{!machines ? "Đang tìm máy…" : choices.length ? "Chọn máy và profile Chrome" : "Chưa có máy bật Xray"}</option>
          {choices.map((choice) => <option key={choice.key} value={choice.key} disabled={!choice.ready}>
            {choice.label}{!choice.ready && " · Chưa sẵn sàng"}
          </option>)}
        </select>
        <button type="button" className={button + " size-9 shrink-0 px-0"} aria-label="Tải lại máy" title="Tải lại máy"
          disabled={pending || !machines} onClick={() => setRefresh((n) => n + 1)}><AppIcon name="refresh" className="size-4 shrink-0" /></button>
      </div>
      {machineError ? <p role="alert" className={muted}>Chưa tải được danh sách máy. Kiểm tra kết nối server.</p> :
        machines && !choices.length && <p className={muted}>Trên Windows Agent có quyền SEO, vào Cấu hình CLI → Helium 10, chọn profile Chrome rồi lưu.</p>}
    </div>
  );

  async function collect(batch: SalesRun, action: "start" | "resume" | "pause" | "retry") {
    if (action !== "pause" && !target?.ready) return;
    const next = await client.collect(batch.id, action === "pause" ? { action } :
      { action, agent: target?.agent ?? "", profile: target?.profile ?? "" });
    setRun(next);
    setHistory(undefined);
    setPage(1);
    setTab("all");
  }

  function create(reuse?: string, automatic = false) {
    void execute(async () => {
      const next = await client.create({ gids: scope[mode], scope: { ...filters, mode }, reuse });
      openRun(next);
      if (automatic) await collect(next, "start");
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
          <span className={muted}>Amazon US · 30 ngày</span>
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
              <strong>{formatDate(past.created)} · {past.total} mẫu
                {past.collectionStatus === "running" && " · Đang chạy Xray"}
                {past.collectionStatus === "paused" && " · Đã tạm dừng"}
              </strong>
              <span className={muted}>{past.asOf ? (past.source === "xray" ? "Xray" : "Black Box") + " · " + past.asOf : "Chưa có số bán"} · {past.covered}/{past.total} đủ số liệu</span>
            </button>
            {creating && past.reusable && <button type="button" className={button} disabled={!canCreate} onClick={() => create(past.id)}>
              Dùng số liệu cho {scope[mode].length} mẫu mới
            </button>}
          </div>
        ))}
        {history.more && <button type="button" className={button} onClick={() => listHistory(true)} disabled={pending}>Xem thêm</button>}
      </div>}
      {creating || !run ? (
        <div className={panel + " space-y-4"}>
          <div className="flex flex-wrap items-start gap-4">
            <fieldset className="min-w-0 flex-1 basis-64 space-y-1.5" disabled={pending}>
              <legend className="text-sm font-medium">Draft Amazon</legend>
              <div className="flex rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
                {(["selection", "filtered"] as const).map((choice) => (
                  <label key={choice} className="relative flex min-h-7 min-w-0 flex-1 cursor-pointer items-center justify-center">
                    <input type="radio" name="analysis-scope" className="peer sr-only"
                      checked={mode === choice} onChange={() => onViewChange(choice)} />
                    <span className="w-full rounded-md px-1 py-1 text-center text-sm text-slate-600 peer-checked:bg-white peer-checked:font-semibold peer-checked:text-slate-950 peer-checked:shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-violet-500 dark:text-slate-300 dark:peer-checked:bg-slate-700 dark:peer-checked:text-white">
                      {choice === "selection" ? "Đã chọn" : "Theo bộ lọc"} ({scope[choice].length})
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="min-w-0 flex-1 basis-64 space-y-1.5">
              <h3 className="text-sm font-medium">Máy chạy Xray</h3>
              {picker}
            </div>
            <div className="flex flex-wrap gap-2 lg:pt-[26px]">
              <button type="button" className={analyze} disabled={!canCreate || !target?.ready}
                onClick={() => create(undefined, true)}>Phân tích {scope[mode].length} mẫu</button>
              <button type="button" className={button} disabled={!canCreate} onClick={() => create()}>Nhập file</button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-slate-100 pt-3 dark:border-slate-700">
            <SyncDatePicker filter={syncFilter} onChange={onSyncFilter} disabled={pending} />
            <button type="button" className="text-xs font-medium text-blue-700 hover:underline dark:text-blue-300" disabled={pending} onClick={() => handleBack(true)}>Đổi bộ lọc</button>
            <p className={muted + " ml-auto"}>Giữ máy mở khóa và để trống chuột. Có thể dùng lượt Xray.</p>
          </div>
          {scope[mode].length > 5000 && <p role="alert">Mỗi lô tối đa 5.000 mẫu. Hãy thu hẹp khoảng ngày sync lên Shopify.</p>}
          {!blocked && !invalidDates && !scope[mode].length && <p className={muted}>Chưa có mẫu trong lựa chọn này. Hãy đổi ngày hoặc chọn lại Draft Amazon.</p>}
          {blocked && <p className={muted}>Cần xác minh trạng thái Draft trên Shopify trước khi tạo lô.</p>}
        </div>
      ) : (
        <>
          <div className={panel + " space-y-4"}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-semibold">Lô {formatDate(run.created)} · {run.total} mẫu</h3>
                <p className={muted}>{run.imported
                  ? (run.source === "xray" ? "Xray" : "Black Box") + " · 30 ngày đến " + run.asOf + " · Cập nhật " + formatDate(run.imported)
                  : job ? "Chưa nhận được số bán riêng cho các mẫu trong lô." : "Chọn máy chạy Xray hoặc nhập báo cáo Xray, Black Box."}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                {run.imported && valid && <a className={button} download
                  href={client.rankingLink(run.id, Number(percent))}>
                  Tải bảng xếp hạng
                </a>}
                <button type="button" className={button} onClick={() => setDialog("export")}><AppIcon name="download" className="size-4" />Xuất ASIN</button>
                <button type="button" className={button} onClick={() => setDialog("import")} disabled={pending || running}>
                  <AppIcon name="upload" className="size-4" />{run.imported ? "Nhập bổ sung" : "Nhập báo cáo"}
                </button>
              </div>
            </div>
            {(job || (run.source !== "black_box" && run.covered < run.total)) && (
              <div className="flex flex-wrap items-center gap-3 rounded-lg bg-slate-50 p-3 dark:bg-slate-800">
                {job && <XrayProgress job={job} />}
                {pollFailed && <p role="alert" className={muted}>Mất kết nối. Đang tải lại tiến độ…</p>}
                {running ? <button type="button" className={button} disabled={pending}
                  onClick={() => void execute(() => collect(run, "pause"))}>Tạm dừng</button> :
                  run.source !== "black_box" && run.covered < run.total && (
                    run.asOf && run.asOf !== new Date().toISOString().slice(0, 10)
                      ? <p className={muted}>Hãy tạo lô mới để lấy số liệu Xray hôm nay.</p> :
                      <>
                        {picker}
                        <button type="button" className={analyze} disabled={pending || !target?.ready}
                          onClick={() => void execute(() => collect(run, job?.status === "paused" ? "resume" : job ? "retry" : "start"))}>
                          {job?.status === "paused" ? "Tiếp tục" : job ? "Thử lại ASIN thiếu" : "Chạy Xray"}
                        </button>
                      </>
                  )}
              </div>
            )}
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
                <button type="button" className={button} disabled={running || pending || !top || blocked || !proposed.length}
                  onClick={() => setSelection(new Set(proposed))}>Chọn Top {valid ? percent + "%" : ""}</button>
              </div>
              <input type="search" aria-label="Tìm trong lô" placeholder="Tìm tên, ASIN…" className={input + " w-full sm:w-64"}
                value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} />
            </div>
            {run.imported && <details className={muted}>
              <summary className="cursor-pointer py-2 font-medium sm:py-1">Lọc theo số liệu {Object.values(thresholds).some(Boolean) && "· " + rows.length + " mẫu khớp"}</summary>
              <div className="mt-2 grid items-end gap-2 sm:grid-cols-2 xl:grid-cols-[repeat(3,1fr)_auto]">
                {thresholdFields.map(([key, label]) => <label key={key} className="grid gap-1">
                  {label}
                  <input type="number" step="any" min={key === "trend" ? undefined : 0}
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
          <RankedSelection key={run.id} rows={activeRows} filtered={rows} cards={cards} manual={manual} selection={selection}
            disabled={blocked || running || pending} onTop={setSelection} onChange={change} />
          <div className={panel + " sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 py-3 shadow-sm"}>
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" aria-pressed={tab === "chosen"} className="min-h-9 font-semibold text-blue-700 dark:text-blue-300"
                onClick={() => { setTab(tab === "chosen" ? "all" : "chosen"); setPage(1); setQuery(""); setThresholds(noThresholds); }}>
                {tab === "chosen" ? "Xem toàn lô" : "Đã chọn"} ({selection.size})
              </button>
              {selection.size > 0 && <CopyProductId gids={activeRows.filter((row) => selection.has(row.gid)).map((row) => row.gid)} />}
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
                Đăng bán {targets.ids.length} mẫu
              </button>
            </div>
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

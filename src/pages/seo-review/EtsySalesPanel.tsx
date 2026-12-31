import { useEffect, useMemo, useRef, useState } from "react";

import { createEtsySalesClient } from "../../modules/amazon-crawler";
import { notifyUser } from "../../shared/utils";

import type { EtsySalesHistory, EtsySalesRun, SalesMachine } from "../../modules/amazon-crawler";

import { proposedCount, salesTargets, selectTop, shouldRefreshSalesMachines } from "./amazon-sales";
import type { SalesPanelProps } from "./AmazonSalesPanel";
import { RankedSelection } from "./RankedSelection";
import { selectionSpan } from "./draft-selection";
import { useSalesSelection } from "./useSalesSelection";
import { CopyProductId } from "./CopyProductId";
import { SyncDatePicker } from "./SyncDatePicker";

const panel = "rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900";
const control = "rounded-lg border border-slate-200 bg-transparent px-3 py-2 text-sm dark:border-slate-600 dark:bg-slate-900";
const button = control + " font-medium hover:border-blue-400 disabled:opacity-45";
const primary = "rounded-lg bg-[#6043a3] px-4 py-2 font-semibold text-white hover:bg-[#50358f] disabled:opacity-45";
const muted = "text-xs leading-5 text-slate-500 dark:text-slate-400";
const date = (time: string) => new Date(time).toLocaleString("vi-VN");
const messages: Record<string, string> = {
  AUTH_REQUIRED: "Kiểm tra quyền SEO của máy và đăng nhập HeyEtsy.",
  HEYETSY_LIMIT: "Đã hết lượt HeyEtsy. Tiếp tục khi được cấp lại.",
  HEYETSY_MISSING: "Mở Chrome và kiểm tra tiện ích HeyEtsy trên listing Etsy.",
  CHROME_PROFILE: "Mở đúng profile Chrome đã lưu trong Windows Agent.",
  USER_CHECK: "Hoàn tất xác minh Etsy trên máy đã chọn.",
  WINDOW_NOT_ACTIVE: "Agent không còn truy cập được tab Etsy. Mở đúng cửa sổ Chrome rồi bấm Tiếp tục.",
  DISCONNECTED: "Agent mất kết nối. Các listing đã nhận được giữ lại.",
  AGENT_BUSY: "Máy đang bận tác vụ Chrome.",
  TIMEOUT: "HeyEtsy chưa tải xong.",
  NO_DATA: "Chưa đủ dữ liệu xếp hạng.",
};

export function EtsySalesPanel({
  store, request, view, onViewChange, cards, scope, filters, syncFilter, onSyncFilter,
  blocked, agentPicker, canAssign, onAssign, onPublish, onInspect, onBack,
}: SalesPanelProps): React.JSX.Element | null {
  const client = useMemo(() => createEtsySalesClient(request), [request]);
  const [machines, setMachines] = useState<SalesMachine[]>();
  const [destination, setDestination] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [cache, setCache] = useState(true);
  const [run, setRun] = useState<EtsySalesRun>();
  const [history, setHistory] = useState<EtsySalesHistory>();
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [pending, setPending] = useState(false);
  const [percent, setPercent] = useState("25");
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const { selection: selected, setSelection: setSelected, manual, setManual, restore, change } =
    useSalesSelection(store + ":etsy", run?.id);
  const lastNotice = useRef("");
  const anchor = useRef("");
  const lock = useRef(false);
  const job = run?.collection;
  const running = job?.status === "running";
  const visible = view !== "background";
  const runId = run?.id;
  const machineKey = destination || (view === "results" && job ? job.agent + "/" + job.profile : "");
  const challenge = running && job.waitingCaptcha ? runId + "/" + job.completed : "";

  useEffect(() => {
    if (challenge && lastNotice.current !== challenge) {
      notifyUser({ title: "HeyEtsy cần xác minh Etsy", message: "Mở tab Etsy trên " + job?.name +
        " và xác minh trong 3 phút để tiếp tục.", type: "warning", sound: "alert", url: "/seo-review" });
    }
    lastNotice.current = challenge;
  }, [challenge, job?.name]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function loadMachines() {
      try {
        const list = await client.machines();
        if (cancelled) return;
        setMachines(list);
        setConnectionError("");
        if (!shouldRefreshSalesMachines(list, machineKey)) return;
      } catch {
        if (cancelled) return;
        setMachines([]);
        setConnectionError("Không tải được máy HeyEtsy. Đang thử lại…");
      }
      timer = setTimeout(loadMachines, 5000);
    }
    setConnectionError("");
    if (view === "history") {
      setHistory(undefined);
      client.history(offset).then((response) => { if (!cancelled) setHistory(response); })
        .catch(() => { if (!cancelled) setConnectionError("Không tải được lịch sử Etsy."); });
    } else if (!running || view !== "results") {
      setMachines(undefined);
      void loadMachines();
    }
    return () => { cancelled = true; clearTimeout(timer); };
  }, [visible, view, refresh, offset, client, running, machineKey]);

  useEffect(() => {
    if (!running || !runId || pending) return;
    const id = runId;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const progress = await client.progress(id);
        if (stopped) return;
        if (progress.status !== "running" || progress.completed !== job?.completed) {
          const next = await client.details(id);
          if (!stopped) setRun((previous) => ({ ...next, excluded: previous?.excluded }));
        } else if (progress.waitingCaptcha !== job?.waitingCaptcha) {
          setRun((previous) => previous?.id === id ? { ...previous, collection: progress } : previous);
        }
        if (!stopped) setConnectionError("");
      } catch {
        if (!stopped) setConnectionError("Đang kết nối lại để cập nhật tiến độ HeyEtsy…");
      }
      if (!stopped) timer = setTimeout(poll, 3000);
    }
    timer = setTimeout(poll, 1500);
    return () => { stopped = true; clearTimeout(timer); };
  }, [client, runId, running, pending, job?.completed, job?.waitingCaptcha]);

  if (!visible) return null;
  const choices = machines?.flatMap((m) => m.profiles.map((p) => ({
    key: m.agent + "/" + p.id, name: m.name + " · " + p.name, agent: m.agent, profile: p.id,
    disabled: m.busy || !m.ready,
    availability: m.busy ? " · Đang bận" : !m.ready ? " · Chưa sẵn sàng" : "",
  }))) ?? [];
  const machine = machineKey ? choices.find(choice => choice.key === machineKey) : choices.find(choice => !choice.disabled);
  const mode = view === "selection" ? "selection" : "filtered";
  const count = scope[mode].length;
  const ready = (gid: string) => Boolean(cards.get(gid)?.ready);
  const rows = run?.rows ?? [];
  const targets = salesTargets(rows, selected, ready);
  const warnings = targets.ids.filter((gid) => cards.get(gid)?.state !== "passed").length;
  const notices = [
    warnings && warnings + " mẫu chưa đạt kiểm duyệt",
    targets.blocked && targets.blocked + " mẫu không khả dụng",
  ].filter(Boolean);
  const valid = /^(?:[1-9]\d?|100)$/.test(percent);
  const top = run && valid ? proposedCount(run.total, run.covered, Number(percent)) : 0;
  const lockedTop = rows.slice(0, top).filter((row) => !ready(row.gid)).length;
  const matches = rows.filter((row) => {
    if (filter === "chosen" && !selected.has(row.gid)) return false;
    if (filter === "missing" && row.rank !== null) return false;
    if (filter === "top" && (!row.rank || row.rank > top)) return false;
    if (filter === "outside" && (!row.rank || row.rank <= top)) return false;
    return [row.title, row.listingId, cards.get(row.gid)?.title].join(" ").toLowerCase().includes(query.trim().toLowerCase());
  });
  const pages = Math.max(1, Math.ceil(matches.length / 50));
  const current = Math.min(page, pages);
  const shown = matches.slice((current - 1) * 50, current * 50);
  const onPage = shown.map((row) => row.gid).filter(ready);

  function clearSelection() {
    setManual(new Map());
    setSelected(new Set());
  }

  function toggle(gids: string[], checked: boolean) {
    const next = new Set(selected);
    const overrides = new Map(manual);
    for (const gid of gids) {
      overrides.set(gid, checked);
      if (checked) next.add(gid);
      else next.delete(gid);
    }
    setManual(overrides);
    setSelected(next);
  }

  async function execute(action: "start" | "pause" | "resume" | "retry" | "open", id = runId) {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    setError("");
    try {
      if (action === "start" || action === "open") {
        const next = action === "start"
          ? await client.create({ gids: scope[mode], scope: { ...filters, mode } })
          : await client.details(id ?? "");
        restore(next.id);
        anchor.current = "";
        setFilter("all");
        setQuery("");
        setPage(1);
        setRun(next);
        onViewChange("results");
        if (action === "open" || !next.rows.some((row) => row.listingId)) return;
        id = next.id;
      }
      if (!id) return;
      if (action === "pause") setRun(await client.collect(id, { action }));
      else if (machine) {
        const next = await client.collect(id, { action, agent: machine.agent, profile: machine.profile, cache });
        setRun((previous) => ({ ...next, excluded: previous?.id === next.id ? previous.excluded : undefined }));
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Không thể tải lô Etsy.");
      setRefresh((value) => value + 1);
    } finally {
      lock.current = false;
      setPending(false);
    }
  }

  const picker = <div className="flex flex-wrap items-center gap-2">
    <select aria-label="Máy và profile HeyEtsy" className={control + " max-w-full"} value={machine?.key ?? ""}
      onChange={(event) => setDestination(event.target.value)}>
      <option value="">{machines ? "Chọn máy HeyEtsy" : "Đang tải máy…"}</option>
      {choices.map((choice) => <option key={choice.key} value={choice.key} disabled={choice.disabled}>
        {choice.name}{choice.availability}
      </option>)}
    </select>
    <button type="button" className={button} onClick={() => setRefresh(refresh + 1)}>Tải lại máy</button>
    {machines && !choices.length && <p className={muted}>Chọn profile có HeyEtsy trong Windows Agent, lưu cấu hình và kiểm tra quyền SEO.</p>}
  </div>;

  return <div className="space-y-3">
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" disabled={pending} className={button} onClick={() => onBack(false)}>‹ Kiểm duyệt Draft</button>
      <h2 className="text-lg font-semibold">Phân tích bán chạy · Etsy</h2>
      <span className={muted}>{store}</span>
      <button type="button" disabled={pending} className={button + " ml-auto"} onClick={() => {
        setOffset(0); setError(""); onViewChange("history"); setRefresh(refresh + 1);
      }}>Lịch sử Etsy</button>
      {view !== "results" && run && <button type="button" className={button} onClick={() => onViewChange("results")}>Về kết quả</button>}
      {(view === "history" || view === "results") && <button type="button" className={button} disabled={pending}
        onClick={() => { setError(""); onViewChange(scope.defaultMode); }}>Tạo lô mới</button>}
    </div>
    {(error || connectionError) && <p role="alert" className="rounded-lg bg-amber-50 p-3 text-amber-900">{error || connectionError}</p>}
    {view === "history" ? <section className={panel}>
      {!history && !connectionError && <p>Đang tải lịch sử…</p>}
      {history && !history.runs.length && <p>Chưa có lô phân tích Etsy.</p>}
      {history?.runs.map((entry) => <button type="button" key={entry.id} disabled={pending}
        className="flex w-full justify-between gap-3 border-b border-slate-200 py-3 text-left hover:text-blue-600 dark:border-slate-700"
        onClick={() => void execute("open", entry.id)}>
        <span>{date(entry.created)}</span><span>{entry.covered}/{entry.total} mẫu có số liệu ›</span>
      </button>)}
      {history && (offset > 0 || history.more) && <div className="mt-3 flex gap-2">
        <button type="button" className={button} disabled={!offset} onClick={() => setOffset(offset - 50)}>Trang trước</button>
        <button type="button" className={button} disabled={!history.more} onClick={() => setOffset(offset + 50)}>Trang sau</button>
      </div>}
    </section> : view !== "results" ? <section className={panel + " grid gap-6 md:grid-cols-2"}>
      <div className="space-y-3">
        <h3 className="font-semibold">Chọn Draft Etsy</h3>
        <SyncDatePicker filter={syncFilter} onChange={onSyncFilter} disabled={pending} />
        {(["filtered", "selection"] as const).map((key) => <label key={key}
          className={control + " flex cursor-pointer items-center gap-2 " + (mode === key ? "border-blue-500 bg-blue-50/60" : "")}>
          <input type="radio" name="etsy-scope" checked={mode === key} disabled={pending} onChange={() => onViewChange(key)} />
          {key === "filtered" ? "Tất cả Draft Etsy khớp bộ lọc" : "Draft Etsy đã chọn"}<strong className="ml-auto">{scope[key].length}</strong>
        </label>)}
        {count > 5000 && <p role="alert">Mỗi lô tối đa 5.000 mẫu. Hãy thu hẹp bộ lọc.</p>}
      </div>
      <div className="space-y-3 rounded-lg bg-slate-50 p-4 dark:bg-slate-800">
        <h3 className="font-semibold">HeyEtsy · Windows Agent</h3>
        {picker}
        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={cache}
          onChange={(event) => setCache(event.target.checked)} />Dùng lại số liệu trong 1 giờ qua</label>
        <button type="button" className={primary} disabled={!machine || machine.disabled || pending || blocked || !count || count > 5000 ||
          Boolean(filters.since && filters.until && filters.since > filters.until)} onClick={() => void execute("start")}>
          {pending ? "Đang tạo lô…" : "Phân tích " + count + " mẫu"}
        </button>
        <p className={muted}>Giữ Chrome mở và máy không khóa. Agent sẽ mở từng listing và báo khi cần bạn xác minh.</p>
      </div>
    </section> : run && <>
      <section className={panel + " space-y-3"}>
        <div className="flex flex-wrap items-center gap-3">
          <strong>Lô {date(run.created)} · {run.covered}/{run.total} mẫu có số liệu</strong>
          {job && <span role="status">{job.name} · {running ? "Đang đọc" : job.status === "done" ? "Đã xong" : "Tạm dừng"} {job.completed}/{job.total} listing
            {job.cached > 0 && " · Dùng lại " + job.cached}</span>}
          {running && <button type="button" className={button} disabled={pending} onClick={() => void execute("pause")}>Tạm dừng</button>}
          {running && !challenge && <span className={muted}>Giữ tab Etsy đang mở. Nếu chuyển tab, hãy quay lại trong 30 giây để Agent tự tiếp tục.</span>}
          {!running && rows.some((row) => row.listingId && !row.rank) && <>
            {picker}
            <button type="button" className={primary} disabled={pending || !machine || machine.disabled}
              onClick={() => void execute(!job ? "start" : job.status === "paused" ? "resume" : "retry")}>
              {!job ? "Bắt đầu" : job.status === "paused" ? "Tiếp tục" : "Thử lại listing thiếu dữ liệu"}
            </button>
          </>}
        </div>
        {challenge && <p role="alert" className="rounded bg-amber-50 p-3 text-amber-900">Cần xác minh Etsy trên máy {job?.name}. Agent chờ tối đa 3 phút.</p>}
        {run.excluded ? <p className={muted}>{run.excluded} mẫu bị loại khi xác minh Draft Etsy.</p> : null}
        {job?.reason && <p role="alert">{messages[job.reason] ?? "Kiểm tra Windows Agent và Chrome trước khi tiếp tục."}</p>}
        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
          {([["all", "Tổng mẫu", run.total], ["top", "Top đề xuất", top], ["outside", "Ngoài Top", run.covered - top],
            ["missing", "Thiếu dữ liệu", run.total - run.covered]] as const).map(([key, label, amount]) =>
              <button type="button" key={key} aria-pressed={filter === key} onClick={() => { setFilter(key); setPage(1); }}
                className={control + " flex items-center justify-between aria-pressed:border-blue-500 aria-pressed:bg-blue-50 dark:aria-pressed:bg-blue-950"}>
                {label}<strong className="text-lg">{amount}</strong>
              </button>)}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <strong>Top</strong>
          {["10","25","50"].map((value) => <button type="button" key={value} className={button + " aria-pressed:border-blue-600 aria-pressed:bg-blue-600 aria-pressed:text-white"}
            aria-pressed={percent === value} onClick={() => setPercent(value)}>{value}%</button>)}
          <input aria-label="Tỷ lệ Top Etsy" inputMode="numeric" className={control + " w-16"} value={percent}
            onChange={(event) => setPercent(event.target.value)} />%
          <button type="button" className={primary} disabled={!top || running || pending || lockedTop === top}
            onClick={() => setSelected(new Set([...selectTop(rows, top, manual)].filter(ready)))}>Chọn Top {percent}%</button>
          <input aria-label="Tìm mẫu Etsy" placeholder="Tên hoặc listing ID" className={control + " ml-auto max-w-full"} value={query}
            onChange={(event) => { setQuery(event.target.value); setPage(1); }} />
        </div>
        <details className={muted}>
          <summary className="cursor-pointer">
            {rows.filter(row => row.orders24h != null).length} mẫu có số đơn 24h · {rows.filter(row => row.fallbackScore != null).length} mẫu xếp theo điểm dự phòng · Cách tính
          </summary>
          <p className="mt-1">Ưu tiên số đơn 24h đã xác nhận, kể cả 0. Khi bằng nhau, xét đơn trung bình/ngày rồi tổng đơn.</p>
          <p>Nhóm thiếu đơn 24h xếp sau, theo thang 100 điểm. Đơn trung bình/ngày 40%, lượt xem 24h 25%, tỷ lệ chuyển đổi 20%, tổng đơn 10%, yêu thích 5%.</p>
          <p>Mỗi chỉ số tính theo tỷ lệ so với giá trị cao nhất trong nhóm dự phòng của lô. Dấu — là thiếu dữ liệu và không cộng điểm.</p>
        </details>
        {lockedTop > 0 && <p className="text-xs text-amber-700 dark:text-amber-300">
          {lockedTop} mẫu Top chưa thể chọn. Kiểm tra trạng thái Draft trên Shopify và lô đang xử lý.
        </p>}
        {manual.size > 0 && <p className={muted}>Chọn Top giữ các thay đổi thủ công. Bấm Bỏ chọn để đặt lại.</p>}
      </section>
      <RankedSelection key={run.id} rows={rows} filtered={matches} cards={cards} manual={manual} selection={selected}
        disabled={blocked || running || pending} onTop={setSelected} onChange={change} />
      <div className={panel + " sticky top-0 z-10 flex flex-wrap items-center gap-2"}>
        <button type="button" className={button} onClick={() => { setFilter(filter === "chosen" ? "all" : "chosen"); setQuery(""); setPage(1); }}>
          {filter === "chosen" ? "Xem toàn lô" : "Đã chọn"} ({selected.size})</button>
        <button type="button" className={button} onClick={() => { clearSelection(); setFilter("all"); setPage(1); }}>Bỏ chọn</button>
        <div className="ml-auto">{agentPicker}</div>
        <button type="button" className={button + " text-blue-600"} disabled={blocked || !canAssign || !targets.ids.length}
          onClick={() => onAssign(rows.filter((r) => selected.has(r.gid) && ready(r.gid)).map((r) => r.gid))}>
          Duyệt AI ({targets.ids.length})</button>
        <button type="button" className={button + " text-emerald-700 dark:text-emerald-300"} disabled={blocked || !targets.ids.length}
          onClick={() => onPublish(targets.ids, (ids) => toggle(ids, false))}>Đăng bán {targets.ids.length} mẫu</button>
        {notices.length > 0 && <p className="w-full text-xs text-amber-700 dark:text-amber-300">{notices.join(" · ")}</p>}
      </div>
      <div className={panel + " overflow-x-auto"}>
        <table className="w-full min-w-[760px] text-left text-sm tabular-nums">
          <thead><tr className={muted}>
            <th><input type="checkbox" aria-label="Chọn trang" disabled={!onPage.length} checked={!!onPage.length && onPage.every((id) => selected.has(id))}
              onChange={(event) => toggle(onPage, event.target.checked)} /></th>
            <th>Hạng</th><th>Mẫu sản phẩm</th><th>Đơn 24h</th><th title="Đơn trung bình mỗi ngày từ khi tạo listing. Nếu HeyEtsy thiếu số này, FFP tính từ tổng đơn và ngày tạo.">TB/ngày</th><th>Tổng đơn</th><th>Xem 24h</th><th>Kiểm duyệt</th>
          </tr></thead>
          <tbody>{shown.map((row) => {
            const card = cards.get(row.gid);
            const issue = row.listingId && job?.errors[row.listingId];
            return <tr key={row.gid} className="border-t border-slate-100 dark:border-slate-700">
              <td><input type="checkbox" aria-label={"Chọn " + row.title} disabled={!card?.ready && !selected.has(row.gid)} checked={selected.has(row.gid)}
                onChange={event => {
                  const start = (event.nativeEvent as MouseEvent).shiftKey ? anchor.current : "";
                  const checked = event.target.checked;
                  toggle(selectionSpan(matches, start, row.gid, gid => !checked || ready(gid)), checked);
                  anchor.current = row.gid;
                }} /></td>
              <td>{row.rank ?? "—"}
                {row.fallbackScore != null && <div className="whitespace-nowrap text-xs text-violet-700 dark:text-violet-300">
                  {row.fallbackScore.toLocaleString("vi-VN")} điểm
                </div>}
              </td>
              <td className="flex items-center gap-3 py-2 pr-3">
                {card?.image && <img src={card.image} alt="" loading="lazy" className="size-14 rounded object-contain" />}
                <div className="max-w-sm">
                  <button type="button" className="block text-left font-medium hover:underline" disabled={!card}
                    onClick={() => onInspect(row.gid)}>{card?.title ?? row.title}</button>
                  {row.listingId ? <><a href={"https://www.etsy.com/listing/" + row.listingId} target="_blank" rel="noreferrer"
                    className="text-xs text-blue-600 hover:underline">{row.listingId}</a>
                    <CopyProductId listingId={row.listingId} /></> : <span className="text-xs text-amber-700">Thiếu listing ID</span>}
                  {issue && <span className={muted}>{messages[issue] ?? "Thiếu số liệu"}</span>}
                  {row.measured && <details className={muted}>
                    <summary className="cursor-pointer">Số liệu HeyEtsy</summary>
                    <p>Tổng lượt xem {row.totalViews?.toLocaleString("vi-VN") ?? "—"} · Yêu thích {row.favorites ?? "—"}</p>
                    <p>Chuyển đổi {row.conversionRate == null ? "—" : "~" + row.conversionRate + "%"} · Doanh thu {row.revenueUsd == null ? "—" : row.revenueUsd.toLocaleString("vi-VN") + " USD"}</p>
                    <p>Ngày tạo {row.createdOn?.split("-").reverse().join("/") ?? "—"}</p>
                  </details>}
                </div>
              </td>
              <td title={row.measured ? date(row.measured) : undefined}>{row.orders24h ?? "—"}</td>
              <td>{row.daily?.toLocaleString("vi-VN", {maximumFractionDigits: 3}) ?? "—"}</td>
              <td>{row.totalOrders ?? "—"}</td><td>{row.views24h?.toLocaleString("vi-VN") ?? "—"}</td>
              <td>{card?.label ?? "Chưa xác minh"}</td>
            </tr>;
          })}</tbody>
        </table>
        {!shown.length && <p className="p-4 text-center">Không có sản phẩm khớp bộ lọc.</p>}
        <div className="mt-3 flex items-center justify-end gap-2">
          <button type="button" className={button} disabled={current <= 1} onClick={() => setPage(current - 1)}>Trang trước</button>
          {current}/{pages}
          <button type="button" className={button} disabled={current >= pages} onClick={() => setPage(current + 1)}>Trang sau</button>
        </div>
      </div>
    </>}
  </div>;
}

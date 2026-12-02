import { useEffect, useRef, useState } from "react";

import type { ReactNode } from "react";

import { changeCliQueue, describeCliReason, readCliQueue } from "../../cli-queue";
import type { CliQueueSnapshot } from "../../cli-queue";
import { QUEUE_FIELD_CLASS_NAME as field, QUEUE_PRIMARY_BUTTON_CLASS_NAME as primary, QUEUE_SECONDARY_BUTTON_CLASS_NAME as secondary } from "../queue-styles";

export interface CliTarget {
  id: string;
  mode: "waiting" | "attention";
}

const statuses: Record<string, string> = { queued: "Chờ máy nhận", running: "Đang xử lý", paused: "Tạm dừng",
  done: "Hoàn tất", stopped: "Đã kết thúc" };

export function CliQueuePanel({ store, query, selected, selectionCount, mode, isQueueBusy, onClearSelection, onStarted, onProgress, children }: {
  store: string; query: string; selected: readonly CliTarget[]; selectionCount: number; mode: "waiting" | "attention" | null;
  onClearSelection: () => void; isQueueBusy: boolean; onStarted: (ids: readonly string[] | null) => void; onProgress: () => void;
  children: (controls: { startJob: (target: CliTarget) => void; blockedReason: string; currentJobId: string | null }) => ReactNode;
}): React.JSX.Element {
  const key = "ffp.seo-cli." + store;
  const [saved, setSaved] = useState<string[]>(() => {
    try { const preferences: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      return Array.isArray(preferences) ? preferences.filter((v): v is string => typeof v === "string") : [];
    } catch { return []; }
  });
  const [data, setData] = useState<CliQueueSnapshot | null>(null);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const actionPending = useRef(false);
  const [awaitingSnapshot, setAwaitingSnapshot] = useState(false);
  const lastProgress = useRef("");
  const updateQueue = useRef(onProgress);
  updateQueue.current = onProgress;
  const previousRequest = useRef({ signature: "", id: "" });
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read(): Promise<void> {
      try {
        const next = await readCliQueue(store, controller.signal);
        if (controller.signal.aborted) return;
        setData(next);
        setAwaitingSnapshot(false);
        setLoadError("");
        const signature = next.batches.map(b => b.id + b.status + b.outcomes.length).join(",");
        if (lastProgress.current && signature !== lastProgress.current) updateQueue.current();
        lastProgress.current = signature;
      } catch (cause) {
        if (!controller.signal.aborted) setLoadError(cause instanceof Error ? cause.message : "Chưa tải được tiến trình.");
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void read(), 6000);
      }
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [store, revision]);
  const machine = data?.machines.find(m => m.id === saved[0]) ?? data?.machines[0];
  const runners = Object.keys(machine?.models ?? {}).filter(r => machine?.models[r]?.length);
  const runner = runners.includes(saved[1]) ? saved[1] : runners[0] ?? "";
  const models = machine?.models[runner] ?? [];
  const model = models.includes(saved[2]) ? saved[2] : models[0] ?? "";
  const spec = machine?.efforts[runner]?.[model];
  const level = spec?.levels.includes(saved[3]) ? saved[3] : spec?.default ?? "";
  function save(values: string[]): void {
    setSaved(values);
    try { localStorage.setItem(key, JSON.stringify(values)); } catch { /* Preferences are optional. */ }
  }
  async function action(route: string, body: unknown, started?: readonly string[] | null): Promise<void> {
    if (actionPending.current) return;
    actionPending.current = true;
    setBusy(true); setError("");
    try {
      await changeCliQueue(store, route, body);
      previousRequest.current.signature = "";
      setAwaitingSnapshot(true);
      setRevision(r => r + 1);
      if (started !== undefined) onStarted(started);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Chưa thực hiện được lệnh."); }
    finally { actionPending.current = false; setBusy(false); }
  }
  const active = data?.batches.filter(b => !["done", "stopped"].includes(b.status)) ?? [];
  const machineBatch = active.find(batch => batch.agent === machine?.id);
  const currentJobId = machineBatch?.current ?? null;
  const occupiedStore = machine?.busyStore ?? (machineBatch ? store : null);
  const blockedReason = busy || awaitingSnapshot || isQueueBusy ? "Đang cập nhật hàng đợi…"
    : loadError ? "Đang kết nối lại máy xử lý."
    : !data ? "Đang tải danh sách máy…"
    : !machine ? "Chưa có máy CLI kết nối."
    : !machine.enabled ? "Bật quyền SEO cho máy để bắt đầu."
    : !model ? "Máy chưa có model sẵn sàng."
    : occupiedStore ? `Máy ${machine.name} đang có lô SEO${occupiedStore === store ? "" : " tại store " + occupiedStore}. Bạn có thể chọn trước sản phẩm cho lô tiếp theo.`
    : "";
  function start(targets?: readonly CliTarget[]): void {
    if (blockedReason || (targets ? !targets.length : !mode)) return;
    const args = { agent: machine?.id, runner, model, effort: level || null,
      ...(targets ? { mode: "selected", jobs: targets } : { mode, query: query.trim() }) };
    const signature = JSON.stringify(args);
    if (previousRequest.current.signature !== signature) previousRequest.current = { signature, id: crypto.randomUUID() };
    void action("/start", { ...args, requestId: previousRequest.current.id }, targets?.map(target => target.id) ?? null);
  }
  const visible = active.length ? active : data?.batches.slice(0, 1) ?? [];
  return <><section id="cli-queue" aria-label="Xử lý SEO bằng Windows Agent" className="space-y-3 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
    <h2 className="font-semibold">Xử lý SEO bằng Windows Agent</h2>
    <div className="flex flex-wrap items-end gap-3">
      <label>Máy xử lý<select className={field + " block"} value={machine?.id ?? ""} onChange={e => save([e.target.value])}>
        {!machine && <option value="">{data ? "Chưa có máy CLI kết nối" : "Đang tải máy…"}</option>}
        {data?.machines.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
      {machine && <><label>CLI<select className={field + " block"} value={runner} onChange={e => save([machine.id, e.target.value])}>
        {runners.map(r => <option key={r}>{r}</option>)}</select></label>
        <label>Model<select className={field + " block"} value={model} onChange={e => save([machine.id, runner, e.target.value])}>
          {models.map(m => <option key={m}>{m}</option>)}</select></label>
        {spec && <label>Mức suy luận<select className={field + " block"} value={level} onChange={e => save([machine.id, runner, model, e.target.value])}>
          {!spec.default && <option value="">Mặc định</option>}{spec.levels.map(l => <option key={l}>{l}</option>)}</select></label>}
        <button type="button" className={secondary} disabled={busy || Boolean(occupiedStore)} onClick={() => void action(machine.granted ? "/revoke" : "/enable", {agent: machine.id})}>
          {machine.granted ? "Thu hồi quyền SEO" : "Bật SEO cho máy"}</button></>}
      <button type="button" className={selectionCount ? primary : secondary} disabled={Boolean(blockedReason) || !selectionCount || selected.length !== selectionCount}
        onClick={() => start(selected)}>Xử lý đã chọn ({selectionCount})</button>
      {mode && <button type="button" className={selectionCount ? secondary : primary} disabled={Boolean(blockedReason) || selectionCount > 0}
        onClick={() => start()}>{mode === "attention" ? "Thử lại và xử lý tất cả" : "Xử lý tất cả đang chờ"}</button>}
      {selectionCount > 0 && <button type="button" onClick={onClearSelection} className="px-2 py-2 text-sm text-blue-700 underline dark:text-blue-300">Bỏ chọn</button>}
    </div>
    {selectionCount > selected.length && <p className="text-sm">Để chạy CLI, chỉ chọn các dòng dùng Codex MCP.</p>}
    {blockedReason && <p role="status" className="text-sm text-slate-600 dark:text-slate-300">{blockedReason}</p>}
    {!machine && data && <p className="text-sm">Mở Windows Agent 5.3.16 trở lên trên máy đã đăng nhập Codex hoặc AGY.</p>}
    {!selectionCount && query.trim() && mode && <p className="text-sm">Lô sẽ lấy sản phẩm khớp “{query.trim()}” trên mọi trang của store.</p>}
    {(error || loadError) && <p role="alert" className="text-sm text-red-700">{error || loadError}</p>}
    {visible.map(batch => <div key={batch.id} className="flex flex-wrap items-center gap-3 border-t pt-3 text-sm">
      <strong>{batch.pausing ? "Sẽ dừng sau sản phẩm này" : statuses[batch.status] ?? batch.status}</strong>
      <span>{batch.outcomes.filter(o => o.status === "delivered").length}/{batch.total} đã bàn giao</span>
      <span>{batch.outcomes.filter(o => o.status === "failed").length} lỗi · {batch.outcomes.filter(o => o.status === "skipped").length} bỏ qua</span>
      {batch.current && !["stopped","done"].includes(batch.status) && <span>Job {batch.current}</span>}
      {batch.reason && <span role="status">{describeCliReason(batch.reason)}</span>}
      {["queued", "running", "paused"].includes(batch.status) && <button type="button" className={secondary} disabled={busy || batch.pausing} onClick={() => void action("/" + batch.id + (batch.status === "paused" ? "/resume" : "/pause"), {})}>
        {batch.status === "paused" ? "Tiếp tục" : "Dừng sau sản phẩm hiện tại"}</button>}
      {batch.status === "paused" && <button type="button" className={secondary} disabled={busy} onClick={() => void action("/" + batch.id + "/stop", {})}>Kết thúc lô</button>}
      {batch.outcomes.some(o => o.status !== "delivered") && <details className="basis-full"><summary>Chi tiết sản phẩm lỗi hoặc bỏ qua</summary>
        {batch.outcomes.filter(o => o.status !== "delivered").map(o => <p key={o.jobId}>{o.jobId} · {describeCliReason(o.reason)}</p>)}</details>}
    </div>)}
  </section>{children({ startJob: target => start([target]), blockedReason, currentJobId })}</>;
}

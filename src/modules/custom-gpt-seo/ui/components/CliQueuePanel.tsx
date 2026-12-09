import { useEffect, useRef, useState } from "react";

import type { ReactNode } from "react";

import { changeCliQueue, describeCliReason, getCliAssignments, readCliQueue, startCliQueue } from "../../cli-queue";
import type { CliAssignment, CliQueueSnapshot } from "../../cli-queue";
import { QUEUE_FIELD_CLASS_NAME as field, QUEUE_PRIMARY_BUTTON_CLASS_NAME as primary, QUEUE_SECONDARY_BUTTON_CLASS_NAME as secondary } from "../queue-styles";

export interface CliTarget {
  id: string;
  mode: "waiting" | "attention";
}

const statuses: Record<string, string> = { queued: "Chờ máy nhận", running: "Đang xử lý", paused: "Tạm dừng",
  done: "Hoàn tất", stopped: "Đã kết thúc" };

export function CliQueuePanel({ store, query, selected, selectionCount, mode, isQueueBusy, refreshToken = 0, onClearSelection, onStarted, onProgress, onAssignments, children }: {
  store: string; query: string; selected: readonly CliTarget[]; selectionCount: number; mode: "waiting" | "attention" | null;
  onClearSelection: () => void; isQueueBusy: boolean; refreshToken?: number; onStarted: (ids: readonly string[] | null) => void; onProgress: () => void;
  onAssignments: (assignments: ReadonlyMap<string, CliAssignment>) => void;
  children: (controls: { startJob: (target: CliTarget) => void; blockedReason: string; refreshing: boolean; assignedInFilter: number }) => ReactNode;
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
  const [quantity, setQuantity] = useState("30");
  const [receipt, setReceipt] = useState("");
  const search = query.trim();
  const filterKey = JSON.stringify([mode, search]);
  const [loadedFilter, setLoadedFilter] = useState("");
  const actionPending = useRef(false);
  const [awaitingSnapshot, setAwaitingSnapshot] = useState(false);
  const lastProgress = useRef<string | null>(null);
  const updateQueue = useRef(onProgress);
  updateQueue.current = onProgress;
  const previousRequest = useRef({ signature: "", id: "" });
  const channel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    const refresh = () => setRevision(value => value + 1);
    const updates = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("ffp.seo-assignments." + store);
    if (updates) updates.onmessage = refresh;
    channel.current = updates;
    window.addEventListener("focus", refresh);
    return () => { updates?.close(); channel.current = null; window.removeEventListener("focus", refresh); };
  }, [store]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read(): Promise<void> {
      try {
        const next = await readCliQueue(store, mode, search, controller.signal);
        if (controller.signal.aborted) return;
        setData(next);
        setLoadedFilter(filterKey);
        onAssignments(getCliAssignments(next));
        setAwaitingSnapshot(false);
        setLoadError("");
        const signature = next.batches.map(b => b.id + b.status + b.outcomes.length).join(",");
        if (lastProgress.current !== null && signature !== lastProgress.current) updateQueue.current();
        lastProgress.current = signature;
      } catch (cause) {
        if (!controller.signal.aborted) setLoadError(cause instanceof Error ? cause.message : "Chưa tải được tiến trình.");
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void read(), 6000);
      }
    }
    timer = setTimeout(() => void read(), search ? 180 : 0);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [store, revision, refreshToken, mode, search, filterKey, onAssignments]);
  const machine = data?.machines.find(m => m.id === saved[0]) ?? data?.machines[0];
  const lanes = machine?.lanes ?? [];
  const lane = lanes.find(p => p.runner === saved[1]) ?? lanes.find(p => p.runner === machine?.profile?.runner) ?? lanes[0];
  const profile = lane ?? machine?.profile;
  const availability = loadedFilter === filterKey && !loadError && !awaitingSnapshot ? data?.availability : undefined;
  const requested = Number(quantity);
  const validQuantity = Number.isSafeInteger(requested) && requested > 0 && requested <= 2147483647;
  const assignable = availability && validQuantity ? Math.min(requested, availability.available) : 0;
  function save(values: string[]): void {
    setSaved(values);
    try { localStorage.setItem(key, JSON.stringify(values)); } catch { /* Preferences are optional. */ }
  }
  async function action(route: string, body: unknown, started?: readonly string[] | null): Promise<void> {
    if (actionPending.current) return;
    actionPending.current = true;
    setBusy(true); setError(""); setReceipt("");
    try {
      if (route === "/start") {
        const total = await startCliQueue(store, body);
        setReceipt(`Đã giao ${total} sản phẩm cho ${profile?.runner.toUpperCase()} · ${machine?.name}.`);
      } else await changeCliQueue(store, route, body);
      previousRequest.current.signature = "";
      channel.current?.postMessage("refresh");
      if (started !== undefined) onStarted(started);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Chưa thực hiện được lệnh."); }
    finally {
      setAwaitingSnapshot(true);
      setRevision(r => r + 1);
      actionPending.current = false;
      setBusy(false);
    }
  }
  const active = data?.batches.filter(b => !["done", "stopped"].includes(b.status)) ?? [];
  const occupiedStore = lane ? lane.busyStore : machine?.busyStore;
  const blockedReason = busy || awaitingSnapshot || isQueueBusy ? "Đang cập nhật hàng đợi…"
    : loadError ? "Đang kết nối lại máy xử lý."
    : !data ? "Đang tải danh sách máy…"
    : !machine ? "Chưa có máy CLI kết nối."
    : !machine.enabled ? "Bật quyền SEO cho máy để bắt đầu."
    : !profile ? "Cập nhật Windows Agent để cấu hình CLI trên máy."
    : occupiedStore ? `${profile.runner.toUpperCase()} đang có lô SEO tại ${occupiedStore}.`
    : profile.reason ? describeCliReason(profile.reason)
    : "";
  function start(targets?: readonly CliTarget[], limit?: number): void {
    if (blockedReason || (targets ? !targets.length : !mode)) return;
    const args = { agent: machine?.id, ...(lanes.length > 1 && lane ? { runner: lane.runner } : {}),
      ...(targets ? { mode: "selected", jobs: targets } : { mode, query: search, ...(limit === undefined ? {} : { quantity: limit }) }) };
    const signature = JSON.stringify(args);
    if (previousRequest.current.signature !== signature) previousRequest.current = { signature, id: crypto.randomUUID() };
    void action("/start", { ...args, requestId: previousRequest.current.id }, targets?.map(target => target.id) ?? null);
  }
  const visible = [...active];
  for (const batch of data?.batches ?? []) {
    if (batch.agent === machine?.id && !visible.some(b => b.agent === batch.agent && b.runner === batch.runner)) visible.push(batch);
  }
  return <><section id="cli-queue" aria-label="Xử lý SEO bằng Windows Agent" className="space-y-3 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
    <h2 className="font-semibold">Xử lý SEO bằng Windows Agent</h2>
    <div className="flex flex-wrap items-end gap-3">
      <label>Máy xử lý<select className={field + " block"} value={machine?.id ?? ""} onChange={e => save([e.target.value])}>
        {!machine && <option value="">{data ? "Chưa có máy CLI kết nối" : "Đang tải máy…"}</option>}
        {data?.machines.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
      {lanes.length > 1 && machine && <label>CLI xử lý<select className={field + " block"} value={lane?.runner} onChange={e => save([machine.id, e.target.value])}>
        {lanes.map(p => <option key={p.runner} value={p.runner}>{p.runner.toUpperCase()}{p.busyStore ? " · " + p.busyStore : p.reason ? " · chưa sẵn sàng" : " · sẵn sàng"}</option>)}
      </select></label>}
      {machine && <>{profile?.model && <span className="py-2 text-sm">{lanes.length <= 1 && profile.runner.toUpperCase() + " · "}{profile.model}
        {profile.effort && " · " + profile.effort}</span>}
        <button type="button" className={secondary} disabled={busy || Boolean(machine.busyStore)} onClick={() => void action(machine.granted ? "/revoke" : "/enable", {agent: machine.id})}>
          {machine.granted ? "Thu hồi quyền SEO" : "Bật SEO cho máy"}</button></>}
      {mode && !selectionCount && <>
        <label>Số sản phẩm muốn giao<input className={field + " block w-28"} type="number" inputMode="numeric" min="1" step="1"
          value={quantity} onChange={event => setQuantity(event.target.value)} /></label>
        <button type="button" className={primary} disabled={Boolean(blockedReason) || !assignable}
          onClick={() => start(undefined, assignable)}>{mode === "attention" ? "Thử lại và giao" : "Giao"} {assignable || ""} sản phẩm</button>
      </>}
      {selectionCount > 0 && <button type="button" className={primary} disabled={Boolean(blockedReason) || selected.length !== selectionCount}
        onClick={() => start(selected)}>Xử lý đã chọn ({selectionCount})</button>}
      {mode && !selectionCount && <button type="button" className={secondary} disabled={Boolean(blockedReason) || !availability?.available}
        onClick={() => start()}>{mode === "attention" ? "Thử lại và xử lý tất cả" : "Xử lý tất cả đang chờ"}</button>}
      {selectionCount > 0 && <button type="button" onClick={onClearSelection} className="px-2 py-2 text-sm text-blue-700 underline dark:text-blue-300">Bỏ chọn</button>}
    </div>
    {mode && <p className="text-sm text-slate-600 dark:text-slate-300">{availability
      ? <>{availability.total} {mode === "attention" ? "cần xử lý" : "chờ"} · {availability.assigned} đã giao · <strong>{availability.available} có thể giao</strong></>
      : data?.availabilityError && loadedFilter === filterKey ? describeCliReason(data.availabilityError) : "Đang kiểm tra số sản phẩm có thể giao…"}</p>}
    {receipt && <p role="status" className="text-sm font-medium text-emerald-700 dark:text-emerald-300">{receipt}</p>}
    {selectionCount > selected.length && <p className="text-sm">Để chạy CLI, chỉ chọn các dòng dùng Codex MCP.</p>}
    {blockedReason && <p role="status" className="text-sm text-slate-600 dark:text-slate-300">{blockedReason}</p>}
    {!machine && data && <p className="text-sm">Mở Windows Agent 5.3.18 trở lên trên máy đã đăng nhập Codex hoặc AGY.</p>}
    {!selectionCount && query.trim() && mode && <p className="text-sm">Lô sẽ lấy sản phẩm khớp “{query.trim()}” trên mọi trang của store.</p>}
    {(error || loadError) && <p role="alert" className="text-sm text-red-700">{error || loadError}</p>}
    {visible.map(batch => <div key={batch.id} className="flex flex-wrap items-center gap-3 border-t pt-3 text-sm">
      <strong>{batch.pausing ? "Sẽ dừng sau sản phẩm này" : batch.autoResume ? "Chờ tự tiếp tục" : statuses[batch.status] ?? batch.status}</strong>
      <span>{batch.agentName || data?.machines.find(m => m.id === batch.agent)?.name || batch.agent} · {batch.runner?.toUpperCase()} · {batch.model}{batch.effort && " · " + batch.effort}</span>
      <span>{batch.total} đã giao · {batch.outcomes.filter(o => o.status === "delivered").length} hoàn tất
        {" · "}{Number(batch.status === "running")} đang chạy · {Math.max(0, batch.reservedJobIds.length - Number(batch.status === "running"))} chờ đến lượt</span>
      {batch.outcomes.some(o => o.status !== "delivered") && <span>{batch.outcomes.filter(o => o.status === "failed").length} cần xử lý · {batch.outcomes.filter(o => o.status === "skipped").length} bỏ qua</span>}
      {batch.status === "stopped" && batch.outcomes.length < batch.total && <span>{batch.total - batch.outcomes.length} đã trả về hàng đợi</span>}
      {batch.current && !["stopped","done"].includes(batch.status) && <span>Job {batch.current}{batch.productLabel && batch.productLabel !== batch.current ? ` (${batch.productLabel})` : ""}</span>}
      {batch.reason && <span role="status">{describeCliReason(batch.reason)}</span>}
      {batch.status === "paused" && batch.lastToolError && (
        <span className="basis-full text-xs text-amber-700 dark:text-amber-300">
          Lỗi MCP gần nhất: {batch.lastToolError.tool} · {batch.lastToolError.code}
          {batch.lastToolError.summary ? ` — ${batch.lastToolError.summary}` : ""}
        </span>
      )}
      {["queued", "running", "paused"].includes(batch.status) && <button type="button" className={secondary} disabled={busy || batch.pausing} onClick={() => void action("/" + batch.id + (batch.status === "paused" && !batch.autoResume ? "/resume" : "/pause"), {})}>
        {batch.autoResume ? "Tạm dừng" : batch.status === "paused" ? "Tiếp tục" : "Dừng sau sản phẩm hiện tại"}</button>}
      {batch.status === "paused" && <button type="button" className={secondary} disabled={busy} onClick={() => void action("/" + batch.id + "/stop", {})}>Kết thúc lô</button>}
      {batch.outcomes.some(o => o.status !== "delivered") && <details className="basis-full"><summary>Chi tiết sản phẩm lỗi hoặc bỏ qua</summary>
        {batch.outcomes.filter(o => o.status !== "delivered").map(o => <p key={o.jobId}>{o.jobId} · {describeCliReason(o.reason)}{o.detail ? ` (${o.detail})` : ""}</p>)}</details>}
    </div>)}
  </section>{children({ startJob: target => start([target]), blockedReason, assignedInFilter: availability?.assigned ?? 0,
    refreshing: !data || busy || awaitingSnapshot || Boolean(loadError) })}</>;
}

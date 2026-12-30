import { useEffect, useRef, useState } from "react";

import type { ReactNode } from "react";

import { changeCliQueue, describeCliReason, getCliAssignments, readCliQueue, startCliQueue } from "../../cli-queue";
import type { CliAssignment, CliQueueSnapshot } from "../../cli-queue";
import {
  QUEUE_FIELD_CLASS_NAME,
  QUEUE_GHOST_BUTTON_CLASS_NAME,
  QUEUE_PRIMARY_BUTTON_CLASS_NAME,
  QUEUE_SECONDARY_BUTTON_CLASS_NAME,
} from "../queue-styles";
import { QueueSourceText } from "./QueueSourceText";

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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isHidden = (): boolean => typeof document !== "undefined" && document.hidden;
    async function read(): Promise<void> {
      if (controller.signal.aborted || isHidden()) return;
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
        if (!controller.signal.aborted && !isHidden()) timer = setTimeout(() => void read(), 6000);
      }
    }
    const handleVisibilityChange = (): void => {
      if (controller.signal.aborted) return;
      if (isHidden()) {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
      } else {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(() => void read(), 0);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    if (!isHidden()) timer = setTimeout(() => void read(), search ? 180 : 0);
    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
    };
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
  const activeBatches = visible.filter(b => !["done", "stopped"].includes(b.status));
  const finishedBatches = visible.filter(b => ["done", "stopped"].includes(b.status));
  const compactField = QUEUE_FIELD_CLASS_NAME;
  const compactSecondary = QUEUE_SECONDARY_BUTTON_CLASS_NAME;
  const compactPrimary = QUEUE_PRIMARY_BUTTON_CLASS_NAME;

  function renderBatchRow(batch: CliQueueSnapshot["batches"][number]): React.JSX.Element {
    const isRunning = batch.status === "running";
    const isPaused = batch.status === "paused";
    const delivered = batch.outcomes.filter(o => o.status === "delivered").length;
    const failed = batch.outcomes.filter(o => o.status === "failed").length;
    const skipped = batch.outcomes.filter(o => o.status === "skipped").length;
    const waiting = Math.max(0, batch.reservedJobIds.length - Number(isRunning));
    const machineLabel = batch.agentName || data?.machines.find(m => m.id === batch.agent)?.name || batch.agent;
    const statusLabel = batch.pausing ? "Sẽ dừng" : batch.autoResume ? "Tự tiếp tục" : statuses[batch.status] ?? batch.status;
    const statusClassName = isRunning
      ? "bg-blue-50 text-blue-700 border border-blue-200 dark:bg-blue-950 dark:text-blue-300 dark:border-blue-800"
      : isPaused
        ? "bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-800"
        : "bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700";

    return (
      <div key={batch.id} className="space-y-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className={`inline-flex rounded-md px-2 py-0.5 text-xs font-medium ${statusClassName}`}>{statusLabel}</span>
            <span className="font-medium text-slate-900 dark:text-slate-100">{machineLabel} · {batch.runner?.toUpperCase()}</span>
            <span className="text-slate-500 dark:text-slate-400">{batch.model}{batch.effort ? ` · ${batch.effort}` : ""}</span>
            <span className="tabular-nums text-slate-700 dark:text-slate-300">
              {delivered}/{batch.total} xong · {Number(isRunning)} chạy · {waiting} chờ
              {failed > 0 ? ` · ${failed} lỗi` : ""}
              {skipped > 0 ? ` · ${skipped} bỏ qua` : ""}
            </span>
            {batch.status === "stopped" && batch.outcomes.length < batch.total && (
              <span className="text-slate-500 dark:text-slate-400">· trả {batch.total - batch.outcomes.length} về hàng đợi</span>
            )}
            {batch.current && !["stopped", "done"].includes(batch.status) && (
              <span className="max-w-52 truncate font-mono text-xs text-slate-500 dark:text-slate-400" title={`Job ${batch.current}${batch.productLabel ? ` (${batch.productLabel})` : ""}`}>
                <QueueSourceText text={batch.productLabel || batch.current} />
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {["queued", "running", "paused"].includes(batch.status) && (
              <button
                type="button"
                className={compactSecondary}
                disabled={busy || batch.pausing}
                onClick={() => void action("/" + batch.id + (batch.status === "paused" && !batch.autoResume ? "/resume" : "/pause"), {})}
              >
                {batch.autoResume ? "Tạm dừng" : batch.status === "paused" ? "Tiếp tục" : "Dừng sau SP này"}
              </button>
            )}
            {batch.status === "paused" && (
              <button
                type="button"
                className={compactSecondary}
                disabled={busy}
                onClick={() => void action("/" + batch.id + "/stop", {})}
              >
                Kết thúc lô
              </button>
            )}
          </div>
        </div>
        {batch.reason && <p role="status" className="text-xs text-slate-700 dark:text-slate-300">{describeCliReason(batch.reason)}</p>}
        {Boolean(batch.progressRetry) && (
          <p role="status" className="text-xs text-amber-700 dark:text-amber-300">
            Đang thử lại kết nối để kiểm tra tiến độ · lần {batch.progressRetry}/3
          </p>
        )}
        {batch.status === "paused" && batch.diagnostic && (
          <p className="text-xs text-amber-700 dark:text-amber-300">
            Chi tiết CLI: {batch.diagnostic}
          </p>
        )}
        {batch.status === "paused" && batch.lastToolError && (
          <p className="text-xs text-amber-700 dark:text-amber-300">
            {batch.lastToolError.tool} · {describeCliReason(batch.lastToolError.code)}
            {batch.lastToolError.summary ? ` — ${batch.lastToolError.summary}` : ""}
          </p>
        )}
        {batch.outcomes.some(o => o.status !== "delivered") && (
          <details className="text-xs text-slate-700 dark:text-slate-300">
            <summary className="cursor-pointer font-medium text-slate-700 dark:text-slate-300">Chi tiết sản phẩm lỗi hoặc bỏ qua ({failed + skipped})</summary>
            <div className="mt-1 space-y-0.5 pl-3">
              {batch.outcomes.filter(o => o.status !== "delivered").map(o => (
                <p key={o.jobId}><QueueSourceText text={o.productLabel || o.jobId} /> · {describeCliReason(o.reason)}{o.detail ? ` (${o.detail})` : ""}</p>
              ))}
            </div>
          </details>
        )}
      </div>
    );
  }

  return <>
    <section id="cli-queue" aria-label="Xử lý SEO bằng Windows Agent" className="space-y-2 border-b border-slate-200 bg-slate-50/70 px-4 py-2.5 dark:border-slate-700 dark:bg-slate-800/40">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">Windows Agent</span>
          <select aria-label="Máy xử lý" className={compactField} value={machine?.id ?? ""} onChange={e => save([e.target.value])}>
            {!machine && <option value="">{data ? "Chưa có máy CLI" : "Đang tải máy…"}</option>}
            {data?.machines.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
          {lanes.length > 1 && machine && (
            <select aria-label="CLI xử lý" className={compactField} value={lane?.runner} onChange={e => save([machine.id, e.target.value])}>
              {lanes.map(p => <option key={p.runner} value={p.runner}>{p.runner.toUpperCase()}{p.busyStore ? " · " + p.busyStore : p.reason ? " · chưa sẵn sàng" : " · sẵn sàng"}</option>)}
            </select>
          )}
          {machine && profile?.model && (
            <span className="inline-flex h-9 items-center rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300">
              {lanes.length <= 1 ? `${profile.runner.toUpperCase()} · ` : ""}{profile.model}{profile.effort ? ` · ${profile.effort}` : ""}
            </span>
          )}
          {machine && (
            <button type="button" className={compactSecondary} disabled={busy || Boolean(machine.busyStore)} onClick={() => void action(machine.granted ? "/revoke" : "/enable", { agent: machine.id })}>
              {machine.granted ? "Thu hồi quyền" : "Bật SEO"}
            </button>
          )}
          {mode && !selectionCount && (
            <>
              <input aria-label="Số sản phẩm muốn giao" className={`${compactField} w-20 tabular-nums`} type="number" inputMode="numeric" min="1" step="1" value={quantity} onChange={event => setQuantity(event.target.value)} />
              <button type="button" className={compactPrimary} disabled={Boolean(blockedReason) || !assignable} onClick={() => start(undefined, assignable)}>
                {mode === "attention" ? "Thử lại & giao" : "Giao"} {assignable || ""}
              </button>
              <button type="button" className={compactSecondary} disabled={Boolean(blockedReason) || !availability?.available} onClick={() => start()}>
                {mode === "attention" ? "Thử lại tất cả" : "Giao tất cả"}
              </button>
            </>
          )}
          {selectionCount > 0 && (
            <button type="button" className={compactPrimary} disabled={Boolean(blockedReason) || selected.length !== selectionCount} onClick={() => start(selected)}>
              Xử lý đã chọn ({selectionCount})
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
          {mode && (
            <span>
              {availability
                ? <><strong className="text-slate-900 dark:text-slate-100">{availability.available}</strong> có thể giao · {availability.assigned} đã giao</>
                : data?.availabilityError && loadedFilter === filterKey ? describeCliReason(data.availabilityError) : "Đang kiểm tra…"}
            </span>
          )}
          {selectionCount > 0 && (
            <button type="button" onClick={onClearSelection} className={QUEUE_GHOST_BUTTON_CLASS_NAME}>Bỏ chọn</button>
          )}
        </div>
      </div>

      {(receipt || blockedReason || (selectionCount > selected.length) || (!machine && data) || (!selectionCount && query.trim() && mode) || error || loadError) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          {receipt && <span role="status" className="font-medium text-emerald-700 dark:text-emerald-300">{receipt}</span>}
          {selectionCount > selected.length && <span className="text-slate-600 dark:text-slate-400">Để chạy CLI, chỉ chọn các dòng Chờ xử lý hoặc Cần xử lý dùng Codex MCP.</span>}
          {blockedReason && <span role="status" className="text-slate-600 dark:text-slate-400">{blockedReason}</span>}
          {!machine && data && <span className="text-slate-600 dark:text-slate-400">Mở Windows Agent 5.3.18+ trên máy đã đăng nhập Codex hoặc AGY.</span>}
          {!selectionCount && query.trim() && mode && <span className="text-slate-600 dark:text-slate-400">Lô sẽ lấy sản phẩm khớp “{query.trim()}” trên mọi trang của store.</span>}
          {(error || loadError) && <span role="alert" className="font-medium text-rose-700 dark:text-rose-300">{error || loadError}</span>}
        </div>
      )}

      {activeBatches.length > 0 && (
        <div className="space-y-1.5">
          {activeBatches.map(renderBatchRow)}
        </div>
      )}

      {finishedBatches.length > 0 && (
        <details className="text-xs text-slate-600 dark:text-slate-400">
          <summary className="cursor-pointer select-none font-medium text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200">
            {finishedBatches.length} lô đã kết thúc gần đây
          </summary>
          <div className="mt-1.5 space-y-1.5">
            {finishedBatches.map(renderBatchRow)}
          </div>
        </details>
      )}
    </section>
    {children({
      startJob: target => start([target]),
      blockedReason,
      assignedInFilter: availability?.assigned ?? 0,
      refreshing: !data || busy || awaitingSnapshot || Boolean(loadError),
    })}
  </>;
}

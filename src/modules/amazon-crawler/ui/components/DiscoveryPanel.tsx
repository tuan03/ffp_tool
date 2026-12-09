import { useEffect, useRef, useState } from "react";

import type { DiscoveryClient, DiscoveryRow, DiscoverySnapshot, ReviewAction } from "../../discovery-client";

interface Props {
  store: string;
  client: DiscoveryClient;
}

const field = "block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-900";
const button = "rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold hover:bg-blue-50 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800";
const panel = "space-y-4 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900";
const groups = {missing: "Chưa có trên Shopify", existing: "Đã có trên Shopify", unknown: "Chờ kiểm tra", review: "Cần xem lại", reject: "Không phù hợp"};
const states: Record<string, string> = {queued: "Chờ Agent nhận việc", running: "Đang tìm trên Amazon", checking: "Đang đối chiếu Shopify", paused: "Đã tạm dừng", done: "Hoàn tất"};

export function DiscoveryPanel({store, client}: Props): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<DiscoverySnapshot | null>(null);
  const [runId, setRunId] = useState("");
  const [revision, refresh] = useState(0);
  const [keyword, setKeyword] = useState("");
  const [target, setTarget] = useState("");
  const preferenceKey = "ffp.asin-discovery.agent." + store;
  const [agentId, setAgentId] = useState(() => {
    try { return localStorage.getItem(preferenceKey) ?? ""; } catch { return ""; }
  });
  const [group, setGroup] = useState<keyof typeof groups>("missing");
  const [limit, setLimit] = useState(84);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [loadError, setLoadError] = useState("");
  const mutationVersionRef = useRef(0);
  const inFlightMutationsRef = useRef(0);
  useEffect(() => {
    const control = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load(): Promise<void> {
      const versionBeforeRead = mutationVersionRef.current;
      try {
        const next = await client.read(store, runId, control.signal);
        if (
          !control.signal.aborted
          && inFlightMutationsRef.current === 0
          && mutationVersionRef.current === versionBeforeRead
        ) {
          setSnapshot(next);
          setLoadError("");
        }
      } catch (error) {
        if (!control.signal.aborted) setLoadError(error instanceof Error ? error.message : "Lỗi kết nối.");
      } finally {
        if (!control.signal.aborted) timer = setTimeout(() => void load(), 5000);
      }
    }
    void load();
    return () => {control.abort(); clearTimeout(timer);};
  }, [store, client, runId, revision]);
  const machines = snapshot?.machines;
  const machine = machines?.find(choice => choice.id === agentId);
  useEffect(() => {
    if (!agentId && machines?.length === 1) setAgentId(machines[0].id);
  }, [agentId, machines]);
  useEffect(() => {
    if (agentId) {
      try { localStorage.setItem(preferenceKey, agentId); } catch { /* The selection works without browser storage. */ }
    }
  }, [agentId, preferenceKey]);
  const machineIssue = !snapshot || loadError ? ""
    : !machines ? "Server cần được cập nhật để chọn máy xử lý."
    : agentId && !machine ? "Máy bạn chọn đã ngắt kết nối. Mở lại Windows Agent hoặc chọn máy khác."
    : !machines.length ? "Chưa có Windows Agent kết nối hỗ trợ tìm ASIN."
    : machine?.reason ?? "";
  const canUseMachine = Boolean(machine && !machine.reason && !loadError && !busy);
  const run = snapshot?.run;
  const canResume = canUseMachine || Boolean(run?.canResumeWithSavedCli && machine?.id === run.agent && !busy && !loadError);
  const rows = snapshot?.rows ?? [];
  const resultGroup = (row: DiscoveryRow): keyof typeof groups => {
    if (row.fit === "reject" || row.fit === "review") return row.fit;
    if (row.status === "existing") return "existing";
    if (run?.screening && row.fit !== "match") return "unknown";
    return row.status;
  };
  const matches = rows.filter(row => resultGroup(row) === "missing");
  const visible = rows.filter(row => resultGroup(row) === group);
  const selected = matches.filter(r => r.decision === "selected").map(r => r.asin);
  async function act(fn: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(true); setMessage("");
    try {await fn(); refresh(n => n + 1);}
    catch (error) {setMessage(error instanceof Error ? error.message : "Thao tác chưa thành công.");}
    finally {setBusy(false);}
  }
  function handleStart(): void {
    if (!canUseMachine || !machine || !keyword.trim()) return;
    void act(async () => {
      const id = await client.start(store, {agent: machine.id, keyword: keyword.trim(), target: target ? Number(target) : null});
      setSnapshot(null); setRunId(id); setGroup("missing"); setLimit(84);
    });
  }
  async function update(action: ReviewAction, asins: readonly string[] = [], agent?: string): Promise<void> {
    if (!run) return;
    mutationVersionRef.current += 1;
    await client.update(store, run.id, action, asins, agent);
    const next = await client.read(store, run.id, new AbortController().signal);
    setSnapshot(next);
  }
  function handleToggleSelection(asins: readonly string[], shouldSelect: boolean): void {
    if (!run || asins.length === 0) return;
    const targetAsins = new Set(asins);
    const nextDecision = shouldSelect ? "selected" : "";
    mutationVersionRef.current += 1;
    inFlightMutationsRef.current += 1;
    setSnapshot(current => current
      ? {
          ...current,
          rows: current.rows.map(row =>
            targetAsins.has(row.asin) ? { ...row, decision: nextDecision } : row,
          ),
        }
      : current);
    void client.update(store, run.id, shouldSelect ? "select" : "clear", asins)
      .catch((error: unknown) => {
        setMessage(error instanceof Error ? error.message : "Thao tác chưa thành công.");
        refresh(n => n + 1);
      })
      .finally(() => {
        inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
      });
  }
  function handleApproveReview(asin: string): void {
    if (!run) return;
    const wasUnknown = rows.some(row => row.asin === asin && row.fit === "review" && row.status === "unknown");
    const version = mutationVersionRef.current + 1;
    mutationVersionRef.current = version;
    inFlightMutationsRef.current += 1;
    setSnapshot(current => current
      ? {
          ...current,
          rows: current.rows.map(row =>
            row.asin === asin && row.fit === "review"
              ? { ...row, fit: "match", status: row.status === "unknown" ? "missing" : row.status }
              : row,
          ),
        }
      : current);
    void client.update(store, run.id, "approve_review", [asin])
      .then(async () => {
        if (!wasUnknown) return;
        const next = await client.read(store, run.id, new AbortController().signal);
        if (mutationVersionRef.current === version) {
          setSnapshot(next);
          const resolved = next.rows.find(row => row.asin === asin);
          if (resolved?.status === "existing") {
            setMessage(asin + " đã có trên Shopify nên đã chuyển sang Đã có trên Shopify.");
          }
        }
      })
      .catch((error: unknown) => {
        setMessage(error instanceof Error ? error.message : "Thao tác chưa thành công.");
        refresh(n => n + 1);
      })
      .finally(() => {
        inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
      });
  }
  async function handleExport(file: boolean): Promise<void> {
    const text = selected.join("\n");
    if (file) {
      const url = URL.createObjectURL(new Blob([text], {type: "text/plain;charset=utf-8"}));
      const a = document.createElement("a"); a.href = url; a.download = store + "-asins.txt"; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } else await navigator.clipboard.writeText(text);
    await update("exported", selected);
    setMessage("Đã xuất " + selected.length + " ASIN.");
  }
  function handleRemoveResults(asins: string[], skipConfirm = false): void {
    if (!run || asins.length === 0) return;
    const description = asins.length === 1 ? asins[0] : asins.length + " ASIN";
    if (!skipConfirm && !window.confirm("Xóa " + description + " khỏi kết quả của lượt tìm này?")) return;
    const removed = new Set(asins);
    mutationVersionRef.current += 1;
    inFlightMutationsRef.current += 1;
    setSnapshot(current => current
      ? {
          ...current,
          rows: current.rows.filter(row => !removed.has(row.asin)),
        }
      : current);
    void client.update(store, run.id, "remove_results", asins)
      .catch((error: unknown) => {
        setMessage(error instanceof Error ? error.message : "Thao tác chưa thành công.");
        refresh(n => n + 1);
      })
      .finally(() => {
        inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
      });
  }
  function handleDeleteRun(): void {
    if (!run) return;
    const verb = ["done", "paused"].includes(run.status) ? "Xóa" : "Dừng và xóa";
    if (!window.confirm(verb + " lượt tìm “" + (run.request || run.niche) + "” cùng toàn bộ " + rows.length + " kết quả?")) return;
    void act(async () => {
      await client.update(store, run.id, "delete_run", []);
      setSnapshot(null); setRunId(""); setGroup("missing"); setLimit(84);
      setMessage("Đã xóa lượt tìm.");
    });
  }
  return <div className="space-y-4">
    <form className={panel} onSubmit={event => { event.preventDefault(); handleStart(); }}>
      <div className="flex flex-wrap items-end gap-3">
        <label>Máy xử lý<select className={field} disabled={busy || !machines?.length}
          value={agentId} onChange={e => setAgentId(e.target.value)}>
          {!machine && <option value={agentId} disabled>{!snapshot ? "Đang tải máy…" : agentId ? "Máy đã ngắt kết nối"
            : machines?.length ? "Chọn Windows Agent" : "Chưa có máy"}</option>}
          {machines?.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
        </select></label>
        <label className="min-w-52 flex-1">Từ khóa muốn tìm<input required className={field} maxLength={160} value={keyword} onChange={e => setKeyword(e.target.value)} placeholder="Ví dụ: leather handbag christmas" /></label>
        <label>Số ASIN muốn tìm<input className={field} type="number" min="1" step="1" placeholder="Không giới hạn" value={target} onChange={e => setTarget(e.target.value)} /></label>
        <button type="submit" disabled={!canUseMachine || !keyword.trim()} className="rounded-lg bg-blue-600 px-5 py-2 font-semibold text-white disabled:opacity-50">Bắt đầu tìm</button>
      </div>
      {machine?.runner && machine.model && <p className="text-sm text-slate-600 dark:text-slate-300">
        {machine.runner.toUpperCase()} · {machine.model}{machine.effort && " · " + machine.effort}
      </p>}
      {machineIssue && <p role="status" className="text-sm text-amber-700 dark:text-amber-300">{machineIssue}</p>}
    </form>
    {(loadError || message) && <p role="status" className={panel}>{loadError || message}</p>}
    {snapshot && snapshot.runs.length > 0 && <section className={panel}>
      <div className="flex flex-wrap items-end gap-2"><label className="min-w-48 flex-1">Lượt tìm<select className={field} disabled={busy} value={run?.id ?? ""} onChange={e => {
        setSnapshot(null); setRunId(e.target.value); setLimit(84);
      }}>
        {snapshot.runs.map(r => <option key={r.id} value={r.id}>{new Date(r.created * 1000).toLocaleString("vi-VN")} · {r.request || "Theo niche của store"}</option>)}</select></label>
        <button type="button" disabled={busy || !run} className={button + " text-red-700 dark:text-red-300"} onClick={handleDeleteRun}>Xóa lượt tìm</button>
      </div>
      {run && <>
        <div className="flex flex-wrap items-center gap-3 text-sm" role="status">
          <strong>{run.status === "running" && run.pending?.length ? "Đang đánh giá sản phẩm" : run.status === "running" && !run.queries.length ? "Đang sinh từ khóa" : states[run.status]}</strong>
          <span>{run.pages} trang đã đọc · {rows.length} ASIN · {run.agentName || snapshot.agentNames?.[run.agent] || run.agent} / {run.runner.toUpperCase()} · {run.model}{run.effort && !run.model.endsWith("-" + run.effort) ? " · " + run.effort : ""}</span>
          {run.target && <span>{matches.length}/{run.target} ASIN {run.screening ? "phù hợp, " : ""}chưa có trên Shopify</span>}
          {run.status !== "checking" && run.pending?.length ? <span>{run.lastKeyword} · Nhóm {Math.min(run.pending.length, run.assessmentLimit ?? 12)} ASIN</span> : run.status !== "done" && run.queries[run.index] && <span>{run.queries[run.index]} · trang {run.page}</span>}
          {run.reason && <span>{run.reason}</span>}
          {run.status === "paused" ? <button className={button} disabled={!canResume} type="button"
            onClick={() => { if (canResume && machine) void act(() => update("resume", [], machine.id)); }}>
            {machine ? "Tiếp tục trên " + machine.name : "Tiếp tục lượt tìm"}</button>
            : run.status !== "done" && <button type="button" className={button} disabled={busy} onClick={() => void act(() => update("stop"))}>Dừng tìm</button>}
        </div>
        {!run.screening && <small>Lượt cũ chưa được lọc theo độ phù hợp.</small>}
        <div className="flex flex-wrap gap-2">{(Object.keys(groups) as (keyof typeof groups)[]).map(g =>
          <button type="button" key={g} aria-pressed={group === g} className={button + (group === g ? " bg-blue-100 text-blue-800" : "")} onClick={() => {setGroup(g); setLimit(84);}}>
            {g === "missing" && run.screening ? "Phù hợp · Chưa có trên Shopify" : groups[g]} ({rows.filter(r => resultGroup(r) === g).length})</button>)}</div>
        {group === "missing" && <div className="flex flex-wrap gap-2">
          <button type="button" className={button} disabled={busy || !visible.length} onClick={() => handleToggleSelection(visible.map(r => r.asin), true)}>Chọn tất cả</button>
          <button type="button" className={button} disabled={busy || !selected.length} onClick={() => handleToggleSelection(selected, false)}>Bỏ chọn</button>
          <button type="button" className={button} disabled={busy || !selected.length} onClick={() => void act(() => handleExport(false))}>Sao chép ({selected.length})</button>
          <button type="button" className={button} disabled={busy || !selected.length} onClick={() => void act(() => handleExport(true))}>Tải TXT</button>
          <button type="button" className={button} disabled={busy || !selected.length} onClick={() => void act(() => update("dismissed", selected))}>Đánh dấu bỏ qua</button>
          {selected.length > 0 && <button type="button" className={button + " text-red-700 dark:text-red-300"} disabled={busy} onClick={() => handleRemoveResults(selected)}>Xóa đã chọn ({selected.length})</button>}
        </div>}
        {visible.length === 0 && <p className="text-sm text-slate-500">Chưa có sản phẩm trong nhóm này.</p>}
        <ul className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7">{visible.slice(0, limit).map(row => {
          const tooltip = [row.title, row.reason].filter(Boolean).join(" — ");
          const amazonUrl = "https://www.amazon.com/dp/" + row.asin;
          const isSelected = group === "missing" && row.decision === "selected";
          const imageContent = row.image.startsWith("https://")
            ? <img src={row.image} alt={row.asin} loading="lazy" referrerPolicy="no-referrer" className="h-full w-full object-contain" />
            : <span className="text-xs text-slate-400">Không có ảnh</span>;
          return <li
            key={row.asin}
            title={tooltip}
            className={
              "group relative flex flex-col gap-1.5 rounded-lg border p-2 transition "
              + (isSelected
                ? "border-blue-500 bg-blue-50/70 ring-2 ring-blue-500/20 dark:border-blue-400 dark:bg-blue-950/30"
                : "border-slate-200 bg-slate-50/60 hover:border-blue-300 dark:border-slate-700 dark:bg-slate-800/40")
            }
          >
            <button
              type="button"
              disabled={busy}
              aria-label={"Xóa ASIN " + row.asin}
              title="Xóa ASIN"
              className="absolute right-1.5 top-1.5 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-white/90 text-xs font-bold text-slate-500 shadow-sm hover:bg-red-50 hover:text-red-600 disabled:opacity-50 dark:bg-slate-900/90 dark:text-slate-300 dark:hover:text-red-400"
              onClick={() => handleRemoveResults([row.asin], true)}
            >
              ×
            </button>
            {group === "missing" ? (
              <button
                type="button"
                disabled={busy}
                aria-pressed={isSelected}
                aria-label={(isSelected ? "Bỏ chọn ảnh " : "Chọn ảnh ") + row.asin}
                className="flex aspect-square w-full cursor-pointer items-center justify-center overflow-hidden rounded bg-white p-1.5 dark:bg-slate-900"
                onClick={() => handleToggleSelection([row.asin], !isSelected)}
              >
                {imageContent}
              </button>
            ) : (
              <a
                href={amazonUrl}
                target="_blank"
                rel="noreferrer"
                className="flex aspect-square w-full items-center justify-center overflow-hidden rounded bg-white p-1.5 dark:bg-slate-900"
              >
                {imageContent}
              </a>
            )}
            <div className="flex items-center justify-between gap-1 pt-0.5">
              <div className="flex min-w-0 items-center gap-1.5">
                {group === "missing" && <input
                  type="checkbox"
                  disabled={busy}
                  aria-label={"Chọn " + row.asin}
                  checked={isSelected}
                  onChange={e => handleToggleSelection([row.asin], e.target.checked)}
                />}
                <a
                  href={amazonUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="truncate font-mono text-xs font-semibold text-blue-600 hover:underline dark:text-blue-400"
                >
                  {row.asin} ↗
                </a>
              </div>
              {group === "review" && <button
                type="button"
                disabled={busy}
                aria-label={"Chuyển " + row.asin + " sang Phù hợp"}
                title="Chuyển sang Phù hợp · Chưa có trên Shopify"
                className="shrink-0 rounded bg-emerald-600 px-1.5 py-0.5 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                onClick={() => handleApproveReview(row.asin)}
              >
                Phù hợp
              </button>}
            </div>
          </li>;
        })}</ul>
        {visible.length > limit && <button type="button" className={button} onClick={() => setLimit(n => n + 84)}>Xem thêm</button>}
      </>}
    </section>}
  </div>;
}

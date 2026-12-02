import { useEffect, useState } from "react";

import type { DiscoveryClient, DiscoveryRow, DiscoverySnapshot, ModelEfforts, ReviewAction } from "../../discovery-client";

function modelGroup(runner: string, id: string, spec?: ModelEfforts): string {
  const level = spec?.levels.length === 1 ? spec.levels[0] : "";
  return runner === "agy" && level && id.endsWith("-" + level) ? id.slice(0, -level.length - 1) : id;
}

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
  const [machine, setMachine] = useState("");
  const [cli, setCli] = useState("");
  const [choice, setChoice] = useState("");
  const [chosenEffort, setChosenEffort] = useState<string | null>(null);
  const [group, setGroup] = useState<keyof typeof groups>("missing");
  const [limit, setLimit] = useState(50);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [loadError, setLoadError] = useState("");
  useEffect(() => {
    const control = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load(): Promise<void> {
      try {
        const next = await client.read(store, runId, control.signal);
        if (!control.signal.aborted) {setSnapshot(next); setLoadError("");}
      } catch (error) {
        if (!control.signal.aborted) setLoadError(error instanceof Error ? error.message : "Lỗi kết nối.");
      } finally {
        if (!control.signal.aborted) timer = setTimeout(() => void load(), 5000);
      }
    }
    void load();
    return () => {control.abort(); clearTimeout(timer);};
  }, [store, client, runId, revision]);
  const agents = snapshot?.agents ?? {};
  const agent = machine || snapshot?.run?.agent || Object.keys(agents)[0] || "";
  const runners = agents[agent] ?? {};
  const runner = cli || (agent === snapshot?.run?.agent ? snapshot.run.runner : "") || Object.keys(runners).find(k => runners[k].length) || "";
  const models = runners[runner] ?? [];
  const specs = snapshot?.efforts?.[agent]?.[runner] ?? {};
  const previous = snapshot?.run;
  const initialId = previous?.agent === agent && previous.runner === runner && models.includes(previous.model) ? previous.model : models[0] || "";
  const modelGroups = [...new Set(models.map(id => modelGroup(runner, id, specs[id])))];
  const groupName = modelGroups.includes(choice) ? choice : modelGroup(runner, initialId, specs[initialId]);
  const variants = models.filter(id => modelGroup(runner, id, specs[id]) === groupName);
  const initialModel = variants.includes(initialId) ? initialId : variants[0] || "";
  const levels = [...new Set(variants.flatMap(id => specs[id]?.levels ?? []))];
  const defaultLevel = specs[initialModel]?.default ?? "";
  const savedLevel = previous?.model === initialModel && previous.agent === agent && previous.runner === runner ? previous.effort : null;
  const preferred = chosenEffort ?? savedLevel ?? defaultLevel;
  const effort = levels.includes(preferred) ? preferred : defaultLevel;
  const model = variants.find(id => id === initialModel && specs[id]?.levels.includes(effort)) ??
    variants.find(id => specs[id]?.levels.includes(effort)) ?? initialModel;
  const run = snapshot?.run;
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
  async function update(action: ReviewAction, asins: readonly string[] = []): Promise<void> {
    if (!run) return;
    await client.update(store, run.id, action, asins, action === "resume" && models.includes(model) ? {agent, runner, model, effort: effort || null} : undefined);
    const next = await client.read(store, run.id, new AbortController().signal);
    setSnapshot(next);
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
  function handleRemoveResults(asins: string[]): void {
    const description = asins.length === 1 ? asins[0] : asins.length + " ASIN";
    if (!window.confirm("Xóa " + description + " khỏi kết quả của lượt tìm này?")) return;
    void act(async () => {
      await update("remove_results", asins);
      setMessage("Đã xóa " + description + " khỏi lượt tìm.");
    });
  }
  function handleDeleteRun(): void {
    if (!run) return;
    const verb = ["done", "paused"].includes(run.status) ? "Xóa" : "Dừng và xóa";
    if (!window.confirm(verb + " lượt tìm “" + (run.request || run.niche) + "” cùng toàn bộ " + rows.length + " kết quả?")) return;
    void act(async () => {
      await client.update(store, run.id, "delete_run", []);
      setSnapshot(null); setRunId(""); setGroup("missing"); setLimit(50);
      setMessage("Đã xóa lượt tìm.");
    });
  }
  return <div className="space-y-4">
    <form className={panel} onSubmit={event => { event.preventDefault(); void act(async () => {
      const id = await client.start(store, {agent, runner, model, effort: effort || null, keyword: keyword.trim(), target: target ? Number(target) : null});
      setSnapshot(null); setRunId(id); setGroup("missing"); setLimit(50);
    }); }}>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <label>Windows Agent<select className={field} value={agent} onChange={e => {setMachine(e.target.value); setCli(""); setChoice(""); setChosenEffort(null);}}>
          {!agents[agent] && <option value={agent}>{agent || "Chưa có Agent hỗ trợ"}</option>}
          {Object.keys(agents).map(a => <option key={a} value={a}>{snapshot?.agentNames?.[a] || a}</option>)}</select></label>
        <label>CLI<select className={field} value={runner} onChange={e => {setCli(e.target.value); setChoice(""); setChosenEffort(null);}}>
          {Object.keys(runners).map(k => <option key={k} value={k}>{k.toUpperCase()}</option>)}</select></label>
        <label>Model<select className={field} value={groupName} onChange={e => {setChoice(e.target.value); setChosenEffort(null);}}>
          {!models.length && <option value="">Chưa có model khả dụng</option>}
          {modelGroups.map(m => <option key={m}>{m}</option>)}</select></label>
        <label>Mức suy luận<select className={field} value={effort} disabled={!levels.length} onChange={e => setChosenEffort(e.target.value)}>
          {!defaultLevel && <option value="">Mặc định của CLI</option>}
          {levels.map(level => <option key={level} value={level}>{level}</option>)}
        </select></label>
      </div>
      {snapshot && !models.length && <p className="text-sm text-amber-700 dark:text-amber-300">Cần kết nối Windows Agent hỗ trợ tìm ASIN và có Codex hoặc AGY đã đăng nhập.</p>}
      <div className="flex flex-wrap items-end gap-3">
        <label className="min-w-52 flex-1">Từ khóa muốn tìm<input required className={field} maxLength={160} value={keyword} onChange={e => setKeyword(e.target.value)} placeholder="Ví dụ: leather handbag christmas" /></label>
        <label>Số ASIN muốn tìm<input className={field} type="number" min="1" step="1" placeholder="Không giới hạn" value={target} onChange={e => setTarget(e.target.value)} /></label>
        <button type="submit" disabled={busy || !keyword.trim() || !snapshot || !models.includes(model)} className="rounded-lg bg-blue-600 px-5 py-2 font-semibold text-white disabled:opacity-50">Bắt đầu tìm</button>
      </div>
    </form>
    {(loadError || message) && <p role="status" className={panel}>{loadError || message}</p>}
    {snapshot && snapshot.runs.length > 0 && <section className={panel}>
      <div className="flex flex-wrap items-end gap-2"><label className="min-w-48 flex-1">Lượt tìm<select className={field} disabled={busy} value={run?.id ?? ""} onChange={e => {
        setSnapshot(null); setRunId(e.target.value); setLimit(50); setMachine(""); setCli(""); setChoice(""); setChosenEffort(null);
      }}>
        {snapshot.runs.map(r => <option key={r.id} value={r.id}>{new Date(r.created * 1000).toLocaleString("vi-VN")} · {r.request || "Theo niche của store"}</option>)}</select></label>
        <button type="button" disabled={busy || !run} className={button + " text-red-700 dark:text-red-300"} onClick={handleDeleteRun}>Xóa lượt tìm</button>
      </div>
      {run && <>
        <div className="flex flex-wrap items-center gap-3 text-sm" role="status">
          <strong>{run.status === "running" && run.pending?.length ? "Đang đánh giá sản phẩm" : run.status === "running" && !run.queries.length ? "Đang sinh từ khóa" : states[run.status]}</strong>
          <span>{run.pages} trang đã đọc · {rows.length} ASIN · {snapshot.agentNames?.[run.agent] || run.agent} / {run.model}{run.effort && !run.model.endsWith("-" + run.effort) ? " · " + run.effort : ""}</span>
          {run.target && <span>{matches.length}/{run.target} ASIN {run.screening ? "phù hợp, " : ""}chưa có trên Shopify</span>}
          {run.status !== "checking" && run.pending?.length ? <span>{run.lastKeyword} · Nhóm {Math.min(run.pending.length, run.assessmentLimit ?? 12)} ASIN</span> : run.status !== "done" && run.queries[run.index] && <span>{run.queries[run.index]} · trang {run.page}</span>}
          {run.reason && <span>{run.reason}</span>}
          {run.status === "paused" ? <button className={button} disabled={busy} type="button" onClick={() => void act(() => update("resume"))}>Kiểm tra lại và tiếp tục</button>
            : run.status !== "done" && <button type="button" className={button} disabled={busy} onClick={() => void act(() => update("stop"))}>Dừng tìm</button>}
        </div>
        {!run.screening && <small>Lượt cũ chưa được lọc theo độ phù hợp.</small>}
        <div className="flex flex-wrap gap-2">{(Object.keys(groups) as (keyof typeof groups)[]).map(g =>
          <button type="button" key={g} aria-pressed={group === g} className={button + (group === g ? " bg-blue-100 text-blue-800" : "")} onClick={() => {setGroup(g); setLimit(50);}}>
            {g === "missing" && run.screening ? "Phù hợp · Chưa có trên Shopify" : groups[g]} ({rows.filter(r => resultGroup(r) === g).length})</button>)}</div>
        {group === "missing" && <div className="flex flex-wrap gap-2">
          <button type="button" className={button} disabled={busy || !visible.length} onClick={() => void act(() => update("select", visible.map(r => r.asin)))}>Chọn tất cả</button>
          <button type="button" className={button} disabled={busy || !selected.length} onClick={() => void act(() => update("clear", selected))}>Bỏ chọn</button>
          <button type="button" className={button} disabled={busy || !selected.length} onClick={() => void act(() => handleExport(false))}>Sao chép ({selected.length})</button>
          <button type="button" className={button} disabled={busy || !selected.length} onClick={() => void act(() => handleExport(true))}>Tải TXT</button>
          <button type="button" className={button} disabled={busy || !selected.length} onClick={() => void act(() => update("dismissed", selected))}>Đánh dấu bỏ qua</button>
          {selected.length > 0 && <button type="button" className={button + " text-red-700 dark:text-red-300"} disabled={busy} onClick={() => handleRemoveResults(selected)}>Xóa đã chọn ({selected.length})</button>}
        </div>}
        {visible.length === 0 && <p className="text-sm text-slate-500">Chưa có sản phẩm trong nhóm này.</p>}
        <ul className="divide-y divide-slate-200">{visible.slice(0, limit).map(row => <li key={row.asin} className="flex items-center gap-3 py-3">
          {group === "missing" && <input type="checkbox" disabled={busy} aria-label={"Chọn " + row.asin} checked={row.decision === "selected"} onChange={e => {const action = e.target.checked ? "select" : "clear"; void act(() => update(action, [row.asin]));}} />}
          {row.image.startsWith("https://") && <img src={row.image} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-16 w-16 rounded object-contain" />}
          <div className="min-w-0 space-y-1 text-sm"><strong>{row.title}</strong>
            <p><a href={"https://www.amazon.com/dp/" + row.asin} target="_blank" rel="noreferrer" className="text-blue-600 underline">{row.asin} ↗</a> · {row.keywords.join(", ")}</p>
            {row.reason && <p>{row.reason}</p>}
            <p>{row.collection ? (run.collections.some(c => c.toLowerCase() === row.collection.toLowerCase()) ? "Collection hiện có" : "Đề xuất mới") + " · " + row.collection : "Chưa xác định collection"}</p>
            {row.shopify && <a href={row.shopify.adminUrl} target="_blank" rel="noreferrer" className="text-blue-600 underline">{row.shopify.title} · {row.shopify.status} ↗</a>}
            <small>{[row.activity === "processing" ? "Đang trong Queue/Review" : "", row.activity === "crawling" ? "Đang cào" : "",
              [row.decision, ...row.history].includes("exported") ? "Đã từng xuất" : "",
              [row.decision, ...row.history].includes("dismissed") ? "Đã từng bỏ qua" : ""].filter(Boolean).join(" · ")}</small>
          </div>
          <button type="button" className="ml-auto shrink-0 rounded px-2 py-1 text-sm text-red-700 hover:underline dark:text-red-300" disabled={busy} aria-label={"Xóa ASIN " + row.asin} onClick={() => handleRemoveResults([row.asin])}>Xóa</button>
        </li>)}</ul>
        {visible.length > limit && <button type="button" className={button} onClick={() => setLimit(n => n + 50)}>Xem thêm</button>}
      </>}
    </section>}
  </div>;
}

import { useEffect, useRef, useState } from "react";
import { z } from "zod";

import type { PublicationRequest } from "./PublicationPreview";

const summary = z.object({
  waitingFor: z.string().nullish(),
  id: z.string(), created: z.number(), status: z.string(), counts: z.record(z.string(), z.number()), seconds: z.number(),
});
const result = z.object({
  gid: z.string(), title: z.string(), status: z.string(), position: z.number(),
  detail: z.object({
    reason: z.string().optional(), publishedChannels: z.array(z.string()).optional(),
    excludedChannels: z.array(z.string()).optional(),
    failedChannels: z.array(z.object({ name: z.string() })).optional(),
  }),
});
const labels: Record<string, string> = {
  running: "Đang chạy", paused: "Tạm dừng", stopping: "Đang dừng", stopped: "Đã dừng", done: "Đã kết thúc",
  queued: "Chờ", completed: "Đủ kênh", failed: "Lỗi", partial: "Sai hoặc thiếu kênh", uncertain: "Chờ đối chiếu",
  skipped: "Bỏ qua", cancelled: "Đã hủy",
};
const button = "min-h-8 rounded-lg border px-2 font-medium hover:bg-slate-100 disabled:opacity-40 dark:hover:bg-slate-800";
const ongoing = (status: string) => ["running", "paused", "stopping"].includes(status);
const date = (value: number) => new Date(value * 1000).toLocaleString("vi-VN");

export function PublicationPanel({ request, latest, onChange }: {
  request: PublicationRequest;
  latest: string;
  onChange: () => void;
}): React.JSX.Element | null {
  const [batches, setBatches] = useState<z.infer<typeof summary>[]>([]);
  const [items, setItems] = useState<z.infer<typeof result>[]>([]);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState("");
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState("");
  const [stopId, setStopId] = useState("");
  const [saving, setSaving] = useState(false);
  const [version, setVersion] = useState(0);
  const change = useRef(onChange);
  const previous = useRef<string[]>([]);
  const observed = useRef("");
  useEffect(() => { change.current = onChange; }, [onChange]);
  function choose(id: string) {
    setSelected(id);
    setStopId("");
    setFilter("");
    setPage(0);
    setItems([]);
    setActionError("");
  }
  useEffect(() => {
    if (latest) { choose(latest); setOffset(0); setExpanded(true); }
  }, [latest]);
  useEffect(() => {
    let closed = false;
    let timer: number;
    async function load() {
      let delay = 10000;
      try {
        const list = summary.array().parse(await request("/publications?offset=" + offset));
        if (closed) return;
        const submitted = latest && latest !== observed.current && list.find(b => b.id === latest);
        if (submitted) observed.current = latest;
        if ((submitted && !ongoing(submitted.status)) ||
            previous.current.some(id => list.some(b => b.id === id && !ongoing(b.status)))) change.current();
        previous.current = list.filter(b => ongoing(b.status)).map(b => b.id);
        if (previous.current.length) delay = 3000;
        else if (!expanded) delay = 30000;
        setBatches(list);
        const current = list.find(b => b.id === selected) ?? list[0];
        if (expanded && current) {
          const url = "/publications/" + current.id + "?status=" + encodeURIComponent(filter) + "&offset=" + page * 50;
          const rows = result.array().parse(await request(url));
          if (!closed) setItems(rows);
        }
        if (!closed) setError("");
      } catch {
        if (!closed) { setError("Chưa tải được tiến độ đăng bán. Hệ thống sẽ tự kết nối lại."); setItems([]); }
      } finally {
        if (!closed) timer = window.setTimeout(() => void load(), delay);
      }
    }
    void load();
    return () => { closed = true; window.clearTimeout(timer); };
  }, [request, latest, selected, expanded, filter, offset, page, version]);

  const batch = batches.find(b => b.id === selected) ?? batches[0];
  if (!batch) return error || offset ? <div className="text-xs">{error} <button type="button" className={button}
    onClick={() => { setOffset(0); setVersion(v => v + 1); }}>Tải lại lịch sử</button></div> : null;
  const { counts, status, id } = batch;
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const left = (counts.queued ?? 0) + (counts.running ?? 0);
  const active = ongoing(status);
  const minutes = counts.completed && left ? Math.ceil(batch.seconds / counts.completed * left / 120) : 0;
  async function manage(action: string) {
    setSaving(true);
    setStopId("");
    setActionError("");
    try {
      await request("/publications/" + id + "/" + action, {});
      choose(id);
      setVersion(v => v + 1);
      change.current();
    } catch { setActionError("Không thực hiện được. Kiểm tra trạng thái lô và phiên bản sản phẩm."); }
    finally { setSaving(false); }
  }
  function control(action: string, label: string) {
    return <button type="button" className={button} disabled={saving || !!error} onClick={() => void manage(action)}>{label}</button>;
  }
  return <section aria-label="Lô đăng bán" className="space-y-2 rounded-xl border border-slate-200 p-3 text-xs dark:border-slate-700">
    <div className="flex flex-wrap items-center gap-3" role="status">
      <strong>Lô đăng bán · {batch.waitingFor && status === "running" ? "Chờ đến lượt" : labels[status]}</strong>
      {batch.waitingFor && <button type="button" className={button} onClick={() => {
        setOffset(0); setExpanded(true); choose(batch.waitingFor ?? "");
      }}>Xem lô phía trước</button>}
      <span>{date(batch.created)}</span>
      <span className="text-emerald-700 dark:text-emerald-400">{counts.completed ?? 0}/{total} đủ kênh</span>
      {active && <><progress aria-label="Tiến độ đăng" value={total - left} max={total} className="accent-emerald-600" />
        <span>Còn {left}{minutes && status === "running" && counts.running ? " · khoảng " + minutes + " phút" : ""}</span></>}
      {Object.entries(counts).filter(([s]) => !["queued","running","completed"].includes(s)).map(([s,n]) =>
        <button key={s} type="button" className="text-amber-700 underline dark:text-amber-300"
          onClick={() => { choose(id); setExpanded(true); setFilter(s); }}>{labels[s]} ({n})</button>)}
      <button type="button" className={button + " ml-auto"} onClick={() => { setExpanded(!expanded); choose(""); setOffset(0); }}>
        {expanded ? "Thu gọn" : "Chi tiết & lịch sử"}</button>
    </div>
    {(active || expanded) && <div className="flex flex-wrap items-center gap-2">
      {status === "running" && control("pause", "Tạm dừng")}
      {status === "paused" && control("resume", "Tiếp tục")}
      {active && status !== "stopping" && (stopId === id ? <>
        <span>Hủy phần chưa chạy, giữ kết quả đã đăng?</span>
        {control("stop", "Xác nhận dừng")}
        <button type="button" className={button} onClick={() => setStopId("")}>Quay lại</button>
      </> : <button type="button" className={button} onClick={() => setStopId(id)}>Dừng lô</button>)}
      {active && <span>Lô chạy lần lượt theo store. Mẫu đã bắt đầu sẽ hoàn tất khi tạm dừng.</span>}
      {!active && !!counts.uncertain && control("check", "Đối chiếu " + counts.uncertain + " mẫu")}
      {!active && !!counts.failed && control("retry", "Thử lại " + counts.failed + " Draft lỗi")}
      {!active && !!counts.partial && control("repair", "Sửa kênh cho " + counts.partial + " mẫu Active")}
    </div>}
    {(error || actionError) && <p role="alert" className="text-red-600">{error || actionError}</p>}
    {expanded && <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Lịch sử đăng bán" className={button + " max-w-full dark:bg-slate-900"} value={id} onChange={e => choose(e.target.value)}>
          {batches.map(b => <option key={b.id} value={b.id}>{date(b.created)} · {b.waitingFor && b.status === "running" ? "Chờ đến lượt" : labels[b.status]} · {b.id.slice(0,6)}</option>)}
        </select>
        {!!offset && <button type="button" className={button} onClick={() => { choose(""); setOffset(offset - 10); }}>Lô mới hơn</button>}
        {batches.length === 10 && <button type="button" className={button} onClick={() => { choose(""); setOffset(offset + 10); }}>Lô cũ hơn</button>}
        <select aria-label="Kết quả đăng" className={button + " dark:bg-slate-900"} value={filter}
          onChange={e => { choose(id); setFilter(e.target.value); }}>
          <option value="">Tất cả ({total})</option>
          {Object.keys(counts).map(key => <option key={key} value={key}>{labels[key]} ({counts[key]})</option>)}
        </select>
        <button type="button" className={button} disabled={!page} onClick={() => { setItems([]); setPage(page-1); }}>Trang trước</button>
        {page + 1}
        <button type="button" className={button} disabled={items.length <= 50} onClick={() => { setItems([]); setPage(page+1); }}>Trang sau</button>
      </div>
      <div className="max-h-56 divide-y overflow-y-auto">
        {items.slice(0,50).map(row => <div key={row.gid} className="flex flex-wrap gap-2 py-2">
          <span>{row.position + 1}. {row.title} · #{row.gid.split("/").pop()}</span><strong>{labels[row.status]}</strong>
          <span>{row.detail.reason}</span>
          {row.detail.failedChannels?.map(c => <span key={c.name} className="text-red-600">{c.name}</span>)}
          {!!row.detail.publishedChannels?.length && <span>Đã mở · {row.detail.publishedChannels.join(", ")}</span>}
          {!!row.detail.excludedChannels?.length && <span>Loại trừ · {row.detail.excludedChannels.join(", ")}</span>}
        </div>)}
      </div>
    </div>}
  </section>;
}

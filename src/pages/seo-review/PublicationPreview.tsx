import { useEffect, useRef, useState } from "react";
import { z } from "zod";

export interface PublishTarget {
  gid: string;
  title: string;
  image?: string;
  updatedAt: string;
  revision: number;
  hasCustomize: boolean;
  state: string;
  label: string;
}

export type PublicationRequest = (path: string, body?: unknown) => Promise<unknown>;

const plan = z.array(z.object({ id: z.string(), name: z.string(), shop: z.boolean() })).min(1);
const button = "rounded-lg border px-3 py-2 font-medium disabled:opacity-50";

export function PublicationPreview({ store, targets, request, onClose, onQueued }: {
  store: string;
  targets: PublishTarget[];
  request: PublicationRequest;
  onClose: () => void;
  onQueued: (id: string, gids: string[]) => void;
}): React.JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null);
  const [channels, setChannels] = useState<z.infer<typeof plan>>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [onlyPassed, setOnlyPassed] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  useEffect(() => {
    let closed = false;
    dialog.current?.showModal();
    void request("/publications/channels").then(value => {
      if (!closed) setChannels(plan.parse(value));
    }).catch(() => { if (!closed) setError("Không đọc được kênh bán. Hãy đóng và thử lại."); });
    return () => { closed = true; };
  }, [request]);
  const passed = targets.filter(t => t.state === "passed");
  const chosen = onlyPassed ? passed : targets;
  const customCount = chosen.filter(t => t.hasCustomize).length;
  const issues = chosen.filter(t => ["proposed", "attention"].includes(t.state)).length;
  const pending = chosen.length - issues - passed.length;
  const matches = chosen.filter(t => (t.title + " " + t.gid).toLowerCase().includes(query.trim().toLowerCase()));
  const valid = channels && (!customCount || channels.some(c => !c.shop)) && chosen.length > 0 && chosen.length <= 5000;
  async function confirm() {
    if (!valid || saving) return;
    setSaving(true);
    setError("");
    try {
      const items = chosen.map(({ gid, revision, updatedAt, hasCustomize }) => ({ gid, revision, updatedAt, hasCustomize }));
      const receipt = z.object({ id: z.string() }).parse(await request("/publications", { requestId, items, channels }));
      onQueued(receipt.id, items.map(t => t.gid));
    } catch (reason) {
      setError(reason instanceof Error && !(reason instanceof z.ZodError) && !(reason instanceof TypeError)
        ? reason.message : "Chưa nhận được xác nhận. Kiểm tra lịch sử hoặc gửi lại cùng lô này.");
      setSaving(false);
    }
  }
  return (
    <dialog ref={dialog} aria-labelledby="preview-heading" onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}
      className="m-auto max-h-[90dvh] w-[min(94vw,42rem)] rounded-xl bg-white text-sm text-slate-900 shadow-xl backdrop:bg-slate-950/40 dark:bg-slate-900 dark:text-white">
      <div className="space-y-3 p-5">
        <h2 id="preview-heading" className="text-lg font-semibold">Xác nhận đăng bán · {store}</h2>
        <p>Chuyển <strong>{chosen.length} Draft</strong> sang Active và mở bán trên các kênh sau</p>
        {channels ? <div className="space-y-2 rounded-lg bg-slate-50 p-3 text-xs leading-5 dark:bg-slate-800">
          {chosen.length > customCount && <p><strong>{chosen.length - customCount} không Customize</strong> · {channels.map(c => c.name).join(", ")}</p>}
          {customCount > 0 && <p><strong>{customCount} có Customize · loại Shop app</strong> · {channels.filter(c => !c.shop).map(c => c.name).join(", ") || "Không có kênh phù hợp"}</p>}
        </div> : !error && <p>Đang đọc kênh bán…</p>}
        {passed.length < targets.length && <label className="flex items-center gap-2">
          <input type="checkbox" checked={onlyPassed} disabled={saving || !passed.length}
            onChange={event => { setOnlyPassed(event.target.checked); setRequestId(crypto.randomUUID()); setError(""); }} />
          Chỉ đăng mẫu đã đạt ({passed.length})
        </label>}
        {(issues + pending) > 0 && <p className="text-amber-700 dark:text-amber-300">{issues} mẫu còn cảnh báo · {pending} mẫu chưa duyệt hoặc cần duyệt lại. Xác nhận sẽ đăng cả các mẫu này.</p>}
        <input aria-label="Tìm trong lô đăng" className="w-full rounded-lg border bg-transparent p-2" placeholder="Tìm tên hoặc ID trong lô đăng…" value={query}
          onChange={e => { setQuery(e.target.value); setLimit(50); }} />
        <div className="max-h-[32dvh] divide-y divide-slate-200 overflow-auto dark:divide-slate-700">
          {matches.slice(0, limit).map(t => <div key={t.gid} className="flex items-center gap-3 py-2">
            {t.image && <img src={t.image} alt="" loading="lazy" className="size-12 object-contain" />}
            <div className="min-w-0"><p className="line-clamp-2">{t.title}</p>
              <small>#{t.gid.split("/").pop()} · {t.label} · {t.hasCustomize ? "Có Customize" : "Không Customize"}</small></div>
          </div>)}
          {!matches.length && <p>Không có mẫu khớp.</p>}
          {limit < matches.length && <button type="button" className={button} onClick={() => setLimit(limit + 50)}>Xem thêm</button>}
        </div>
        <p className="text-xs">Tìm kiếm chỉ lọc bản xem trước. Lô chạy trên máy chủ, tự bỏ qua sản phẩm đã thay đổi.</p>
        {chosen.length > 5000 && <p role="alert">Chọn tối đa 5.000 mẫu mỗi lô.</p>}
        {error && <p role="alert" className="text-red-600">{error}</p>}
      </div>
      <div className="sticky bottom-0 flex justify-end gap-2 border-t bg-white p-4 dark:bg-slate-900">
        <button type="button" className={button} disabled={saving} onClick={onClose}>Hủy</button>
        <button type="button" className={button + " bg-emerald-700 text-white"} disabled={saving || !valid} onClick={() => void confirm()}>
          {saving ? "Đang gửi…" : "Xác nhận đăng " + chosen.length + " mẫu"}
        </button>
      </div>
    </dialog>
  );
}

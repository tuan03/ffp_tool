import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { readActiveStoreId } from "../shared/active-store";
import type { CustomGptClient, SeoQueueStore } from "../modules/custom-gpt-seo";

interface Profile {
  profileKey: string;
  displayName: string;
  variants: { price: number; currency?: string }[];
  isActive: boolean;
}
interface Photo {
  file: File;
  url: string;
  name?: string;
}
const field = "w-full rounded-lg border border-slate-300 bg-transparent p-3 dark:border-slate-600";
const button = "rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium hover:bg-blue-50 disabled:opacity-50 dark:hover:bg-slate-800";

async function send(url: string, body: Blob | string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { method: "POST", body,
    headers: { "Content-Type": typeof body === "string" ? "application/json" : body.type } });
  const parsed: unknown = await response.json();
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Phản hồi không hợp lệ.");
  const payload = parsed as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof payload.detail === "string" && response.status < 500
    ? payload.detail : "Không gửi được sản phẩm. Vui lòng thử lại.");
  return payload;
}

export function ManualProductPage({ client, base }: { client: CustomGptClient; base: string }) {
  const [stores, setStores] = useState<readonly SeoQueueStore[]>([]);
  const [storeId, setStore] = useState("");
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [key, setKey] = useState("");
  const [brief, setBrief] = useState("");
  const [auto, setAuto] = useState(true);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [zoom, setZoom] = useState("");
  const [message, setMessage] = useState("");
  const [progress, setProgress] = useState("");
  const [created, setCreated] = useState("");
  const [loading, setLoading] = useState(true);
  const request = useRef("");
  const urls = useRef(new Set<string>());
  const profile = profiles.find(p => p.profileKey === key);
  const busy = Boolean(progress);

  useEffect(() => {
    const active = urls.current;
    return () => active.forEach(url => URL.revokeObjectURL(url));
  }, []);
  useEffect(() => {
    let alive = true;
    void client.stores().then(rows => {
      if (!alive) return;
      setStores(rows);
      const last = readActiveStoreId(localStorage);
      setStore(rows.find(row => row.storeId === last)?.storeId ?? rows[0]?.storeId ?? "");
      if (!rows.length) setMessage("Chưa có store được kết nối.");
    }).catch(() => { if (alive) setMessage("Không tải được danh sách store."); });
    return () => { alive = false; };
  }, [client]);
  useEffect(() => {
    if (!storeId) return;
    const controller = new AbortController();
    setLoading(true);
    setMessage("");
    void (async () => {
      try {
        const response = await fetch("/api/product-profiles?storeId=" + encodeURIComponent(storeId), { signal: controller.signal });
        if (!response.ok) throw new Error();
        const payload: { profiles: Profile[] } = await response.json();
        const available = payload.profiles.filter(p => p.isActive && p.variants.length);
        if (!controller.signal.aborted) setProfiles(available);
      } catch {
        if (!controller.signal.aborted) setMessage("Không tải được hồ sơ sản phẩm.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [storeId]);

  function reset() {
    urls.current.forEach(url => URL.revokeObjectURL(url));
    urls.current.clear();
    setPhotos([]);
    setBrief("");
    setMessage("");
    request.current = "";
  }
  function add(files: FileList) {
    if (busy) return;
    setMessage("");
    setCreated("");
    const next = [...photos];
    for (const file of Array.from(files)) {
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 20 * 1024 * 1024 || !file.size) {
        setMessage("Đã bỏ qua ảnh sai định dạng hoặc vượt 20 MB.");
        continue;
      }
      if (next.length >= 20) { setMessage("Tối đa 20 ảnh."); break; }
      const url = URL.createObjectURL(file);
      urls.current.add(url);
      next.push({ file, url });
    }
    setPhotos(next);
  }
  function move(from: number, to: number) {
    if (busy || !photos[from] || from === to) return;
    const next = [...photos];
    next.splice(to, 0, ...next.splice(from, 1));
    setPhotos(next);
  }
  async function submit() {
    if (!profile || !brief.trim() || !photos.length || busy) return;
    setMessage("");
    setCreated("");
    try {
      request.current ||= Array.from(crypto.getRandomValues(new Uint8Array(16)), v => v.toString(16).padStart(2, "0")).join("");
      const endpoint = base + "/api/v1/manual-products/" + encodeURIComponent(storeId) + "/" + request.current;
      const images: string[] = [];
      for (const [index, photo] of photos.entries()) {
        setProgress("Đang gửi ảnh " + (index + 1) + "/" + photos.length);
        const name = photo.name ?? (await send(endpoint + "/images", photo.file)).name;
        if (typeof name !== "string") throw new Error("Không nhận được ảnh. Hãy thử lại.");
        if (images.includes(name)) throw new Error("Ảnh " + (index + 1) + " trùng với ảnh " + (images.indexOf(name) + 1) + ". Hãy bỏ bớt một ảnh.");
        images.push(name);
        setPhotos(rows => rows.map(row => row.url === photo.url ? { ...row, name } : row));
      }
      setProgress("Đang gửi sản phẩm…");
      const receipt = await send(endpoint, JSON.stringify({ images, profileKey: key, designBrief: brief.trim(), autoSyncAfterSeo: auto }));
      if (typeof receipt.sourceKey !== "string") throw new Error("Chưa xác nhận được lần gửi. Hãy thử lại.");
      setCreated(storeId);
      reset();
    } catch (error) {
      setMessage(error instanceof Error && !(error instanceof SyntaxError || error instanceof TypeError) ? error.message : "Chưa nhận được phản hồi. Bấm gửi lại để tiếp tục.");
    } finally { setProgress(""); }
  }
  return <main className="mx-auto max-w-5xl space-y-5 p-6">
    <h1 className="text-2xl font-semibold">Tạo sản phẩm</h1>
    <p className="text-sm text-slate-500">Mỗi lần nhập tạo một sản phẩm. Bạn giao máy và CLI trong SEO Queue.</p>
    {created && <p role="status" className="rounded-xl bg-emerald-50 p-4 text-emerald-800">Đã nhận sản phẩm để chuyển vào <Link className="underline" to={"/gpt-seo?source=manual&storeId=" + encodeURIComponent(created)}>SEO Queue</Link>.</p>}
    <fieldset disabled={busy} className="space-y-5 rounded-2xl border border-slate-200 p-5 dark:border-slate-700">
      <div className="grid gap-4 sm:grid-cols-2">
        <label>Store<select className={field} value={storeId} onChange={e => {
          setStore(e.target.value); setProfiles([]); setKey(""); setCreated(""); request.current = "";
          setPhotos(photos.map(({ file, url }) => ({ file, url })));
        }}>{stores.map(row => <option key={row.storeId} value={row.storeId}>{row.storeId}</option>)}</select></label>
        <label>Loại sản phẩm<select className={field} value={key} onChange={e => setKey(e.target.value)}>
          <option value="">{loading ? "Đang tải…" : profiles.length ? "Chọn hồ sơ" : "Chưa có hồ sơ có giá"}</option>
          {profiles.map(p => <option key={p.profileKey} value={p.profileKey}>{p.displayName}</option>)}</select></label>
      </div>
      {key === "preaureum_niv_engraved_bible_v1" && <p role="alert" className="text-amber-700">Dòng này cần form khắc tên, chưa hỗ trợ tạo từ ảnh.</p>}
      {profile && <p className="text-sm text-slate-500">Giá hồ sơ từ {Math.min(...profile.variants.map(v => v.price)).toFixed(2)} {profile.variants[0].currency ?? "USD"} · Biến thể theo hồ sơ và ảnh · Không tạo form cá nhân hóa</p>}
      <label className="block cursor-pointer rounded-xl border-2 border-dashed border-blue-300 p-7 text-center text-blue-600"
        onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); add(e.dataTransfer.files); }}>
        <strong>Thả ảnh vào đây hoặc chọn từ máy</strong>
        <span className="mt-1 block text-sm text-slate-500">JPG, PNG, WebP · 20 MB mỗi ảnh · {photos.length}/20 ảnh</span>
        <input type="file" className="sr-only" multiple accept="image/jpeg,image/png,image/webp" onChange={e => { if (e.target.files) add(e.target.files); e.target.value = ""; }} />
      </label>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-5">{photos.map((photo, index) =>
        <div key={photo.url} draggable onDragStart={e => e.dataTransfer.setData("text/plain", photo.url)}
          onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); move(photos.findIndex(p => p.url === e.dataTransfer.getData("text/plain")), index); }}
          className="rounded-lg border border-slate-200 p-2">
          <button type="button" className="w-full" onClick={() => setZoom(photo.url)}><img draggable={false} src={photo.url} alt={"Xem ảnh " + (index+1)} className="aspect-square w-full object-contain" /></button>
          <div className="flex justify-between text-xs">
            <button type="button" className="text-blue-600" onClick={() => move(index, 0)}>{index ? "Đặt làm chính" : "★ Ảnh chính"}</button>
            <button type="button" className="text-red-600" onClick={() => { URL.revokeObjectURL(photo.url); urls.current.delete(photo.url); setPhotos(photos.filter(row => row !== photo)); setMessage(""); }}>Xóa</button>
          </div>
        </div>)}</div>
      <label className="block">Mô tả sản phẩm hoặc ý tưởng thiết kế
        <textarea rows={4} maxLength={4000} className={field} value={brief} onChange={e => setBrief(e.target.value)} placeholder="Mô tả họa tiết, chủ đề hoặc thông điệp bằng tiếng Việt hoặc tiếng Anh…" />
      </label>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} />Tự động đồng bộ Shopify Draft sau SEO</label>
      {message && <p role="alert" className="text-sm text-red-600">{message}</p>}
      <div className="flex justify-end gap-3">
        <button type="button" className={button} onClick={() => { reset(); setCreated(""); }}>Làm mới</button>
        <button type="button" className="rounded-lg bg-blue-600 px-4 py-2 font-semibold text-white disabled:opacity-50" disabled={key === "preaureum_niv_engraved_bible_v1" || !profile || !brief.trim() || !photos.length} onClick={() => void submit()}>{progress || "Đưa vào SEO Queue"}</button>
      </div>
    </fieldset>
    {zoom && <dialog ref={node => { if (node && !node.open) node.showModal(); }} onClose={() => setZoom("")} className="m-auto rounded-xl p-4 backdrop:bg-black/60"><img className="max-h-[80vh]" src={zoom} alt="Ảnh sản phẩm" /><button type="button" className={button} onClick={() => setZoom("")}>Đóng</button></dialog>}
  </main>;
}

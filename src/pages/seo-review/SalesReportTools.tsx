import { useRef, useState } from "react";

import { AmazonAsinLink } from "../../shared/components/AmazonAsinLink";
import { AppIcon } from "../../shared/components/AppIcon";

import type { AmazonSalesClient, SalesRun } from "../../modules/amazon-crawler";

import { asinGroups, encodeReports, xrayPages } from "./amazon-sales";
import { DraftDialog } from "./DraftDialog";

const secondary = "inline-flex min-h-9 items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium hover:border-blue-400 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-900";
const primary = "inline-flex min-h-9 items-center justify-center gap-2 rounded-lg bg-blue-600 px-3 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50";
const field = "mt-1 min-h-10 w-full rounded-lg border border-slate-300 bg-transparent px-3 dark:border-slate-600";
const muted = "text-xs leading-5 text-slate-600 dark:text-slate-300";

interface ReportProps {
  run: SalesRun;
  client: AmazonSalesClient;
  onClose: () => void;
}

export function SalesExport({ run, client, onClose }: ReportProps): React.JSX.Element {
  const [missing, setMissing] = useState(Boolean(run.imported && run.covered < run.total));
  const [part, setPart] = useState(0);
  const [message, setMessage] = useState("");
  const groups = asinGroups(run.rows, missing);
  const pages = xrayPages(run.rows, missing);
  const count = groups.reduce((sum, group) => group.length + sum, 0);
  const codes = (groups[part] ?? []).join(" ");
  async function copy() {
    try {
      await navigator.clipboard.writeText(codes);
      setMessage("Đã sao chép nhóm " + (part + 1) + ".");
    } catch {
      setMessage("Trình duyệt chặn sao chép. Hãy chọn mã bên dưới và nhấn Ctrl+C.");
    }
  }
  return (
    <DraftDialog close={onClose} action={{ title: "Xuất ASIN cho Helium 10", content: (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <strong>{count} ASIN · {pages.length} trang Amazon</strong>
          {run.imported && <label className="flex items-center gap-2"><input type="checkbox" checked={missing}
            onChange={(event) => { setMissing(event.target.checked); setPart(0); setMessage(""); }} />
            Chỉ mã thiếu số bán</label>}
        </div>
        {count > 0 ? <>
          <section className="space-y-2">
            <h3 className="font-semibold">Xray trên Chrome</h3>
            <p className={muted}>Mở lần lượt từng trang, chạy Xray và xuất tất cả biến thể. Mỗi liên kết mở một ASIN đại diện cho nhóm.</p>
            <div className="grid max-h-44 gap-1 overflow-y-auto rounded-lg bg-slate-50 p-2 sm:grid-cols-2 dark:bg-slate-800">
              {pages.map((page) => <a key={page.asin} href={"https://www.amazon.com/dp/" + page.asin} target="_blank" rel="noreferrer"
                className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-blue-700 visited:text-purple-700 hover:underline dark:text-blue-300 dark:visited:text-purple-300">
                <span>{page.asin} ↗</span><span className={muted}>{page.count} ASIN</span>
              </a>)}
            </div>
          </section>
          <div className="border-t border-slate-200 pt-3 dark:border-slate-700">
            <h3 className="font-semibold">Danh sách cho Black Box</h3>
            <p className={muted}>Mở Products → Advanced → Product Identifiers. Dán từng nhóm mã hoặc tải file Excel lên.</p>
          </div>
          <a className={primary} href={client.exportLink(run.id, missing)} download>
            <AppIcon name="download" className="size-4" />{groups.length > 1 ? "Tải " + groups.length + " file Excel (.zip)" : "Tải Excel"}
          </a>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <select className={secondary} aria-label="Nhóm ASIN" value={part}
              onChange={(event) => { setPart(Number(event.target.value)); setMessage(""); }}>
              {groups.map((group, index) => <option key={group[0]} value={index}>Nhóm {index + 1} · {group.length} ASIN</option>)}
            </select>
            <button type="button" className={secondary} onClick={() => void copy()}><AppIcon name="copy" className="size-4" />Sao chép nhóm</button>
          </div>
          <div aria-label="Mã ASIN" role="group"
            className="max-h-28 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-xs leading-6 dark:border-slate-600 dark:bg-slate-950">
            {groups[part]?.map(asin => <span key={asin}><AmazonAsinLink asin={asin} amazon />{" "}</span>)}
          </div>
          <p className={muted} role="status">{message || "Tối đa 500 mã mỗi nhóm. Xuất báo cáo cùng ngày cho tất cả nhóm."}</p>
        </> : <p>Không có mã phù hợp để xuất. Mẫu bị thiếu liên kết với dữ liệu cào không có ASIN để tra cứu.</p>}
      </div>
    ) }} />
  );
}

interface ImportProps extends ReportProps {
  onSaved: (run: SalesRun) => void;
}

export function SalesImport({ run, client, onClose, onSaved }: ImportProps): React.JSX.Element {
  const [source, setSource] = useState<"xray" | "black_box">(run.source ?? "xray");
  const [day, setDay] = useState(run.asOf ?? new Date().toLocaleDateString("sv-SE"));
  const [files, setFiles] = useState<File[]>([]);
  const [generic, setGeneric] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);

  async function submit() {
    if (!confirmed || lock.current || !files.length || !day) return;
    lock.current = true;
    setSaving(true);
    setError("");
    try {
      const saved = await client.importReports(run.id, {
        source, asOf: day, allowGeneric: generic, files: await encodeReports(files),
      });
      onSaved(saved);
    } catch (failure) {
      setError(failure instanceof Error && failure.name !== "ZodError" ? failure.message : "Không đọc được báo cáo. Hãy kiểm tra lại file.");
    } finally {
      lock.current = false;
      setSaving(false);
    }
  }

  return (
    <DraftDialog close={() => { if (!lock.current) onClose(); }} action={{ title: "Nhập báo cáo Helium 10", content: (
      <fieldset className="min-w-0 space-y-4" disabled={saving}>
        <div className="grid gap-3 sm:grid-cols-2">
          <label>Nguồn báo cáo
            <select className={field} value={source} disabled={!!run.source}
              onChange={(event) => { setSource(event.target.value === "xray" ? "xray" : "black_box"); setGeneric(false); setConfirmed(false); }}>
              <option value="xray">Xray trên Chrome</option><option value="black_box">Black Box</option>
            </select>
          </label>
          <label>Ngày chốt số liệu
            <input type="date" className={field} value={day} disabled={!!run.asOf} max={new Date().toLocaleDateString("sv-SE")}
              onChange={(event) => { setDay(event.target.value); setConfirmed(false); }} />
          </label>
        </div>
        <label className="block rounded-xl border border-dashed border-blue-300 bg-blue-50/60 p-4 dark:border-slate-600 dark:bg-slate-800">
          <strong>Chọn báo cáo CSV hoặc XLSX</strong>
          <input type="file" multiple accept=".csv,.xlsx" className="mt-2 block w-full text-xs file:mr-3 file:rounded-md file:bg-white file:px-3 file:py-2 file:text-blue-700"
            onChange={(event) => { setFiles(Array.from(event.target.files ?? [])); setConfirmed(false); setGeneric(false); setError(""); }} />
          <span className={muted}>Tối đa 30 file, tổng 12 MB. FFP đọc trang tính đầu tiên của mỗi file.</span>
        </label>
        <p className={muted}>Dùng cột ASIN và ASIN Sales. Parent Level Sales chỉ để tham khảo. Nếu báo cáo thuộc ngày khác, hãy tạo lô mới.</p>
        <label className="flex items-start gap-2"><input type="checkbox" className="mt-1.5 shrink-0" checked={generic}
          onChange={(event) => setGeneric(event.target.checked)} />
          Cho phép dùng cột Sales hoặc Monthly Sales. Tôi đã kiểm tra đây là số bán riêng của từng ASIN.</label>
        <label className="flex items-start gap-2 font-medium"><input type="checkbox" className="mt-1.5 shrink-0" checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)} />
          Tôi xác nhận các file cùng kỳ 30 ngày, cùng ngày chốt, thuộc Amazon US và dùng USD.</label>
        {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
        <button className={primary} type="button" disabled={!confirmed || !files.length || !day || saving}
          onClick={() => void submit()}>{saving ? "Đang đối chiếu…" : "Nhập và xếp hạng"}</button>
      </fieldset>
    ) }} />
  );
}

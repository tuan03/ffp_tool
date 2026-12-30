import { useState } from "react";

import { chooseDrafts } from "./draft-selection";

const button = "min-h-8 rounded-md border border-slate-200 px-2 text-xs font-medium enabled:hover:border-blue-500 disabled:opacity-40 dark:border-slate-700";
const field = button + " w-20 bg-transparent";

export function QuickSelection({ rows, selected, ready, passed, onChange, disabled = false }: {
  rows: readonly { gid: string }[];
  selected: readonly string[];
  ready: (gid: string) => boolean;
  passed: (gid: string) => boolean;
  onChange: (ids: string[]) => void;
  disabled?: boolean;
}): React.JSX.Element {
  const [start, setStart] = useState("1");
  const [end, setEnd] = useState("200");
  const available = rows.map(row => row.gid).filter(ready);
  const passedIds = available.filter(passed);
  const valid = Number.isInteger(+start) && Number.isInteger(+end) && +start >= 1 && +start <= +end && +start <= rows.length;
  const rangeIds = valid ? rows.slice(+start - 1, +end).map(r => r.gid).filter(ready) : [];
  return <details className="relative text-xs">
    <summary className={button + " flex cursor-pointer items-center gap-2"}>Chọn nhanh ▾</summary>
    <fieldset disabled={disabled || !available.length}
      className="mt-2 flex max-w-full flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
      <span className="w-full">Theo bộ lọc trên mọi trang · {available.length}/{rows.length} mẫu có thể chọn · Giữ Shift khi tích để chọn liên tiếp.</span>
      <button className={button} type="button" onClick={() => onChange(chooseDrafts(selected, available, "add"))}>Tất cả ({available.length})</button>
      <button className={button} type="button" disabled={!passedIds.length}
        onClick={() => onChange(chooseDrafts(selected, passedIds, "add"))}>Thêm mẫu đạt ({passedIds.length})</button>
      {[50,100,200].map(n => <button key={n} type="button" className={button}
        onClick={() => onChange(chooseDrafts(selected, rows.slice(0,n).map(row => row.gid).filter(ready), "add"))}>{n} đầu</button>)}
      <button className={button} type="button" onClick={() => onChange(chooseDrafts(selected, available, "invert"))}>Đảo chọn</button>
      <button className={button} type="button" onClick={() => onChange(chooseDrafts(selected, available, "remove"))}>Bỏ chọn trong bộ lọc</button>
      <div className="flex w-full flex-wrap items-center gap-2">
        <label>Từ số <input type="number" className={field} min={1} max={rows.length} value={start} onChange={e => setStart(e.target.value)} /></label>
        <label>đến <input type="number" className={field} min={1} value={end} onChange={e => setEnd(e.target.value)} /></label>
        <button type="button" className={button} disabled={!rangeIds.length} onClick={() => onChange(chooseDrafts(selected, rangeIds, "add"))}>Chọn khoảng ({rangeIds.length})</button>
      </div>
    </fieldset>
  </details>;
}

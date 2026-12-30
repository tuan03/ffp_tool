import { useState } from "react";

import type { SalesCard } from "./amazon-sales";
import { rankedSelection } from "./draft-selection";
import { QuickSelection } from "./QuickSelection";

interface RankedRow { gid: string; rank: number | null }

export function RankedSelection({ rows, filtered, cards, manual, selection, disabled, onTop, onChange }: {
  rows: readonly RankedRow[];
  filtered: readonly RankedRow[];
  cards: ReadonlyMap<string, SalesCard>;
  manual: ReadonlyMap<string, boolean>;
  selection: Set<string>;
  disabled: boolean;
  onTop: (ids: Set<string>) => void;
  onChange: (ids: string[]) => void;
}): React.JSX.Element {
  const [count, setCount] = useState("100");
  const ready = (gid: string) => !!cards.get(gid)?.ready;
  const top = new Set(rankedSelection(rows, +count, ready));
  for (const row of rows) {
    if (manual.get(row.gid) && ready(row.gid)) top.add(row.gid);
    else if (manual.get(row.gid) === false) top.delete(row.gid);
  }
  const hidden = selection.size - filtered.filter(row => selection.has(row.gid)).length;
  return <div className="flex flex-wrap items-center gap-2 text-xs">
    <label>Top toàn lô <input type="number" value={count} min={1} max={5000}
      className="h-8 w-20 rounded-md border bg-transparent px-2" onChange={e => setCount(e.target.value)} /> mẫu</label>
    <button type="button" className="h-8 rounded-md border px-2 font-medium disabled:opacity-50"
      disabled={disabled || !Number.isInteger(+count) || +count < 1 || +count > 5000 || !top.size}
      onClick={() => onTop(top)}>Chọn theo hạng ({top.size})</button>
    <QuickSelection rows={filtered} selected={[...selection]} ready={ready} passed={gid => cards.get(gid)?.state === "passed"}
      onChange={onChange} disabled={disabled} />
    {hidden > 0 && <span className="text-amber-700 dark:text-amber-300">Có {hidden} mẫu đã chọn ngoài bộ lọc. Đăng bán áp dụng cho toàn bộ lựa chọn khả dụng.</span>}
  </div>;
}

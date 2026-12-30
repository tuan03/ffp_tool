import { useRef, useState } from "react";

import { AmazonAsinLink } from "../../shared/components/AmazonAsinLink";
import { AppIcon } from "../../shared/components/AppIcon";

import type { RankedDraft } from "../../modules/amazon-crawler";

import type { SalesCard } from "./amazon-sales";
import { selectionSpan } from "./draft-selection";
import { CopyProductId } from "./CopyProductId";

const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 });
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const amount = (value: number | null | undefined) => value == null ? "—" : number.format(value);
const revenue = (value: number | null | undefined) => value == null ? "—" : usd.format(value);
const muted = "text-xs leading-5 text-slate-500 dark:text-slate-400";
const missingLabels = {
  missing: "Thiếu số bán",
  partial: "Thiếu một số size hoặc biến thể",
  parent: "Chỉ có số liệu chung",
  summary: "Chỉ có số liệu Product Summary",
  customers: "Chưa có số bán riêng",
  unlinked: "Thiếu liên kết ASIN gốc",
  incomplete: "Dữ liệu cào thiếu biến thể",
  ambiguous: "ASIN trùng với mẫu khác",
  complete: "Đủ số liệu",
};

interface LedgerProps {
  rows: readonly RankedDraft[];
  cards: ReadonlyMap<string, SalesCard>;
  selection: ReadonlySet<string>;
  top: number;
  imported: boolean;
  page: number;
  onPage: (next: number) => void;
  onToggle: (ids: string[], checked: boolean) => void;
  onInspect: (gid: string) => void;
}

function Evidence({ row, top }: { row: RankedDraft; top: number }): React.JSX.Element {
  return (
    <div className="space-y-3 bg-slate-50 px-4 py-3 text-xs dark:bg-slate-950">
      <p className="font-medium">
        {row.rank !== null
          ? "Hạng " + row.rank + (row.rank <= top ? " trong nhóm đề xuất" : " ngoài nhóm đề xuất") +
            " · " + amount(row.units) + " sản phẩm ước tính từ " + row.entries.length + " ASIN riêng trong 30 ngày."
          : missingLabels[row.reason] + ". Mẫu này vẫn có thể chọn thủ công."}
      </p>
      {row.entries.length > 0 && <div className="max-h-60 overflow-auto">
        <table className="w-full min-w-[32rem] text-right tabular-nums">
          <thead className="text-slate-600 dark:text-slate-300"><tr>
            <th className="pb-2 text-left">ASIN nguồn</th><th>Số bán riêng</th><th>Doanh thu</th><th>Thay đổi</th><th>Số bán nhóm</th>
          </tr></thead>
          <tbody>{row.entries.map((entry) => (
            <tr key={entry.asin} className="border-t border-slate-200 dark:border-slate-700">
              <td className="py-2 pr-3 text-left"><AmazonAsinLink asin={entry.asin} amazon /><CopyProductId asin={entry.asin} /></td>
              <td>{amount(entry.units)}</td><td>{revenue(entry.revenue)}</td>
              <td>{entry.trend == null ? "—" : amount(entry.trend) + "%"}</td>
              <td>{amount(entry.parentUnits)}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>}
      <p className={muted}>Số bán nhóm chỉ để tham khảo. Nếu số bán bằng nhau, FFP so doanh thu khi cả nhóm đủ dữ liệu, sau đó dùng mã Shopify.</p>
    </div>
  );
}

export function SalesLedger({ rows, cards, selection, top, imported, page, onPage, onToggle, onInspect }: LedgerProps): React.JSX.Element {
  const anchor = useRef("");
  const [expanded, setExpanded] = useState("");
  const pages = Math.max(1, Math.ceil(rows.length / 40));
  const current = Math.min(page, pages);
  const pageRows = rows.slice((current - 1) * 40, current * 40);
  const pageIds = pageRows.filter((row) => cards.get(row.gid)?.ready).map((row) => row.gid);
  const pageSelected = pageIds.filter((gid) => selection.has(gid)).length;
  const layout = "grid grid-cols-[1.2rem_2rem_minmax(0,1fr)_5rem] items-center gap-2 px-3 sm:px-4 lg:grid-cols-[1.3rem_2.5rem_minmax(0,1fr)_7rem_7.5rem_6rem_8rem_2rem] lg:gap-3";
  const pageButton = "rounded-md border border-slate-200 px-3 py-1.5 font-medium disabled:opacity-40 dark:border-slate-700";
  return (
    <div className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900">
      <div className={layout + " bg-slate-50 py-3 text-xs font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300"}>
        <input type="checkbox" aria-label="Chọn trang hiện tại" className="size-4 accent-blue-600" disabled={!pageIds.length}
          ref={(node) => { if (node) node.indeterminate = pageSelected > 0 && pageSelected < pageIds.length; }}
          checked={pageIds.length > 0 && pageSelected === pageIds.length}
          onChange={(event) => onToggle(pageIds, event.target.checked)} />
        <span>Hạng</span><span>Mẫu sản phẩm</span><span className="text-right">Bán / 30 ngày</span>
        <span className="hidden text-right lg:block">Doanh thu</span><span className="hidden text-right lg:block">Thay đổi</span>
        <span className="hidden pl-2 lg:block">Kiểm duyệt</span>
      </div>
      {!pageRows.length && <p className="px-4 py-12 text-center text-slate-500">Không có mẫu phù hợp. Hãy đổi bộ lọc hoặc từ khóa.</p>}
      {pageRows.map((row) => {
        const card = cards.get(row.gid);
        const title = card?.title || row.title;
        const selected = selection.has(row.gid);
        const isTop = row.rank !== null && row.rank <= top;
        const details = expanded === row.gid;
        const trend = row.trend;
        const stateTone = card?.state === "passed" ? "text-emerald-700 dark:text-emerald-400" :
          ["attention", "uncertain", "proposed", "stale"].includes(card?.state ?? "") ? "text-amber-700 dark:text-amber-400" :
            "text-slate-500 dark:text-slate-400";
        return (
          <div className="border-t border-slate-100 dark:border-slate-800" key={row.gid}>
            <div className={layout + " min-h-20 py-3 tabular-nums " + (selected ? "bg-blue-50/75 dark:bg-blue-950/40" : "hover:bg-slate-50/70 dark:hover:bg-slate-800/50")}>
              <input type="checkbox" aria-label={"Chọn " + title} className="size-4 accent-blue-600" checked={selected}
                disabled={!selected && !card?.ready} onChange={event => {
                  const start = (event.nativeEvent as MouseEvent).shiftKey ? anchor.current : "";
                  const checked = event.target.checked;
                  onToggle(selectionSpan(rows, start, row.gid, gid => !checked || !!cards.get(gid)?.ready), checked);
                  anchor.current = row.gid;
                }} />
              <span className={isTop ? "font-semibold text-blue-700 dark:text-blue-300" : muted}>{row.rank ?? "—"}</span>
              <div className="flex min-w-0 items-center gap-3">
                {card?.image && <img className="size-9 shrink-0 rounded-md bg-white object-contain sm:size-14" src={card.image} alt="" loading="lazy" />}
                <div className="min-w-0">
                  <button type="button" className="line-clamp-2 text-left text-sm font-semibold leading-5 text-slate-900 hover:text-blue-700 dark:text-white"
                    aria-expanded={details} onClick={() => setExpanded(details ? "" : row.gid)}>{title}</button>
                  <div className="flex flex-wrap items-center gap-x-2 text-xs leading-5">
                    {row.entries.length === 1 ? (
                      <span className="inline-flex items-center">
                        <AmazonAsinLink asin={row.entries[0].asin} amazon />
                        <CopyProductId asin={row.entries[0].asin} />
                      </span>
                    ) : (
                      <button className="text-blue-700 hover:underline dark:text-blue-300" type="button"
                        onClick={() => setExpanded(details ? "" : row.gid)} aria-expanded={details}>
                        {row.entries.length} ASIN
                      </button>
                    )}
                    <CopyProductId gid={row.gid} />
                    {isTop && <span className="font-medium text-emerald-700 dark:text-emerald-400">Đề xuất</span>}
                    {row.reason !== "complete" && (imported || row.reason !== "missing") && <span className="text-amber-700 dark:text-amber-400">{missingLabels[row.reason]}</span>}
                    {card && <button type="button" className="text-slate-500 underline-offset-2 hover:underline dark:text-slate-300" onClick={() => onInspect(row.gid)}>Xem Draft</button>}
                  </div>
                  <p className={"text-xs lg:hidden " + stateTone}>{card?.label ?? "Không khả dụng"}</p>
                </div>
              </div>
              <div className="text-right">
                <span className="font-semibold">{amount(row.units)}</span>
                <div className="text-xs text-slate-500 lg:hidden">{revenue(row.revenue)}</div>
              </div>
              <span className="hidden text-right lg:block">{revenue(row.revenue)}</span>
              <span className={"hidden text-right text-xs font-medium lg:block " + (trend == null || !trend ? muted : trend > 0 ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400")}>
                {trend == null ? "—" : (trend > 0 ? "+" : "") + amount(trend) + "%"}
              </span>
              <span className={"hidden pl-2 text-xs font-medium lg:block " + stateTone}>{card?.label ?? "Không khả dụng"}</span>
              <button type="button" aria-label={"Chi tiết số bán " + title} aria-expanded={details}
                className="hidden rounded p-2 hover:bg-slate-100 lg:block dark:hover:bg-slate-700" onClick={() => setExpanded(details ? "" : row.gid)}>
                <AppIcon name="chevron" className={"size-4 " + (details ? "rotate-90" : "")} />
              </button>
            </div>
            {details && <Evidence row={row} top={top} />}
          </div>
        );
      })}
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 px-4 py-3 text-xs dark:border-slate-700">
        <span>{rows.length} sản phẩm · Trang {current}/{pages}</span>
        <div className="flex gap-2">
          <button type="button" className={pageButton} disabled={current <= 1} onClick={() => onPage(current - 1)}>Trang trước</button>
          <button type="button" className={pageButton} disabled={current >= pages} onClick={() => onPage(current + 1)}>Trang sau</button>
        </div>
      </footer>
    </div>
  );
}

import { getSyncDates } from "./sync-date";
import type { SyncDateFilter } from "./sync-date";

interface SyncDatePickerProps {
  filter: SyncDateFilter;
  onChange: (filter: SyncDateFilter) => void;
  disabled?: boolean;
}

const control =
  "h-8 min-w-0 rounded-lg border border-slate-200 bg-white px-2 text-xs font-medium text-slate-800 shadow-2xs focus-visible:outline-blue-500 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100";

export function SyncDatePicker({ filter, onChange, disabled }: SyncDatePickerProps): React.JSX.Element {
  function handlePreset(value: string) {
    if (value === "custom") onChange({ preset: value, ...getSyncDates(filter, new Date()) });
    else if (value === "all" || value === "today" || value === "week" || value === "month") onChange({ preset: value });
  }

  return (
    <fieldset disabled={disabled} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 text-xs text-slate-600 dark:text-slate-300">
      <label className="flex flex-wrap items-center gap-2" title="Lọc theo ngày FFP đồng bộ sản phẩm lên Shopify">
        <span>Ngày sync<span className="max-[350px]:sr-only"> lên Shopify</span></span>
        <select className={control} value={filter.preset} onChange={(event) => handlePreset(event.target.value)}>
          <option value="all">Tất cả</option>
          <option value="today">Hôm nay</option>
          <option value="week">7 ngày qua</option>
          <option value="month">30 ngày qua</option>
          <option value="custom">Tùy chỉnh</option>
        </select>
      </label>
      {filter.preset === "custom" && (
        <>
          <label className="flex items-center gap-1.5">
            Từ
            <input type="date" className={control} value={filter.since} max={filter.until}
              onChange={(event) => onChange({ ...filter, since: event.target.value })} />
          </label>
          <label className="flex items-center gap-1.5">
            Đến
            <input type="date" className={control} value={filter.until} min={filter.since}
              onChange={(event) => onChange({ ...filter, until: event.target.value })} />
          </label>
          {filter.since && filter.until && filter.since > filter.until && (
            <p role="alert" className="text-red-700 dark:text-red-300">Ngày bắt đầu phải trước hoặc trùng ngày kết thúc.</p>
          )}
        </>
      )}
    </fieldset>
  );
}

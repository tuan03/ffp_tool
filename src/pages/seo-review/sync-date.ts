export interface SyncDates {
  since: string;
  until: string;
}

export type SyncDateFilter =
  | { preset: "all" | "today" | "week" | "month" }
  | ({ preset: "custom" } & SyncDates);

// Compare calendar days in the operator's time zone, including both ends of a range.
function localDay(date: Date): string {
  return date.toLocaleDateString("sv-SE");
}

export function getSyncDates(filter: SyncDateFilter, today: Date): SyncDates {
  if (filter.preset === "all") return { since: "", until: "" };
  if (filter.preset === "custom") return { since: filter.since, until: filter.until };
  const days = { today: 1, week: 7, month: 30 }[filter.preset];
  const start = new Date(today);
  start.setDate(start.getDate() - days + 1);
  return { since: localDay(start), until: localDay(today) };
}

export function matchesSyncDates(synced: string, { since, until }: SyncDates): boolean {
  if (!since && !until) return true;
  const date = localDay(new Date(synced));
  return (!since || date >= since) && (!until || date <= until);
}

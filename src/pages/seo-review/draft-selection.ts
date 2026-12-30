export type SelectionMode = "range" | "add" | "remove" | "invert";

export function selectionSpan(
  rows: readonly { gid: string }[], anchor: string, target: string, ready: (gid: string) => boolean,
): string[] {
  const first = anchor ? rows.findIndex(row => row.gid === anchor) : -1;
  const last = rows.findIndex(row => row.gid === target);
  if (last < 0) return [];
  if (first < 0) return ready(target) ? [target] : [];
  return rows.slice(Math.min(first, last), Math.max(first, last) + 1).map(row => row.gid).filter(ready);
}

export function chooseDrafts(
  previous: readonly string[], ids: readonly string[], mode: SelectionMode, start = 1, end = ids.length,
): string[] {
  const next = new Set(previous);
  if (mode === "range" && (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start)) return [...next];
  for (const gid of mode === "range" ? ids.slice(start - 1, end) : ids) {
    if (mode === "remove" || (mode === "invert" && next.has(gid))) next.delete(gid);
    else next.add(gid);
  }
  return [...next];
}

export function rankedSelection(
  rows: readonly { gid: string; rank: number | null }[], count: number, ready: (gid: string) => boolean,
): string[] {
  return rows.filter(({rank, gid}) => rank !== null && rank > 0 && rank <= count && ready(gid)).map(row => row.gid);
}

export function restoreSelection(key: string): string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(list) ? [...new Set(list.filter((id): id is string => typeof id === "string"))] : [];
  } catch { return []; }
}

export function storeSelection(key: string, ids: readonly string[]): void {
  try {
    if (ids.length) localStorage.setItem(key, JSON.stringify(ids));
    else localStorage.removeItem(key);
  } catch { /* Private browsing may disable persistence. */ }
}

import type { RankedDraft, SalesSummary } from "../../modules/amazon-crawler";

export function shouldRefreshSalesMachines(
  machines: readonly { agent: string; ready: boolean; busy: boolean; profiles: readonly { id: string }[] }[],
  target: string,
): boolean {
  return !machines.some(machine => machine.ready && !machine.busy &&
    machine.profiles.some(profile => !target || machine.agent + "/" + profile.id === target));
}

export interface SalesCard {
  title: string;
  image?: string | null;
  state: string;
  label: string;
  ready: boolean;
}

export type SalesMode = SalesSummary["scope"]["mode"];

export interface SalesScope {
  filtered: string[];
  selection: string[];
  defaultMode: SalesMode;
}

export function matchesSalesFilters(
  row: Pick<RankedDraft, "units" | "revenue" | "trend">,
  filters: Record<"units" | "revenue" | "trend", string>,
): boolean {
  for (const key of ["units", "revenue", "trend"] as const) {
    const amount = row[key];
    if (filters[key] && (amount == null || amount < Number(filters[key]))) return false;
  }
  return true;
}

export function summarizeSalesScope(
  rows: readonly Pick<RankedDraft, "gid" | "source">[],
  selected: readonly string[],
  isDraft: (gid: string) => boolean,
  source: "amazon" | "etsy" = "amazon",
): SalesScope {
  const filtered = rows.filter((row) => row.source.toLowerCase().startsWith(source + ":") && isDraft(row.gid)).map((row) => row.gid);
  const selection = new Set(selected);
  return {
    filtered,
    selection: filtered.filter((gid) => selection.has(gid)),
    // An explicit selection of Etsy products must never turn into an all-Amazon batch.
    defaultMode: selection.size ? "selection" : "filtered",
  };
}

export function proposedCount(total: number, covered: number, percent: number): number {
  return Math.min(covered, Math.ceil((total * percent) / 100));
}

export function selectTop(
  rows: readonly Pick<RankedDraft, "gid" | "rank">[],
  top: number,
  manual: ReadonlyMap<string, boolean>,
): Set<string> {
  return new Set(rows.filter((row) => manual.get(row.gid) ?? (row.rank !== null && row.rank <= top)).map((row) => row.gid));
}

export function salesTargets(
  rows: readonly Pick<RankedDraft, "gid">[],
  selection: ReadonlySet<string>,
  ready: (gid: string) => boolean,
): { ids: string[]; blocked: number; remaining: number } {
  const available = rows.map((row) => row.gid).filter((gid) => selection.has(gid) && ready(gid));
  return { ids: available, blocked: selection.size - available.length, remaining: 0 };
}

export function asinGroups(rows: readonly Pick<RankedDraft, "entries">[], missing: boolean): string[][] {
  const asins = new Set<string>();
  for (const row of rows) {
    for (const entry of row.entries) {
      if (!missing || entry.units == null) asins.add(entry.asin);
    }
  }
  const groups: string[][] = [];
  const list = Array.from(asins).sort();
  for (let offset = 0; offset < list.length; offset += 500) groups.push(list.slice(offset, offset + 500));
  return groups;
}

export function xrayPages(
  rows: readonly Pick<RankedDraft, "source" | "entries" | "parentAsin">[],
  missing: boolean,
): { asin: string; count: number }[] {
  const families = new Map<string, Set<string>>();
  for (const row of rows) {
    const family = row.parentAsin ?? /^amazon:([a-z0-9]{10}):/i.exec(row.source)?.[1].toUpperCase();
    for (const { asin, units } of row.entries) {
      if (missing && units != null) continue;
      const codes = families.get(family ?? asin) ?? new Set<string>();
      codes.add(asin);
      families.set(family ?? asin, codes);
    }
  }
  return Array.from(families.values(), (codes) => ({ asin: Array.from(codes)[0], count: codes.size }));
}

export async function encodeReports(files: readonly File[]): Promise<{ name: string; content: string }[]> {
  if (!files.length || files.length > 30 || files.some((file) => !/\.(csv|xlsx)$/i.test(file.name))) {
    throw new Error("Chọn từ 1 đến 30 file CSV hoặc XLSX.");
  }
  if (files.reduce((size, file) => size + file.size, 0) > 12 * 1024 * 1024) {
    throw new Error("Tổng dung lượng tối đa 12 MB. Hãy chia nhỏ lô báo cáo.");
  }
  return Promise.all(files.map((file) => new Promise<{name: string; content: string}>((resolve, reject) => {
    const reader = new FileReader();
    const fail = () => reject(new Error("Không thể đọc file báo cáo. Hãy chọn lại file."));
    reader.onerror = fail;
    reader.onload = () => {
      if (typeof reader.result !== "string" || !reader.result.split(",")[1]) return fail();
      resolve({ name: file.name, content: reader.result.split(",")[1] });
    };
    reader.readAsDataURL(file);
  })));
}

import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";

import { AmazonAsinLink } from "../../shared/components/AmazonAsinLink";
import { AppIcon } from "../../shared/components/AppIcon";

import { EtsySalesPanel } from "./EtsySalesPanel";
import { AmazonSalesPanel } from "./AmazonSalesPanel";
import type { SalesView } from "./AmazonSalesPanel";
import { summarizeSalesScope } from "./amazon-sales";
import type { SalesCard } from "./amazon-sales";
import { selectDraftScope } from "./draft-visibility";
import { CopyProductId } from "./CopyProductId";
import { DraftDialog } from "./DraftDialog";
import type { DialogAction } from "./DraftDialog";
import { SyncDatePicker } from "./SyncDatePicker";
import { getSyncDates, matchesSyncDates } from "./sync-date";
import type { SyncDateFilter } from "./sync-date";

const finding = z.object({
  id: z.string(),
  code: z.string(),
  field: z.string(),
  severity: z.enum(["critical", "high", "medium", "suggestion"]),
  image: z.string().optional(),
  position: z.number().optional(),
  evidence: z.string(),
  suggestion: z.string(),
  before: z.string().optional(),
  after: z.string().optional(),
});
const variantPresetSchema = z.object({
  id: z.string(),
  label: z.string(),
  variantCount: z.number(),
  priceRange: z.string().default(""),
  productOptions: z.array(z.object({ name: z.string(), values: z.array(z.string()) })).default([]),
  variants: z.array(z.object({ title: z.string(), price: z.string() })).default([]),
});
const draft = z.object({
  gid: z.string(),
  deleting: z.boolean().optional(),
  title: z.string(),
  synced: z.string(),
  source: z.string(),
  status: z.string(),
  revision: z.number(),
  report: z.object({
    summary: z.string().optional(),
    findings: z.array(finding).default([]),
    collections: z.array(z.string()).optional(),
    image: z.string().nullish(),
    versioned: z.boolean().optional(),
    variantPresets: z.array(variantPresetSchema).optional(),
  }),
});
const catalogSchema = z.object({
  version: z.string().optional(),
  rows: z.array(draft),
  rules: z.array(z.object({ id: z.string(), scope: z.string(), text: z.string() })),
  presets: z.array(variantPresetSchema).default([]),
});
const fleetSchema = z.object({
  machines: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      enabled: z.boolean(),
      audit: z.boolean().optional(),
      lanes: z.array(
        z.object({
          runner: z.string(),
          model: z.string(),
          effort: z.string().nullish(),
          reason: z.string().nullish(),
          busyStore: z.string().nullish(),
        }),
      ),
    }),
  ),
  batches: z.array(
    z.object({
      id: z.string(),
      audit: z.boolean().optional(),
      total: z.number(),
      status: z.string(),
      reason: z.string(),
      agentName: z.string(),
      runner: z.string(),
      reservedJobIds: z.array(z.string()),
      outcomes: z.array(z.object({ status: z.string(), reason: z.string() })),
    }),
  ),
});
const detailSchema = draft.extend({
  snapshot: z.record(z.string(), z.unknown()),
  history: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      at: z.number(),
      payload: z.record(z.string(), z.unknown()),
    }),
  ),
});
const batchApplySchema = z.object({
  applied: z.array(z.string()),
  skipped: z.array(z.object({ gid: z.string(), reason: z.string() })),
  failed: z.array(z.object({ gid: z.string(), reason: z.string() })),
});
const batchDeleteSchema = z.object({
  deleted: z.array(z.string()),
  skipped: z.array(z.object({ gid: z.string(), reason: z.string() })),
  failed: z.array(z.object({ gid: z.string(), reason: z.string() })),
});
const publishResultSchema = z.object({
  published: z.boolean().optional(),
  hasCustomize: z.boolean().optional(),
  publicationStatus: z.string().optional(),
  publishedChannels: z.array(z.string()).default([]),
  excludedChannels: z.array(z.string()).default([]),
  failedChannels: z.array(z.object({ name: z.string(), error: z.string() })).default([]),
});
const singlePublishSchema = draft.extend({
  publishResult: publishResultSchema.optional(),
});
const batchPublishSchema = z.object({
  published: z.array(z.string()),
  skipped: z.array(z.object({ gid: z.string(), reason: z.string() })),
  failed: z.array(z.object({ gid: z.string(), reason: z.string() })),
  withCustomize: z.number().default(0),
  withoutCustomize: z.number().default(0),
  partialChannels: z
    .array(z.object({ gid: z.string(), failedChannels: z.array(z.object({ name: z.string(), error: z.string() })) }))
    .default([]),
});

type Row = z.infer<typeof draft>;
type Finding = z.infer<typeof finding>;
type VariantPreset = z.infer<typeof variantPresetSchema>;
type PlannedMode = "apply" | "preset" | "feedback" | "keep";
interface PlannedDecision {
  readonly mode: PlannedMode;
  readonly note: string;
  readonly presetId?: string;
}
type ProductPlan = Record<string, PlannedDecision>;
type SavingPhase = "updating" | "feedback" | "publishing" | "deleting";
const ADVISORY_ONLY_FIELDS = new Set([
  "customize",
  "price",
  "category",
  "collections",
  "tags",
  "gallery",
  "channels",
  "other",
]);

const states: Record<string, string> = {
  waiting: "Chờ duyệt",
  busy: "AI đang duyệt",
  proposed: "Đề xuất sửa",
  attention: "Cần xem",
  passed: "Đạt",
  uncertain: "Cần kiểm tra kết quả",
  stale: "Cần duyệt lại",
  excluded: "Ngoài Draft",
};
const levels = { critical: "Nghiêm trọng", high: "Cao", medium: "Trung bình", suggestion: "Gợi ý" };
const button =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 shadow-2xs transition hover:border-slate-300 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800";
const primary =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-3 text-xs font-semibold text-white shadow-2xs transition hover:bg-blue-700 disabled:opacity-40";
const outlineAction =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border bg-white px-2.5 text-xs font-medium transition disabled:opacity-40 dark:bg-slate-900";
const reviewButton = outlineAction + " border-blue-200 text-blue-700 hover:bg-blue-50 dark:border-blue-800 dark:text-blue-300 dark:hover:bg-blue-950";
const publishButton = outlineAction + " border-emerald-200 text-emerald-800 hover:bg-emerald-50 dark:border-emerald-900 dark:text-emerald-300 dark:hover:bg-emerald-950";
const input =
  "h-8 min-w-0 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-800 shadow-2xs transition focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100";
const panel = "rounded-xl border border-slate-200/90 bg-white p-4 shadow-2xs dark:border-slate-700 dark:bg-slate-900";

const shortId = (row: Row) => row.gid.split("/").pop() ?? "";
const date = (row: Row) => new Date(row.synced).toLocaleDateString("sv-SE");
const message = (error: unknown) =>
  error instanceof Error && !(error instanceof z.ZodError)
    ? error.message
    : "Dữ liệu chưa hợp lệ. Hãy kiểm tra phiên bản server.";

const liveProduct = z.object({
  id: z.string(),
  status: z.string(),
  title: z.string().optional(),
  updatedAt: z.string().optional(),
  image: z.string().nullish(),
  hasCustomize: z.boolean().optional(),
});
const livePage = z.object({ products: z.array(liveProduct), next: z.string().nullish() });
type Live = z.infer<typeof liveProduct>;

const fields: Record<string, string> = {
  title: "Tên sản phẩm",
  descriptionHtml: "Mô tả",
  seoTitle: "Tiêu đề SEO",
  seoDescription: "Mô tả SEO",
  aeo: "AEO",
  variants: "Biến thể",
  customize: "Cá nhân hóa",
  price: "Giá",
  category: "Danh mục",
  collections: "Bộ sưu tập",
  tags: "Thẻ",
  gallery: "Hình ảnh",
  channels: "Kênh bán",
  other: "Khác",
};
const fieldLabel = (issue: Finding) =>
  issue.position ? "Alt ảnh " + issue.position : (fields[issue.field] ?? "Khác");
const sub = "text-xs text-slate-500 dark:text-slate-400";
const border = "border-slate-200/80 dark:border-slate-800";
const quiet =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100";
const historyNames: Record<string, string> = {
  verified: "Đã xác minh",
  report: "AI đã duyệt",
  kept: "Giữ nguyên",
  approved: "Đã duyệt sửa",
  stale: "Shopify thay đổi",
  default_title: "Khớp tiêu đề mặc định",
  deleted: "Đã xóa",
  delete_requested: "Đã yêu cầu xóa",
  published: "Đã đăng bán",
  publish_requested: "Đã yêu cầu đăng bán",
  publish_rejected: "Từ chối đăng bán",
  restore_proposed: "Đề xuất khôi phục",
};

function Spinner({ className = "size-3.5" }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={
        "inline-block shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent " + className
      }
    />
  );
}

function ProductImage({ row, large = false }: { row: Row; large?: boolean }) {
  return row.report.image ? (
    <img
      loading="lazy"
      alt=""
      className={
        (large ? "size-14" : "size-11") +
        " shrink-0 rounded-lg bg-white object-contain ring-1 ring-slate-200/80 dark:bg-slate-950 dark:ring-slate-700"
      }
      src={row.report.image}
    />
  ) : (
    <span
      className={
        (large ? "size-14" : "size-11") +
        " grid shrink-0 place-items-center rounded-lg bg-slate-100 text-slate-400 ring-1 ring-slate-200/80 dark:bg-slate-800 dark:ring-slate-700"
      }
    >
      <AppIcon name="image" />
    </span>
  );
}

function PresetPreview({ preset }: { preset: VariantPreset }) {
  return (
    <div className="space-y-1.5 text-xs">
      <div className="font-semibold text-emerald-800 dark:text-emerald-300">{preset.label}</div>
      <div className="max-h-40 space-y-1 overflow-y-auto">
        {preset.variants.slice(0, 12).map((variant) => (
          <div key={variant.title} className="flex items-center justify-between gap-2 text-slate-800 dark:text-emerald-100">
            <span className="truncate">{variant.title}</span>
            <span className="shrink-0 font-mono font-semibold">${variant.price}</span>
          </div>
        ))}
        {preset.variants.length > 12 && (
          <div className={sub}>… (+{preset.variants.length - 12} biến thể khác)</div>
        )}
      </div>
    </div>
  );
}

function Changes({ issue, presets }: { issue: Finding; presets: readonly VariantPreset[] }) {
  const matchedPreset = issue.field === "variants" && issue.after ? presets.find((p) => p.id === issue.after) : undefined;
  return (
    <div className="grid gap-2 text-xs whitespace-pre-wrap [overflow-wrap:anywhere] sm:grid-cols-2">
      <div className="max-h-40 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-2.5 dark:border-slate-700 dark:bg-slate-800/70">
        <div className={sub + " mb-1 font-semibold"}>Hiện tại</div>
        <div className="text-slate-700 dark:text-slate-200">{issue.before || "Trống"}</div>
      </div>
      <div className="max-h-40 overflow-y-auto rounded-lg border border-emerald-200 bg-emerald-50/70 p-2.5 dark:border-emerald-900 dark:bg-emerald-950/50">
        <div className="mb-1 text-xs font-semibold text-emerald-700 dark:text-emerald-300">Đề xuất sửa</div>
        {matchedPreset ? (
          <PresetPreview preset={matchedPreset} />
        ) : (
          <div className="text-slate-900 dark:text-emerald-100">{issue.after}</div>
        )}
      </div>
    </div>
  );
}

function isFindingWritable(row: Row, issue: Finding, plan: ProductPlan): boolean {
  if (!issue.after || row.report.versioned) return false;
  if (issue.field === "variants") return true;
  const unkeptSameField = row.report.findings.filter(
    (item) => item.field === issue.field && plan[item.id]?.mode !== "keep",
  );
  return unkeptSameField.length === 1;
}

export function DraftAudit({
  store,
  shopDomain,
  showHistory,
}: {
  store: string;
  shopDomain?: string;
  showHistory: () => void;
}): React.JSX.Element {
  const [catalog, setCatalog] = useState<z.infer<typeof catalogSchema>>();
  const [fleet, setFleet] = useState<z.infer<typeof fleetSchema>>();

  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [savingGids, setSavingGids] = useState<Record<string, SavingPhase>>({});
  const [plans, setPlans] = useState<Record<string, ProductPlan>>({});
  const [selection, setSelection] = useState<string[]>([]);
  const [lane, setLane] = useState("");
  const [count, setCount] = useState(30);
  const [search, setSearch] = useState("");
  const sourceKey = "ffp:draft-source:" + store;
  const [origin, setOrigin] = useState(() => {
    try {
      const saved = localStorage.getItem(sourceKey);
      return saved === "amazon" || saved === "etsy" ? saved : "";
    } catch { return ""; }
  });
  const [salesSource, setSalesSource] = useState<"amazon" | "etsy">("amazon");
  const [chooseSource, setChooseSource] = useState<"history" | "analyze">();
  const sourceDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (chooseSource && !sourceDialog.current?.open) sourceDialog.current?.showModal();
  }, [chooseSource]);
  const SalesPanel = salesSource === "etsy" ? EtsySalesPanel : AmazonSalesPanel;
  const [status, setStatus] = useState("draft");
  const [syncFilter, setSyncFilter] = useState<SyncDateFilter>({ preset: "all" });
  const syncDates = getSyncDates(syncFilter, new Date());
  const sequence = useRef(0);
  const catalogVersion = useRef("");

  const request = useCallback(
    async (path: string, body?: unknown): Promise<unknown> => {
      const response = await fetch("/api/v1/operator/seo-cli/" + encodeURIComponent(store) + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        body: JSON.stringify(body),
      });
      if (!response.headers.get("content-type")?.includes("application/json")) {
        throw new Error("Không đọc được phản hồi SEO Review. Kiểm tra kết nối và đăng nhập lại.");
      }
      const value: unknown = await response.json();
      if (!response.ok) {
        const issue = z.object({ detail: z.string() }).safeParse(value);
        throw new Error(
          issue.success ? issue.data.detail : "Không thực hiện được yêu cầu. Hãy kiểm tra quyền SEO.",
        );
      }
      return value;
    },
    [store],
  );

  const refresh = useCallback(async () => {
    const id = ++sequence.current;
    const since = catalogVersion.current;
    const [list, agents] = await Promise.all([
      request("/drafts" + (since ? "?since=" + encodeURIComponent(since) : "")),
      request(""),
    ]);
    if (id !== sequence.current) return;
    const update = catalogSchema.partial({ rows: true }).parse(list);
    if (update.rows) {
      setCatalog({ ...update, rows: update.rows, presets: update.presets ?? [] });
      catalogVersion.current = update.version ?? "";
    } else if (since && since === update.version) {
      setCatalog((previous) => previous && { ...previous, rules: update.rules, presets: update.presets ?? previous.presets });
    }
    setFleet(fleetSchema.parse(agents));
  }, [request]);

  useEffect(() => {
    if (!store) return;
    let closed = false;
    let timer: number;
    async function poll() {
      try {
        await refresh();
      } catch (e) {
        if (!closed) setError(message(e));
      }
      if (!closed) timer = window.setTimeout(poll, 10000);
    }
    void poll();
    return () => {
      closed = true;
      window.clearTimeout(timer);
      sequence.current++;
    };
  }, [refresh, store]);

  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await task();
      await refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  const lanes = (fleet?.machines ?? []).flatMap((machine) =>
    machine.lanes.map((config) => ({
      ...config,
      machine,
      key: machine.id + "-" + config.runner,
      disabled: !machine.audit || !machine.enabled || Boolean(config.reason || config.busyStore),
    })),
  );
  const current = lane ? lanes.find((l) => l.key === lane) : lanes.find((l) => !l.disabled);
  const batches = fleet?.batches.filter((b) => b.audit) ?? [];
  const reserved = new Set(batches.flatMap((b) => b.reservedJobIds));
  const [modal, setModal] = useState<DialogAction>();
  const [focus, setFocus] = useState("");
  const [live, setLive] = useState<Map<string, Live>>();
  const [loadingLive, setLoadingLive] = useState(false);
  const [liveError, setLiveError] = useState(false);
  const [options, setOptions] = useState(false);
  const [salesView, setSalesView] = useState<SalesView>("background");
  const isSalesOpen = salesView !== "background";
  const [page, setPage] = useState(1);
  const [version, setVersion] = useState(0);
  const catalogSize = catalog?.rows.length;

  useEffect(() => {
    if (!store || catalogSize === undefined) return;
    let cancelled = false;
    async function loadShopify() {
      setLoadingLive(true);
      setLiveError(false);
      const products = new Map<string, Live>();
      try {
        let cursor = "";
        if (catalogSize)
          do {
            const batch = livePage.parse(await request("/drafts/shopify?after=" + encodeURIComponent(cursor)));
            if (cancelled) return;
            for (const product of batch.products) products.set(product.id, product);
            cursor = batch.next ?? "";
          } while (cursor);
        if (!cancelled) setLive(products);
      } catch {
        if (!cancelled) setLiveError(true);
      } finally {
        if (!cancelled) setLoadingLive(false);
      }
    }
    void loadShopify();
    return () => {
      cancelled = true;
    };
  }, [catalogSize, store, request, version]);

  const state = (row: Row) => {
    if (reserved.has(row.gid)) return "busy";
    if (row.status === "uncertain") return "uncertain";
    const currentStatus = live?.get(row.gid)?.status;
    if (currentStatus && currentStatus !== "DRAFT") return "excluded";
    if (currentStatus === "DRAFT" && row.status === "excluded") return "waiting";
    return row.status;
  };

  const all = (catalog?.rows ?? []).map((row) => {
    const product = live?.get(row.gid);
    return product
      ? {
          ...row,
          title: product.title ?? row.title,
          report: { ...row.report, image: product.image ?? row.report.image },
        }
      : row;
  });

  const { drafts: inDraft, rows: scopedRows, phase } = selectDraftScope({
    catalog: all, shopify: live, filter: status, hasShopifyError: liveError,
  });
  const searchTerm = search.trim().toLowerCase();
  const matchesSearch = (row: Row) =>
    matchesSyncDates(row.synced, syncDates) &&
    (!searchTerm || [row.title, row.gid, row.source, ...(row.report.collections ?? [])]
      .join(" ")
      .toLowerCase()
      .includes(searchTerm));
  const matchesOrigin = (row: Row) => !origin || row.source.toLowerCase().startsWith(origin + ":");
  const matchesFilters = (row: Row) => matchesOrigin(row) && matchesSearch(row);
  const matchingDrafts = inDraft.filter(matchesSearch);
  const filteredDrafts = matchingDrafts.filter(matchesOrigin);
  const buckets = [
    ["draft", "Draft", filteredDrafts.length],
    ["waiting", "Chờ duyệt", filteredDrafts.filter((r) => ["waiting", "stale", "busy"].includes(state(r))).length],
    ["issues", "Cần xem", filteredDrafts.filter((r) => ["proposed", "attention", "uncertain"].includes(state(r))).length],
    ["passed", "Đạt", filteredDrafts.filter((r) => state(r) === "passed").length],
  ] as const;
  const rows = status === "all" || status === "excluded" ? scopedRows.filter(matchesFilters) : filteredDrafts;

  const visible = rows.filter((row) => {
    const s = state(row);
    if (status === "all" || status === "excluded") return true;
    if (status === "issues") return ["proposed", "attention", "uncertain"].includes(s);
    if (status === "waiting") return ["waiting", "stale", "busy"].includes(s);
    return status === "draft" || s === status;
  });

  const eligible = visible.filter((r) => !["busy", "excluded", "uncertain"].includes(state(r)) && !savingGids[r.gid]);
  const selectedIds = new Set(selection);
  const selected = eligible.filter((r) => selectedIds.has(r.gid));
  const isLiveDraft = (gid: string) => live?.get(gid)?.status === "DRAFT";
  const scopes = {
    amazon: summarizeSalesScope(visible, selection, isLiveDraft, "amazon"),
    etsy: summarizeSalesScope(visible, selection, isLiveDraft, "etsy"),
  };
  const salesScope = scopes[salesSource];
  const amazonCount = scopes.amazon[scopes.amazon.defaultMode].length;
  const etsyCount = scopes.etsy[scopes.etsy.defaultMode].length;
  const salesCount = amazonCount + etsyCount;
  const salesBlocked = !live || liveError || loadingLive || busy || Object.keys(savingGids).length > 0;
  const pending = eligible.filter((r) => ["waiting", "stale"].includes(state(r)));
  const hasAutoApplicableProposal = (row: Row) =>
    ["proposed", "attention"].includes(state(row)) &&
    !row.report.versioned &&
    !savingGids[row.gid] &&
    row.report.findings.some((issue) => isFindingWritable(row, issue, {}));
  const selectedApplicable = selected.filter(hasAutoApplicableProposal);
  const visibleApplicable = visible.filter(hasAutoApplicableProposal);
  const batchApplicableTargets = selectedApplicable.length > 0 ? selectedApplicable : visibleApplicable;
  const isVerifiedLiveDraft = (row: Row) =>
    live?.get(row.gid)?.status === "DRAFT" &&
    Boolean(live.get(row.gid)?.updatedAt) &&
    !liveError &&
    !loadingLive &&
    !["busy", "uncertain"].includes(state(row)) &&
    !savingGids[row.gid];
  const selectedLiveDrafts = selected.filter(isVerifiedLiveDraft);

  const size = 40;
  const pages = Math.max(1, Math.ceil(visible.length / size));
  const activePage = Math.min(page, pages);
  const items = visible.slice((activePage - 1) * size, activePage * size);
  const active = items.find((row) => row.gid === focus) ?? items[0];

  const salesCards = new Map<string, SalesCard>();
  const byGid = new Map<string, Row>();
  if (isSalesOpen) {
    for (const row of all) {
      if (!row.source.toLowerCase().startsWith(salesSource + ":")) continue;
      const key = state(row);
      byGid.set(row.gid, row);
      salesCards.set(row.gid, {
        title: row.title, image: row.report.image, state: key,
        label: !live?.has(row.gid) ? "Chưa xác minh" : states[key] ?? "Cần xem",
        ready: isVerifiedLiveDraft(row) && row.status !== "excluded",
      });
    }
  }
  function salesRows(gids: string[]): Row[] {
    return gids.flatMap((gid) => {
      const row = byGid.get(gid);
      return row && salesCards.get(gid)?.ready ? [row] : [];
    });
  }
  function inspectSalesDraft(gid: string) {
    let index = visible.findIndex((row) => row.gid === gid);
    if (index < 0) {
      index = all.findIndex((row) => row.gid === gid);
      if (index < 0) return;
      setStatus("all");
      setOrigin("");
      setSearch("");
      setSyncFilter({ preset: "all" });
    }
    setPage(Math.floor(index / size) + 1);
    setFocus(gid);
    setSalesView("background");
  }

  function changeStatus(next: string) {
    setStatus(next);
    setPage(1);
    setFocus("");
  }

  function handleSyncFilter(next: SyncDateFilter) {
    setSyncFilter(next);
    setPage(1);
  }

  function changeOrigin(next: string) {
    setOrigin(next);
    setSelection([]);
    setPage(1);
    setFocus("");
    try { localStorage.setItem(sourceKey, next); } catch { /* Storage may be disabled. */ }
  }

  function handleOpenSales(action: "analyze" | "history", source?: "amazon" | "etsy") {
    if (!source && !origin && (action === "history" || (amazonCount && etsyCount))) {
      setChooseSource(action);
      return;
    }
    const next = source ?? (origin === "etsy" || (!origin && etsyCount) ? "etsy" : "amazon");
    setChooseSource(undefined);
    setSalesSource(next);
    setSalesView(action === "history" ? "history" : scopes[next].defaultMode);
    setNotice("");
    reload();
  }

  function handleImportHistory() {
    void run(async () => {
      const receipt = z.object({ added: z.number() }).parse(await request("/drafts/import", {}));
      setNotice(receipt.added
        ? "Đã bổ sung " + receipt.added + " sản phẩm từ lịch sử FFP vào SEO Review."
        : "Không có sản phẩm nào cần bổ sung từ lịch sử FFP.");
      reload();
    });
  }

  function reload() {
    setVersion((v) => v + 1);
  }

  function assign(products: Row[]) {
    if (!current || current.disabled || !products.length) return;
    if (products.length > 5000) {
      setError("Mỗi lô tối đa 5.000 sản phẩm. Hãy thu hẹp bộ lọc.");
      return;
    }
    void run(async () => {
      const payload = {
        agent: current.machine.id,
        runner: current.runner,
        requestId: crypto.randomUUID(),
        mode: "audit",
        draftIds: products.map((r) => r.gid),
      };
      await request("/start", payload);
      setNotice("Đã giao " + products.length + " sản phẩm cho " + current.machine.name);
      setSelection([]);
    });
  }

  function setFindingChoice(gid: string, findingId: string, mode: PlannedMode | null) {
    setPlans((previous) => {
      const currentPlan = { ...(previous[gid] ?? {}) };
      if (mode === null) {
        delete currentPlan[findingId];
      } else {
        const existing = currentPlan[findingId];
        if (existing?.mode === mode) {
          delete currentPlan[findingId];
        } else {
          currentPlan[findingId] = { mode, note: existing?.mode === mode ? existing.note : "" };
        }
      }
      return { ...previous, [gid]: currentPlan };
    });
  }

  function setFindingPreset(gid: string, findingId: string, presetId: string) {
    setPlans((previous) => {
      const currentPlan = { ...(previous[gid] ?? {}) };
      if (!presetId) {
        if (currentPlan[findingId]?.mode === "preset") delete currentPlan[findingId];
      } else {
        currentPlan[findingId] = { mode: "preset", presetId, note: "" };
      }
      return { ...previous, [gid]: currentPlan };
    });
  }

  function setFindingNote(gid: string, findingId: string, note: string) {
    setPlans((previous) => {
      const currentPlan = previous[gid] ?? {};
      const existing = currentPlan[findingId];
      if (!existing) return previous;
      return {
        ...previous,
        [gid]: { ...currentPlan, [findingId]: { ...existing, note } },
      };
    });
  }

  function selectAllApprovable(row: Row) {
    setPlans((previous) => {
      const currentPlan = { ...(previous[row.gid] ?? {}) };
      for (const issue of row.report.findings) {
        if (isFindingWritable(row, issue, currentPlan)) {
          currentPlan[issue.id] = { mode: "apply", note: "" };
        }
      }
      return { ...previous, [row.gid]: currentPlan };
    });
  }

  function clearProductPlan(gid: string) {
    setPlans((previous) => {
      if (!previous[gid]) return previous;
      const next = { ...previous };
      delete next[gid];
      return next;
    });
  }

  async function applyProductPlan(row: Row) {
    if (savingGids[row.gid]) return;
    const rawPlan = plans[row.gid] ?? {};
    const validIds = new Set(row.report.findings.map((f) => f.id));
    const applyIds: string[] = [];
    const keepItems: Array<{ id: string; note: string }> = [];
    const feedbackMap = new Map<string, string[]>();
    let selectedVariantPreset = "";

    for (const issue of row.report.findings) {
      if (!validIds.has(issue.id)) continue;
      const choice = rawPlan[issue.id];
      if (!choice) continue;
      if (choice.mode === "apply") {
        applyIds.push(issue.id);
      } else if (choice.mode === "preset" && choice.presetId) {
        selectedVariantPreset = choice.presetId;
      } else if (choice.mode === "keep") {
        if (issue.severity === "critical" && !choice.note.trim()) {
          setError(`Vui lòng nhập lý do giữ nguyên cho lỗi nghiêm trọng "${fieldLabel(issue)}".`);
          return;
        }
        keepItems.push({ id: issue.id, note: choice.note.trim() });
      } else if (choice.mode === "feedback") {
        const list = feedbackMap.get(issue.field) ?? [];
        list.push(choice.note.trim() || "Đề xuất cách khác, hợp nhất các vấn đề cùng trường.");
        feedbackMap.set(issue.field, list);
      }
    }

    const feedbackItems = [...feedbackMap.entries()].map(([field, texts]) => ({
      field,
      text: texts.join(" | ").slice(0, 2000),
    }));

    const writeCount = applyIds.length + (selectedVariantPreset ? 1 : 0);
    if (!writeCount && !keepItems.length && !feedbackItems.length) return;
    if (feedbackItems.length > 0 && (!current || current.disabled)) {
      setError("Chưa chọn được máy Agent sẵn sàng để gửi góp ý AI. Kiểm tra lại mục Máy và CLI phía trên.");
      return;
    }

    setError("");
    setNotice("");
    setSavingGids((prev) => ({ ...prev, [row.gid]: writeCount || keepItems.length ? "updating" : "feedback" }));

    try {
      let latestRow: Row = row;
      const messages: string[] = [];

      if (writeCount > 0 || keepItems.length > 0) {
        latestRow = draft.parse(
          await request("/drafts/decision", {
            action: "batch",
            gid: row.gid,
            revision: row.revision,
            apply: applyIds,
            keep: keepItems,
            ...(selectedVariantPreset ? { variantPreset: selectedVariantPreset } : {}),
          }),
        );
        if (writeCount > 0) reload();
        if (latestRow.status === "stale") {
          setError(`#${shortId(row)}: Sản phẩm đã thay đổi trên Shopify, cần duyệt lại trước khi áp dụng.`);
          clearProductPlan(row.gid);
          await refresh();
          return;
        }
        if (latestRow.status === "uncertain") {
          setError(`#${shortId(row)}: Chưa xác nhận được kết quả ghi từ Shopify. Hãy bấm "Kiểm tra lại kết quả".`);
          clearProductPlan(row.gid);
          await refresh();
          return;
        }
        if (writeCount > 0) messages.push(`đã cập nhật ${writeCount} mục lên Shopify`);
        if (keepItems.length > 0) messages.push(`giữ nguyên ${keepItems.length} mục`);
      }

      if (feedbackItems.length > 0 && current && !current.disabled) {
        setSavingGids((prev) => ({ ...prev, [row.gid]: "feedback" }));
        await request("/start", {
          agent: current.machine.id,
          runner: current.runner,
          requestId: crypto.randomUUID(),
          mode: "audit",
          draftIds: [row.gid],
          feedback: {
            items: feedbackItems,
            revisions: { [row.gid]: latestRow.revision },
          },
        });
        messages.push(`đã gửi ${feedbackItems.length} góp ý cho ${current.machine.name}`);
      }

      clearProductPlan(row.gid);
      setNotice(`✓ ${row.title}: ${messages.join(" · ")}.`);
      await refresh();
    } catch (e) {
      setError(`#${shortId(row)} · ${message(e)}`);
      await refresh().catch(() => undefined);
    } finally {
      setSavingGids((prev) => {
        const next = { ...prev };
        delete next[row.gid];
        return next;
      });
    }
  }

  async function applyBatchProposals(targets: Row[]) {
    if (busy || !targets.length) return;
    const gids = targets.map((r) => r.gid);
    setError("");
    setNotice("");
    setSavingGids((prev) => {
      const next = { ...prev };
      for (const gid of gids) next[gid] = "updating";
      return next;
    });
    try {
      const receipt = batchApplySchema.parse(await request("/drafts/apply-batch", { gids }));
      if (receipt.applied.length > 0) {
        reload();
        setPlans((prev) => {
          const next = { ...prev };
          for (const gid of receipt.applied) delete next[gid];
          return next;
        });
      }
      setSelection([]);
      const parts: string[] = [];
      if (receipt.applied.length > 0) parts.push(`đã áp dụng đề xuất lên Shopify cho ${receipt.applied.length} sản phẩm`);
      if (receipt.skipped.length > 0) parts.push(`bỏ qua ${receipt.skipped.length} sản phẩm`);
      if (parts.length > 0) setNotice(`✓ ${parts.join(" · ")}.`);
      if (receipt.failed.length > 0) {
        const first = receipt.failed[0];
        setError(
          `Không áp dụng được ${receipt.failed.length} sản phẩm${first ? ` (ví dụ #${first.gid.split("/").pop() ?? ""}: ${first.reason})` : ""}.`,
        );
      }
      await refresh();
    } catch (e) {
      setError(message(e));
      await refresh().catch(() => undefined);
    } finally {
      setSavingGids((prev) => {
        const next = { ...prev };
        for (const gid of gids) delete next[gid];
        return next;
      });
    }
  }

  function deleteDraft(row: Row) {
    const card = live?.get(row.gid);
    if (card?.status !== "DRAFT" || !card.updatedAt) return;
    setModal({
      title: "Xóa khỏi Shopify?",
      submit: "Xác nhận xóa",
      tone: "danger",
      content: (
        <>
          <div className="flex items-center gap-4">
            <ProductImage row={row} large />
            <div>
              <strong>{row.title}</strong>
              <p className={sub}>
                {store} · #{shortId(row)}
              </p>
            </div>
          </div>
          <p className="rounded-lg bg-red-50 p-3 text-red-800 dark:bg-red-950/60 dark:text-red-200">
            Sản phẩm và tất cả biến thể sẽ bị xóa vĩnh viễn khỏi Shopify. FFP chỉ giữ lịch sử kiểm duyệt. Không thể
            hoàn tác.
          </p>
        </>
      ),
      confirm: () =>
        void run(async () => {
          setSavingGids((prev) => ({ ...prev, [row.gid]: "deleting" }));
          try {
            const saved = draft.parse(
              await request("/drafts/delete", {
                gid: row.gid,
                revision: row.revision,
                updatedAt: card.updatedAt,
              }),
            );
            if (saved.status === "excluded") setNotice("✓ Đã xóa sản phẩm #" + shortId(row) + " khỏi Shopify.");
            else
              setError(
                saved.status === "stale"
                  ? "Sản phẩm đã thay đổi. Hãy kiểm tra lại."
                  : "Chưa xác nhận được kết quả xóa. Hãy bấm Kiểm tra lại kết quả.",
              );
          } finally {
            setSavingGids((prev) => {
              const next = { ...prev };
              delete next[row.gid];
              return next;
            });
            reload();
          }
        }),
    });
  }

  function deleteSelectedDrafts(targets: Row[]) {
    if (!targets.length) return;
    const gids = targets.map((r) => r.gid);
    const updatedAtByGid: Record<string, string> = {};
    for (const row of targets) {
      const updatedAt = live?.get(row.gid)?.updatedAt;
      if (updatedAt) updatedAtByGid[row.gid] = updatedAt;
    }
    setModal({
      title: `Xóa ${targets.length} sản phẩm khỏi Shopify?`,
      submit: `Xác nhận xóa (${targets.length})`,
      tone: "danger",
      content: (
        <>
          <p className="rounded-lg bg-red-50 p-3 text-red-800 dark:bg-red-950/60 dark:text-red-200">
            Toàn bộ <strong>{targets.length}</strong> sản phẩm Draft đã chọn và các biến thể sẽ bị xóa vĩnh viễn khỏi
            Shopify. Không thể hoàn tác.
          </p>
          <ul className="max-h-48 space-y-1.5 overflow-y-auto rounded-lg border border-slate-200 p-3 text-xs dark:border-slate-700">
            {targets.slice(0, 20).map((row) => (
              <li key={row.gid} className="flex items-center justify-between gap-2">
                <span className="truncate font-medium">{row.title}</span>
                <span className={sub + " shrink-0 font-mono"}>#{shortId(row)}</span>
              </li>
            ))}
            {targets.length > 20 && <li className={sub}>… và {targets.length - 20} sản phẩm khác</li>}
          </ul>
        </>
      ),
      confirm: () =>
        void run(async () => {
          setSavingGids((prev) => {
            const next = { ...prev };
            for (const gid of gids) next[gid] = "deleting";
            return next;
          });
          try {
            const receipt = batchDeleteSchema.parse(
              await request("/drafts/delete-batch", { gids, updatedAtByGid }),
            );
            setSelection((prev) => prev.filter((id) => !receipt.deleted.includes(id)));
            const parts: string[] = [];
            if (receipt.deleted.length > 0) parts.push(`đã xóa ${receipt.deleted.length} sản phẩm khỏi Shopify`);
            if (receipt.skipped.length > 0) parts.push(`bỏ qua ${receipt.skipped.length} sản phẩm`);
            if (parts.length > 0) setNotice(`✓ ${parts.join(" · ")}.`);
            if (receipt.failed.length > 0) {
              const first = receipt.failed[0];
              setError(
                `Không xóa được ${receipt.failed.length} sản phẩm${first ? ` (ví dụ #${first.gid.split("/").pop() ?? ""}: ${first.reason})` : ""}.`,
              );
            }
          } finally {
            setSavingGids((prev) => {
              const next = { ...prev };
              for (const gid of gids) delete next[gid];
              return next;
            });
            reload();
          }
        }),
    });
  }

  function publishSingleDraft(row: Row) {
    const card = live?.get(row.gid);
    if (card?.status !== "DRAFT" || !card.updatedAt) return;
    const hasCust = card.hasCustomize;
    setModal({
      title: "Đăng bán sản phẩm lên Shopify?",
      submit: "Xác nhận đăng bán",
      tone: "success",
      content: (
        <>
          <div className="flex items-center gap-4">
            <ProductImage row={row} large />
            <div>
              <strong>{row.title}</strong>
              <p className={sub}>
                {store} · #{shortId(row)}
              </p>
            </div>
          </div>
          <div className="space-y-1.5 rounded-lg border border-emerald-200 bg-emerald-50/70 p-3 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200">
            <p className="font-semibold">
              {hasCust === true
                ? "Có Customize → chuyển Active & đăng lên các kênh bán, trừ Shop app."
                : hasCust === false
                  ? "Không có Customize → chuyển Active & đăng lên tất cả các kênh bán (gồm Shop app)."
                  : "Hệ thống sẽ tự kiểm tra Customize trên Shopify trước khi chọn kênh bán."}
            </p>
            <p className="text-xs opacity-85">
              Quy tắc: Không Customize → Active + cả 6 kênh (gồm Shop app) · Có Customize → Active + 5 kênh (trừ Shop
              app).
            </p>
          </div>
        </>
      ),
      confirm: () =>
        void run(async () => {
          setSavingGids((prev) => ({ ...prev, [row.gid]: "publishing" }));
          try {
            const saved = singlePublishSchema.parse(
              await request("/drafts/publish", {
                gid: row.gid,
                revision: row.revision,
                updatedAt: card.updatedAt,
              }),
            );
            if (saved.status === "excluded") {
              const pub = saved.publishResult;
              const chCount = pub?.publishedChannels.length ?? 0;
              const ruleLabel = pub?.hasCustomize ? "trừ Shop app" : "gồm Shop app";
              setNotice(`✓ Đã đăng bán #${shortId(row)} (Active · ${chCount} kênh, ${ruleLabel}).`);
              if (pub && pub.failedChannels.length > 0) {
                setError(
                  `#${shortId(row)} đã chuyển Active nhưng ${pub.failedChannels.length} kênh chưa đăng được: ${pub.failedChannels.map((c) => c.name).join(", ")}.`,
                );
              }
            } else {
              setError(
                saved.status === "stale"
                  ? "Sản phẩm đã thay đổi trên Shopify. Hãy làm mới trước khi đăng bán."
                  : "Chưa xác nhận được kết quả đăng bán. Hãy bấm Kiểm tra lại kết quả.",
              );
            }
          } finally {
            setSavingGids((prev) => {
              const next = { ...prev };
              delete next[row.gid];
              return next;
            });
            reload();
          }
        }),
    });
  }

  function publishSelectedDrafts(targets: Row[], onPublished?: (published: string[]) => void) {
    if (!targets.length) return;
    const passed = targets.filter((row) => state(row) === "passed").length;
    const waiting = targets.filter((row) => state(row) === "waiting").length;
    const warnings = targets.length - passed - waiting;
    const gids = targets.map((r) => r.gid);
    const revisions = Object.fromEntries(targets.map((row) => [row.gid, row.revision]));
    const updatedAtByGid: Record<string, string> = {};
    let withCustomizeCount = 0;
    let withoutCustomizeCount = 0;
    for (const row of targets) {
      const card = live?.get(row.gid);
      if (card?.updatedAt) updatedAtByGid[row.gid] = card.updatedAt;
      if (card?.hasCustomize === true) withCustomizeCount += 1;
      else if (card?.hasCustomize === false) withoutCustomizeCount += 1;
    }
    setModal({
      title: `Đăng bán ${targets.length} sản phẩm lên Shopify?`,
      submit: `Xác nhận đăng bán (${targets.length})`,
      tone: "success",
      content: (
        <>
          <div className="space-y-1">
            <strong>Store {store}</strong>
            <p>Đạt {passed} · Chưa duyệt {waiting} · Còn cảnh báo hoặc cần duyệt lại {warnings}</p>
            {targets.length > passed && <p className="text-amber-700 dark:text-amber-300">
              {targets.length - passed} mẫu chưa được xác nhận đạt. Nếu tiếp tục, các mẫu này cũng sẽ được đăng bán.
            </p>}
          </div>
          <div className="space-y-1.5 rounded-lg border border-emerald-200 bg-emerald-50/70 p-3 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200">
            <p className="font-semibold">Tự động phân kênh theo quy tắc store:</p>
            <ul className="list-disc space-y-0.5 pl-5 text-xs">
              <li>
                <strong>Không có Customize ({withoutCustomizeCount} SP):</strong> chuyển Active và đăng lên tất cả kênh
                bán (gồm Shop app).
              </li>
              <li>
                <strong>Có Customize ({withCustomizeCount} SP):</strong> chuyển Active và đăng lên tất cả kênh bán,
                <strong> trừ Shop app</strong>.
              </li>
            </ul>
          </div>
          <ul className="max-h-48 space-y-1.5 overflow-y-auto rounded-lg border border-slate-200 p-3 text-xs dark:border-slate-700">
            {targets.map((row) => {
              const hasCust = live?.get(row.gid)?.hasCustomize;
              return (
                <li key={row.gid} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 font-medium">{row.title} <span className={sub}>· {states[state(row)]}</span></span>
                  <span className={sub + " shrink-0"}>
                    {hasCust === true ? "Có Customize · trừ Shop" : hasCust === false ? "Không Customize · tất cả kênh" : "#" + shortId(row)}
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      ),
      confirm: () =>
        void run(async () => {
          setSavingGids((prev) => {
            const next = { ...prev };
            for (const gid of gids) next[gid] = "publishing";
            return next;
          });
          try {
            const receipt = batchPublishSchema.parse(
              await request("/drafts/publish-batch", { gids, updatedAtByGid, revisions }),
            );
            setSelection((prev) => prev.filter((id) => !receipt.published.includes(id)));
            onPublished?.(receipt.published);
            const parts: string[] = [];
            if (receipt.published.length > 0) {
              const detailParts: string[] = [];
              if (receipt.withoutCustomize > 0) detailParts.push(`${receipt.withoutCustomize} không Customize · gồm Shop app`);
              if (receipt.withCustomize > 0) detailParts.push(`${receipt.withCustomize} có Customize · trừ Shop app`);
              parts.push(
                `đã đăng bán Active ${receipt.published.length} sản phẩm${detailParts.length ? ` (${detailParts.join(", ")})` : ""}`,
              );
            }
            if (receipt.skipped.length > 0) parts.push(`bỏ qua ${receipt.skipped.length} sản phẩm (${receipt.skipped[0].reason})`);
            if (parts.length > 0) setNotice(`✓ ${parts.join(" · ")}.`);
            if (receipt.failed.length > 0) {
              const first = receipt.failed[0];
              setError(
                `Không đăng bán được ${receipt.failed.length} sản phẩm${first ? ` (ví dụ #${first.gid.split("/").pop() ?? ""}: ${first.reason})` : ""}.`,
              );
            }
            if (receipt.partialChannels.length > 0) {
              setError((previous) =>
                [previous, `${receipt.partialChannels.length} sản phẩm đã chuyển Active nhưng có kênh bán chưa đăng được. Kiểm tra Lịch sử để xem chi tiết.`].filter(Boolean).join(" "),
              );
            }
          } finally {
            setSavingGids((prev) => {
              const next = { ...prev };
              for (const gid of gids) delete next[gid];
              return next;
            });
            reload();
          }
        }),
    });
  }

  function reconcile(row: Row) {
    void run(async () => {
      const saved = draft.parse(
        await request("/drafts/decision", { gid: row.gid, revision: row.revision, action: "reconcile" }),
      );
      if (saved.status === "uncertain")
        setError("Chưa xác nhận được thay đổi trên Shopify. FFP chưa gửi lại yêu cầu.");
      else
        setNotice(
          saved.status === "excluded"
            ? "Sản phẩm không còn trên Shopify."
            : (saved.report.summary ?? "Đã kiểm tra lại với Shopify."),
        );
      reload();
    });
  }

  function history(row: Row) {
    void run(async () => {
      const detail = detailSchema.parse(await request("/drafts/detail?gid=" + encodeURIComponent(row.gid)));
      setModal({
        title: "Lịch sử kiểm duyệt",
        content: (
          <>
            <strong>{row.title}</strong>
            {!detail.history.length && <p>Chưa có lần kiểm duyệt nào.</p>}
            {detail.history.map((h) => (
              <details key={h.id}>
                <summary className="cursor-pointer">
                  {historyNames[h.kind] ?? h.kind} · {new Date(h.at * 1000).toLocaleString("vi-VN")}
                </summary>
                <pre className="whitespace-pre-wrap break-all text-xs">{JSON.stringify(h.payload, null, 2)}</pre>
                {h.kind === "verified" && state(row) !== "excluded" && (
                  <button
                    type="button"
                    className={button}
                    onClick={() => {
                      setModal(undefined);
                      void run(async () => {
                        await request("/drafts/decision", {
                          gid: row.gid,
                          revision: detail.revision,
                          eventId: h.id,
                          action: "restore",
                        });
                        setNotice("Đã tạo đề xuất khôi phục để bạn duyệt.");
                      });
                    }}
                  >
                    Tạo đề xuất khôi phục
                  </button>
                )}
              </details>
            ))}
            <details>
              <summary className="cursor-pointer">Dữ liệu khi kiểm duyệt</summary>
              <pre className="whitespace-pre-wrap break-all text-xs">
                {JSON.stringify(detail.snapshot, null, 2)}
              </pre>
            </details>
          </>
        ),
      });
    });
  }

  function renderStatusBadge(row: Row) {
    const saving = savingGids[row.gid];
    const hasCust = live?.get(row.gid)?.hasCustomize;
    const custTag =
      hasCust === true ? (
        <span className="rounded bg-slate-100 px-1.5 py-0.2 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
          Customize
        </span>
      ) : null;

    if (saving) {
      return (
        <span className="mt-1 inline-flex items-center gap-1.5 text-[11px] font-medium text-blue-600 dark:text-blue-400">
          <Spinner className="size-3" />
          {saving === "updating"
            ? "Đang sửa Shopify…"
            : saving === "publishing"
              ? "Đang đăng bán…"
              : saving === "deleting"
                ? "Đang xóa…"
                : "Đang gửi AI…"}
        </span>
      );
    }
    const s = state(row);
    if (s === "busy") {
      return (
        <span className="mt-1 inline-flex items-center gap-1.5 text-[11px] font-medium text-blue-600 dark:text-blue-400">
          <Spinner className="size-3" />
          AI đang duyệt…
        </span>
      );
    }
    if (s === "passed") {
      return (
        <span className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
            <span className="size-1.5 rounded-full bg-emerald-500" />
            Đạt
          </span>
          {custTag}
        </span>
      );
    }
    if (["attention", "proposed"].includes(s)) {
      const plannedCount = Object.keys(plans[row.gid] ?? {}).filter((id) =>
        row.report.findings.some((f) => f.id === id),
      ).length;
      return (
        <span className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-400">
            <span className="size-1.5 rounded-full bg-amber-500" />
            {row.report.findings.length} vấn đề
          </span>
          {plannedCount > 0 && (
            <span className="rounded bg-blue-50 px-1.5 py-0.2 font-semibold text-blue-700 dark:bg-blue-950 dark:text-blue-300">
              Đã chọn {plannedCount}
            </span>
          )}
          {custTag}
        </span>
      );
    }
    if (s === "uncertain") {
      return (
        <span className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-400">
          <span className="size-1.5 rounded-full bg-amber-500" />
          {row.deleting ? "Chờ xác nhận xóa" : "Cần kiểm tra kết quả"}
        </span>
      );
    }
    return (
      <span className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
        <span className="inline-flex items-center gap-1">
          <span className="size-1.5 rounded-full bg-slate-300 dark:bg-slate-600" />
          {states[s] ?? s}
        </span>
        {custTag}
      </span>
    );
  }

  function renderIssueCard(row: Row, issue: Finding, productPlan: ProductPlan, isRowLocked: boolean, adminUrl: string) {
    const storePresets = row.report.variantPresets ?? catalog?.presets ?? [];
    const choice = productPlan[issue.id];
    const writable = isFindingWritable(row, issue, productPlan);
    const isVariantCard = issue.field === "variants";
    const canPickVariantPreset = isVariantCard && storePresets.length > 0 && !row.report.versioned;
    const isAdvisoryOnly = ADVISORY_ONLY_FIELDS.has(issue.field) || (isVariantCard && storePresets.length === 0);
    const selectedPreset = choice?.mode === "preset" ? storePresets.find((p) => p.id === choice.presetId) : undefined;
    const hasDuplicateUnkept =
      !isVariantCard &&
      Boolean(issue.after) &&
      !row.report.versioned &&
      row.report.findings.filter((f) => f.field === issue.field && productPlan[f.id]?.mode !== "keep").length > 1;
    const cardTone =
      choice?.mode === "apply" || choice?.mode === "preset"
        ? "border-emerald-300 bg-emerald-50/40 dark:border-emerald-800 dark:bg-emerald-950/20"
        : choice?.mode === "feedback"
          ? "border-blue-300 bg-blue-50/40 dark:border-blue-800 dark:bg-blue-950/20"
          : choice?.mode === "keep"
            ? "border-slate-300 bg-slate-50/80 dark:border-slate-700 dark:bg-slate-800/40"
            : "border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900";

    return (
      <article className={"space-y-3 rounded-xl border p-4 transition " + cardTone} key={issue.id}>
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={
              "size-2.5 shrink-0 rounded-full " +
              (issue.severity === "critical"
                ? "bg-red-500"
                : issue.severity === "high"
                  ? "bg-orange-500"
                  : "bg-blue-500")
            }
          />
          <strong className="text-sm text-slate-900 dark:text-slate-100">{fieldLabel(issue)}</strong>
          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            {levels[issue.severity]}
          </span>
          {isAdvisoryOnly && (
            <span className="ml-auto rounded bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
              Kiểm tra thủ công trên Shopify
            </span>
          )}
        </div>

        <div className="flex items-start gap-3">
          {issue.image && (
            <img
              loading="lazy"
              alt={"Ảnh " + (issue.position ?? "")}
              src={issue.image}
              className="size-16 shrink-0 rounded-lg border border-slate-200 bg-white object-contain dark:border-slate-700"
            />
          )}
          <div className="min-w-0 flex-1 space-y-1.5">
            <p className="text-sm text-slate-600 dark:text-slate-300">{issue.evidence}</p>
            <div className="flex items-start gap-1.5 text-sm font-medium text-emerald-800 dark:text-emerald-300">
              <AppIcon name="arrow" className="mt-1 size-4 shrink-0" />
              <span>{issue.suggestion}</span>
            </div>
          </div>
        </div>

        {issue.after && <Changes issue={issue} presets={storePresets} />}

        {canPickVariantPreset && (
          <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/80 p-3 dark:border-slate-700 dark:bg-slate-800/40">
            <label className="block space-y-1">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                Đổi nhanh bộ preset biến thể chuẩn của store (ghi trực tiếp lên Shopify):
              </span>
              <select
                disabled={isRowLocked}
                aria-label="Chọn bộ preset biến thể"
                className={input + " mt-1 block w-full bg-white dark:bg-slate-900"}
                value={choice?.mode === "preset" ? (choice.presetId ?? "") : ""}
                onChange={(e) => setFindingPreset(row.gid, issue.id, e.target.value)}
              >
                <option value="">-- Chọn bộ preset để áp dụng ngay --</option>
                {storePresets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                  </option>
                ))}
              </select>
            </label>
            {selectedPreset && (
              <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-2.5 dark:border-emerald-900 dark:bg-emerald-950/50">
                <PresetPreview preset={selectedPreset} />
              </div>
            )}
          </div>
        )}

        {issue.after && row.report.versioned && (
          <p className={sub}>Sản phẩm có khóa phiên bản SEO, chỉ xem đề xuất.</p>
        )}
        {hasDuplicateUnkept && (
          <p className={sub}>
            Trường này đang có nhiều lỗi — hãy chọn Góp ý AI để AI gộp lại, hoặc chọn Giữ nguyên cho lỗi thừa.
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {issue.after && !row.report.versioned && (
            <button
              type="button"
              disabled={isRowLocked || !writable}
              aria-pressed={choice?.mode === "apply"}
              onClick={() => setFindingChoice(row.gid, issue.id, "apply")}
              className={
                "rounded-lg border px-3 py-1.5 text-xs font-semibold transition disabled:opacity-40 " +
                (choice?.mode === "apply"
                  ? "border-emerald-600 bg-emerald-600 text-white shadow-xs"
                  : "border-slate-300 bg-white text-slate-700 hover:border-emerald-500 hover:text-emerald-700 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200")
              }
            >
              {choice?.mode === "apply" ? "✓ Đã chọn duyệt sửa" : "Duyệt sửa"}
            </button>
          )}
          {!isAdvisoryOnly && (
            <button
              type="button"
              disabled={isRowLocked || !current || current.disabled}
              aria-pressed={choice?.mode === "feedback"}
              onClick={() => setFindingChoice(row.gid, issue.id, "feedback")}
              className={
                "rounded-lg border px-3 py-1.5 text-xs font-semibold transition disabled:opacity-40 " +
                (choice?.mode === "feedback"
                  ? "border-blue-600 bg-blue-600 text-white shadow-xs"
                  : "border-slate-300 bg-white text-slate-700 hover:border-blue-500 hover:text-blue-700 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200")
              }
            >
              {choice?.mode === "feedback" ? "✎ Đang góp ý AI" : "Góp ý cho AI"}
            </button>
          )}
          <button
            type="button"
            disabled={isRowLocked}
            aria-pressed={choice?.mode === "keep"}
            onClick={() => setFindingChoice(row.gid, issue.id, "keep")}
            className={
              "rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:opacity-40 " +
              (choice?.mode === "keep"
                ? "border-slate-600 bg-slate-700 text-white dark:border-slate-400 dark:bg-slate-200 dark:text-slate-900"
                : "border-transparent text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800")
            }
          >
            {choice?.mode === "keep" ? "✕ Sẽ giữ nguyên" : "Giữ nguyên"}
          </button>
          {isAdvisoryOnly && adminUrl && (
            <a
              href={adminUrl}
              target="_blank"
              rel="noreferrer"
              className="ml-auto text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
            >
              Mở trên Shopify để sửa ↗
            </a>
          )}
        </div>

        {choice?.mode === "feedback" && (
          <label className="block space-y-1 pt-1">
            <span className={sub + " font-medium text-blue-700 dark:text-blue-300"}>
              Góp ý cho AI sửa mục &ldquo;{fieldLabel(issue)}&rdquo; (để trống nếu muốn AI tự đề xuất cách khác)
            </span>
            <textarea
              rows={2}
              maxLength={2000}
              disabled={isRowLocked}
              placeholder="Ví dụ: Viết ngắn dưới 65 ký tự, nhấn mạnh họa tiết hoa tím và giữ từ Handbag..."
              className="block w-full rounded-lg border border-blue-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none dark:border-blue-800 dark:bg-slate-950 dark:text-slate-100"
              value={choice.note}
              onChange={(e) => setFindingNote(row.gid, issue.id, e.target.value)}
            />
          </label>
        )}

        {choice?.mode === "keep" && issue.severity === "critical" && (
          <label className="block space-y-1 pt-1">
            <span className="text-xs font-medium text-red-700 dark:text-red-300">
              Lý do giữ nguyên lỗi nghiêm trọng (bắt buộc)
            </span>
            <input
              type="text"
              maxLength={2000}
              disabled={isRowLocked}
              placeholder="Nhập lý do giữ nguyên..."
              className="block w-full rounded-lg border border-red-300 bg-white px-3 py-1.5 text-sm text-slate-900 dark:border-red-800 dark:bg-slate-950 dark:text-slate-100"
              value={choice.note}
              onChange={(e) => setFindingNote(row.gid, issue.id, e.target.value)}
            />
          </label>
        )}
      </article>
    );
  }

  function renderProduct(row: Row) {
    const s = state(row);
    const savingPhase = savingGids[row.gid];
    const isRowLocked = Boolean(savingPhase) || s === "busy";
    const issues = row.report.findings;
    const productPlan = plans[row.gid] ?? {};
    const canDelete =
      live?.get(row.gid)?.status === "DRAFT" &&
      !liveError &&
      !loadingLive &&
      !["busy", "uncertain"].includes(s) &&
      !savingPhase;
    const sourceId = row.source.split(":")[1] ?? row.source;
    const isAmazon = row.source.toLowerCase().startsWith("amazon:");
    const adminUrl = shopDomain ? `https://${shopDomain}/admin/products/${shortId(row)}` : "";

    let applyCount = 0;
    let feedbackCount = 0;
    let keepCount = 0;
    let missingCriticalReason = false;
    for (const issue of issues) {
      const choice = productPlan[issue.id];
      if (!choice) continue;
      if (choice.mode === "apply" || choice.mode === "preset") applyCount += 1;
      else if (choice.mode === "feedback") feedbackCount += 1;
      else if (choice.mode === "keep") {
        keepCount += 1;
        if (issue.severity === "critical" && !choice.note.trim()) missingCriticalReason = true;
      }
    }
    const totalPlanned = applyCount + feedbackCount + keepCount;
    const approvableCount = issues.filter((issue) => isFindingWritable(row, issue, productPlan)).length;
    const needsAgentForFeedback = feedbackCount > 0 && (!current || current.disabled);
    const canSubmitPlan = totalPlanned > 0 && !isRowLocked && !missingCriticalReason && !needsAgentForFeedback;

    const submitLabel = (() => {
      if (savingPhase === "updating") return "Đang lưu lên Shopify…";
      if (savingPhase === "feedback") return "Đang gửi góp ý AI…";
      if (applyCount > 0 && feedbackCount > 0) return `Áp dụng (${applyCount} sửa · ${feedbackCount} góp ý AI)`;
      if (applyCount > 0 && keepCount > 0) return `Áp dụng (${applyCount} sửa · ${keepCount} giữ nguyên)`;
      if (applyCount > 0) return `Lưu ${applyCount} thay đổi lên Shopify`;
      if (feedbackCount > 0 && keepCount > 0) return `Áp dụng (${feedbackCount} góp ý AI · ${keepCount} giữ nguyên)`;
      if (feedbackCount > 0) return `Gửi ${feedbackCount} góp ý cho AI`;
      if (keepCount > 0) return `Xác nhận giữ nguyên (${keepCount})`;
      return "Áp dụng cho sản phẩm này";
    })();

    return (
      <div className="flex min-h-full flex-col">
        <div className={"sticky top-0 z-10 border-b bg-white/95 px-5 py-4 backdrop-blur dark:bg-slate-900/95 " + border}>
          <div className="flex flex-wrap items-start gap-3.5">
            <ProductImage row={row} large />
            <div className="min-w-0 flex-1 basis-52 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[15px] font-semibold leading-snug text-slate-900 dark:text-slate-100">{row.title}</h2>
                {live?.get(row.gid)?.hasCustomize === true && (
                  <span className="rounded-md border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    Có Customize · trừ Shop app
                  </span>
                )}
                {live?.get(row.gid)?.hasCustomize === false && (
                  <span className="rounded-md border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    Không Customize · gồm Shop app
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                <span className="inline-flex items-center">
                  {row.source.toLowerCase().startsWith("etsy:") && /^[0-9]{6,20}$/.test(sourceId) ? <>
                    <a href={"https://www.etsy.com/listing/" + sourceId} target="_blank" rel="noreferrer"
                      className="text-blue-600 hover:underline">{sourceId}</a>
                    <CopyProductId listingId={sourceId} />
                  </> : <>
                    <AmazonAsinLink asin={sourceId} amazon={isAmazon} />
                    {isAmazon && <CopyProductId asin={sourceId} />}
                  </>}
                </span>
                <span aria-hidden="true">·</span>
                <CopyProductId gid={row.gid} />
                <span aria-hidden="true">·</span>
                <span>{date(row)}</span>
              </div>
              <div className="flex flex-wrap items-center gap-3 pt-1">
                {eligible.includes(row) && (
                  <button
                    type="button"
                    className="text-xs font-semibold text-blue-600 hover:underline disabled:opacity-40 dark:text-blue-400"
                    disabled={busy || isRowLocked || !current || current.disabled}
                    onClick={() => assign([row])}
                  >
                    {s === "waiting" ? "Giao AI duyệt" : "Duyệt lại"}
                  </button>
                )}
                {adminUrl && (
                  <a
                    href={adminUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs font-medium text-slate-600 hover:text-slate-900 hover:underline dark:text-slate-300 dark:hover:text-slate-100"
                  >
                    Mở trên Shopify ↗
                  </a>
                )}
                <button
                  className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 disabled:opacity-40 dark:text-slate-300 dark:hover:text-slate-100"
                  disabled={busy}
                  type="button"
                  onClick={() => history(row)}
                >
                  <AppIcon name="clock" className="size-3.5" /> Lịch sử
                </button>
              </div>
            </div>
            {s !== "excluded" && (
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  className={publishButton}
                  disabled={busy || !canDelete}
                  title="Chuyển Active & đăng kênh tự động (không Customize: gồm Shop app · có Customize: trừ Shop app)"
                  onClick={() => publishSingleDraft(row)}
                >
                  Đăng bán
                </button>
                <button
                  type="button"
                  className="inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-slate-500 transition hover:bg-red-50 hover:text-red-600 disabled:opacity-30 dark:text-slate-400 dark:hover:bg-red-950/50 dark:hover:text-red-400"
                  disabled={busy || !canDelete}
                  aria-label="Xóa khỏi Shopify"
                  title={canDelete ? "Xóa khỏi Shopify" : "Chỉ xóa được Draft đã xác minh, không có thao tác đang chờ"}
                  onClick={() => deleteDraft(row)}
                >
                  <AppIcon name="trash" className="size-3.5" /> Xóa khỏi Shopify
                </button>
              </div>
            )}
          </div>

          {savingPhase && (
            <div
              role="status"
              className="mt-3 flex items-center gap-2 rounded-lg border border-blue-200/80 bg-blue-50/70 px-3 py-2 text-xs font-medium text-blue-800 dark:border-blue-800 dark:bg-blue-950/60 dark:text-blue-200"
            >
              <Spinner />
              <span>
                {savingPhase === "updating"
                  ? "Đang cập nhật các thay đổi đã duyệt lên Shopify… Bạn vẫn có thể xem sản phẩm khác ở danh sách bên trái."
                  : savingPhase === "publishing"
                    ? "Đang chuyển sản phẩm sang Active và đăng lên các kênh bán theo quy tắc Customize…"
                    : savingPhase === "deleting"
                      ? "Đang xóa sản phẩm khỏi Shopify…"
                      : "Đã lưu phần duyệt sửa, đang gửi các mục góp ý cho Agent AI xử lý…"}
              </span>
            </div>
          )}

          {!savingPhase && s === "busy" && (
            <div
              role="status"
              className="mt-3 flex items-center gap-2 rounded-lg border border-blue-200/80 bg-blue-50/60 px-3 py-2 text-xs font-medium text-blue-800 dark:border-blue-800 dark:bg-blue-950/60 dark:text-blue-200"
            >
              <Spinner />
              <span>Agent AI đang kiểm duyệt sản phẩm này. Kết quả sẽ tự cập nhật khi hoàn tất.</span>
            </div>
          )}
        </div>

        <div className="flex-1 space-y-3 bg-slate-50/40 p-5 dark:bg-slate-950/20">
          {s === "uncertain" && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50/80 p-3 text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-200">
              <p className="grow text-xs">
                {row.deleting
                  ? "Chưa xác nhận sản phẩm đã được xóa trên Shopify."
                  : "Kết nối bị gián đoạn khi đang ghi Shopify. Bấm kiểm tra lại để đối chiếu trạng thái thực tế."}
              </p>
              <button className={button} disabled={busy} type="button" onClick={() => reconcile(row)}>
                Kiểm tra lại kết quả
              </button>
            </div>
          )}

          {s === "stale" || s === "excluded" || s === "busy" || s === "waiting" ? (
            <div className="flex flex-col items-start gap-3 rounded-xl border border-dashed border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
              <p className="text-sm text-slate-600 dark:text-slate-300">
                {s === "excluded"
                  ? "Sản phẩm không còn ở trạng thái Draft trên Shopify."
                  : s === "stale"
                    ? "Dữ liệu trên Shopify đã thay đổi so với lần duyệt trước."
                    : s === "busy"
                      ? "Đang chờ Agent trả kết quả kiểm duyệt…"
                      : "Sản phẩm này chưa được AI kiểm duyệt."}
              </p>
              {(s === "waiting" || s === "stale") && eligible.includes(row) && (
                <button
                  type="button"
                  className={primary}
                  disabled={busy || isRowLocked || !current || current.disabled}
                  onClick={() => assign([row])}
                >
                  {s === "waiting" ? "Giao AI duyệt sản phẩm này" : "Duyệt lại sản phẩm này"}
                </button>
              )}
            </div>
          ) : s === "uncertain" ? (
            issues.map((issue) => (
              <div className={"space-y-1 rounded-xl border bg-white p-4 dark:bg-slate-900 " + border} key={issue.id}>
                <strong>{fieldLabel(issue)}</strong>
                <p className="text-slate-600 dark:text-slate-300">{issue.evidence}</p>
                <p className="text-emerald-700 dark:text-emerald-300">{issue.suggestion}</p>
              </div>
            ))
          ) : issues.length > 0 ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className={sub + " font-medium"}>{issues.length} vấn đề phát hiện trên sản phẩm này</span>
                <div className="flex items-center gap-2">
                  {approvableCount > 0 && (
                    <button
                      type="button"
                      disabled={isRowLocked}
                      className={button}
                      onClick={() => selectAllApprovable(row)}
                    >
                      Chọn duyệt tất cả đề xuất ({approvableCount})
                    </button>
                  )}
                  {totalPlanned > 0 && (
                    <button
                      type="button"
                      disabled={isRowLocked}
                      className={quiet}
                      onClick={() => clearProductPlan(row.gid)}
                    >
                      Bỏ chọn
                    </button>
                  )}
                </div>
              </div>
              {issues.map((issue) => renderIssueCard(row, issue, productPlan, isRowLocked, adminUrl))}
            </>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-200/80 bg-emerald-50/50 p-5 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-300">
              <div className="flex items-center gap-2 text-sm font-medium">
                <AppIcon name="check" />
                <span>Sản phẩm đã đạt chuẩn — không còn vấn đề cần sửa.</span>
              </div>
              {s !== "excluded" && canDelete && (
                <button
                  type="button"
                  className={publishButton}
                  onClick={() => publishSingleDraft(row)}
                >
                  Đăng bán ngay
                </button>
              )}
            </div>
          )}
        </div>

        {["attention", "proposed"].includes(s) && issues.length > 0 && (
          <div
            className={
              "sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 border-t bg-white/95 px-4 py-3 backdrop-blur dark:bg-slate-900/95 " +
              border
            }
          >
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {totalPlanned === 0 ? (
                <span className={sub}>Chọn Duyệt sửa, Góp ý AI hoặc Giữ nguyên ở từng mục rồi bấm Áp dụng một lần.</span>
              ) : (
                <>
                  {applyCount > 0 && (
                    <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 font-semibold text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
                      ✓ {applyCount} duyệt sửa
                    </span>
                  )}
                  {feedbackCount > 0 && (
                    <span className="rounded-full bg-blue-100 px-2.5 py-0.5 font-semibold text-blue-800 dark:bg-blue-950 dark:text-blue-300">
                      ✎ {feedbackCount} góp ý AI
                    </span>
                  )}
                  {keepCount > 0 && (
                    <span className="rounded-full bg-slate-200 px-2.5 py-0.5 font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                      ✕ {keepCount} giữ nguyên
                    </span>
                  )}
                </>
              )}
              {missingCriticalReason && (
                <span className="font-medium text-red-600 dark:text-red-400">Thiếu lý do cho lỗi nghiêm trọng.</span>
              )}
              {needsAgentForFeedback && (
                <span className="font-medium text-amber-700 dark:text-amber-300">Cần chọn máy Agent sẵn sàng để gửi góp ý AI.</span>
              )}
            </div>
            <button
              type="button"
              className={primary + " inline-flex items-center gap-2"}
              disabled={!canSubmitPlan}
              onClick={() => void applyProductPlan(row)}
            >
              {savingPhase && <Spinner />}
              {submitLabel}
            </button>
          </div>
        )}
      </div>
    );
  }

  const salesButton = (
    <button
      type="button"
      className="inline-flex min-h-8 max-w-full items-center justify-center gap-1.5 rounded-lg bg-[#6043a3] px-3 text-xs font-semibold text-white tabular-nums shadow-2xs transition enabled:hover:bg-[#50358f] focus-visible:outline-offset-2 focus-visible:outline-[#6043a3] disabled:cursor-not-allowed disabled:opacity-45 max-sm:w-full dark:bg-[#7455ba]"
      disabled={salesBlocked || !salesCount}
      title={selection.length ? "Chỉ phân tích Draft đã chọn trong bộ lọc" : "Phân tích Draft trên tất cả các trang khớp bộ lọc"}
      onClick={() => handleOpenSales("analyze")}
    >
      <AppIcon name="chart" className="size-4" />
      Phân tích bán chạy ({live ? salesCount : "–"})
    </button>
  );

  return (
    <section className="space-y-3 text-sm">
      {liveError && (
        <p className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-200" role="alert">
          {live
            ? "Không thể làm mới Shopify. Đang hiển thị trạng thái đã xác minh gần nhất."
            : "Chưa xác minh được trạng thái sản phẩm trên Shopify. Hãy bấm Làm mới Shopify để thử lại."}
        </p>
      )}
      {error && (
        <p className="rounded-lg border border-red-200 bg-red-50/80 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950/60 dark:text-red-300" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="rounded-lg border border-emerald-200 bg-emerald-50/80 px-3 py-2 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-300" role="status">
          {notice}
        </p>
      )}
        <fieldset className="min-w-0" hidden={!isSalesOpen} disabled={busy || Object.keys(savingGids).length > 0}>
          <SalesPanel
            store={store}
            request={request}
            view={salesView}
            onViewChange={setSalesView}
            scope={salesScope}
            filters={{ ...syncDates, search, status }}
            syncFilter={syncFilter}
            onSyncFilter={handleSyncFilter}
            cards={salesCards}
            blocked={salesBlocked}
            onBack={(showFilters) => { setSalesView("background"); if (showFilters) setOptions(true); }}
            onInspect={inspectSalesDraft}
            onPublish={(gids, done) => publishSelectedDrafts(salesRows(gids), done)}
            onAssign={(gids) => assign(salesRows(gids))}
            canAssign={Boolean(current && !current.disabled)}
            agentPicker={<select className={input + " max-w-48 truncate"} aria-label="Máy duyệt AI" value={current?.key ?? ""}
              onChange={(event) => setLane(event.target.value)}>
              <option value="">Chọn máy và CLI</option>
              {lanes.map((machine) => <option key={machine.key} value={machine.key} disabled={machine.disabled}>
                {machine.machine.name} · {machine.runner.toUpperCase()}{machine.disabled ? " · Chưa sẵn sàng" : ""}
              </option>)}
            </select>}
          />
        </fieldset>
      {!isSalesOpen && <>
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Nguồn Draft">
        {([["", "Tất cả"], ["amazon", "Amazon"], ["etsy", "Etsy"]] as const).map(([key, label]) => (
          <button key={label} type="button" aria-pressed={origin === key} disabled={busy}
            onClick={() => { if (origin !== key) changeOrigin(key); }}
            className={"rounded-lg border px-3 py-1.5 text-sm font-medium " + (origin === key
              ? "border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-200"
              : "border-slate-200 hover:border-blue-400 dark:border-slate-700")}>
            {label} <span className="ml-1 tabular-nums">{live ? matchingDrafts.filter((row) =>
              !key || row.source.toLowerCase().startsWith(key + ":")).length : "–"}</span>
          </button>
        ))}
        <button type="button" className={quiet + " ml-auto"} disabled={busy} onClick={() => handleOpenSales("history")}>
          Lịch sử phân tích
        </button>
      </div>
      {chooseSource && <dialog ref={sourceDialog} aria-label="Chọn nguồn phân tích" onCancel={() => setChooseSource(undefined)}
        className="backdrop:bg-slate-950/30 fixed inset-0 z-50 m-auto w-full max-w-md rounded-xl border border-slate-200 bg-white p-5 text-inherit shadow-xl shadow-slate-950/20 dark:border-slate-700 dark:bg-slate-900">
        <h3 className="mb-1 font-semibold">{chooseSource === "history" ? "Lịch sử phân tích" : "Chọn nguồn phân tích"}</h3>
        <p className={sub}>Mỗi nguồn có bảng xếp hạng và Top riêng.</p>
        {(["amazon", "etsy"] as const).map((source) => {
          const total = source === "amazon" ? amazonCount : etsyCount;
          return <button key={source} type="button" disabled={chooseSource === "analyze" && !total}
            className={button + " mt-3 w-full justify-between"} onClick={() => handleOpenSales(chooseSource, source)}>
            {source === "amazon" ? "Amazon · Helium 10" : "Etsy · HeyEtsy"}
            {chooseSource === "analyze" && <span>{total} mẫu</span>}
          </button>;
        })}
        <button type="button" className={quiet + " mt-3"} onClick={() => setChooseSource(undefined)}>Hủy</button>
      </dialog>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label="Lọc trạng thái Draft"
          className="grid w-full grid-cols-2 items-center gap-1 rounded-xl border border-slate-200/80 bg-slate-100/80 p-1 max-[19rem]:grid-cols-1 min-[520px]:inline-flex min-[520px]:w-auto min-[520px]:flex-wrap dark:border-slate-800 dark:bg-slate-900"
        >
          {buckets.map(([key, name, total]) => {
            const isActive = status === key;
            const dotTone =
              key === "issues"
                ? "bg-amber-500"
                : key === "passed"
                  ? "bg-emerald-500"
                  : key === "waiting"
                    ? "bg-slate-400"
                    : "bg-blue-500";
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => changeStatus(key)}
                className={
                  "inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-medium transition max-[520px]:gap-1.5 max-[520px]:px-2 " +
                  (isActive
                    ? "bg-white text-slate-900 shadow-2xs ring-1 ring-slate-200/80 dark:bg-slate-800 dark:text-white dark:ring-slate-700"
                    : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100")
                }
              >
                <span className={"size-1.5 rounded-full " + dotTone} />
                <span>{name}</span>
                <span
                  className={
                    "rounded-md px-1.5 py-0.2 text-[11px] font-semibold tabular-nums max-[520px]:ml-auto " +
                    (isActive
                      ? "bg-slate-100 text-slate-800 dark:bg-slate-700 dark:text-slate-100"
                      : "text-slate-500 dark:text-slate-400")
                  }
                >
                  {live ? total : "–"}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 max-sm:w-full max-sm:gap-1">
          <SyncDatePicker filter={syncFilter} onChange={handleSyncFilter} />
          {visibleApplicable.length > 0 && selected.length === 0 && (
            <button
              type="button"
              className={button}
              disabled={busy || Object.keys(savingGids).length > 0}
              onClick={() => void applyBatchProposals(visibleApplicable)}
            >
              {Object.keys(savingGids).length > 0 && <Spinner />}
              Áp dụng tất cả đề xuất ({visibleApplicable.length})
            </button>
          )}
          <button
            className={quiet + " max-sm:ml-auto"}
            title="Cập nhật Draft từ Shopify"
            aria-label="Làm mới Shopify"
            type="button"
            disabled={loadingLive || busy}
            onClick={() => void run(async () => reload())}
          >
            <AppIcon name="refresh" className={"size-3.5 " + (loadingLive ? "animate-spin" : "")} />
          </button>
          <button
            className={
              options
                ? "inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-300 bg-slate-100 px-2.5 text-xs font-semibold text-slate-900 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100"
                : button
            }
            type="button"
            title="Tùy chọn"
            aria-expanded={options}
            onClick={() => setOptions(!options)}
          >
            <AppIcon name="settings" className="size-3.5" /> <span className="max-[405px]:sr-only">Tùy chọn</span>
          </button>
        </div>
      </div>

      {options && (
        <div className={panel + " space-y-3"}>
          <div className="flex flex-wrap items-end gap-3 text-xs">
            <label className="space-y-1">
              <span className={sub + " block"}>Trạng thái mở rộng</span>
              <select
                className={input}
                aria-label="Lọc trạng thái"
                value={status}
                onChange={(e) => changeStatus(e.target.value)}
              >
                <option value="draft">Tất cả Draft</option>
                <option value="waiting">Chờ duyệt &amp; đang xử lý</option>
                <option value="issues">Cần xem</option>
                <option value="passed">Đạt</option>
                <option value="stale">Cần duyệt lại</option>
                <option value="excluded">Ngoài Draft (Active / Đã xóa)</option>
                <option value="all">Tất cả bản ghi FFP</option>
              </select>
            </label>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <button type="button" className={button} onClick={showHistory}>
                Lịch sử SEO
              </button>
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() =>
                  setModal({
                    title: "Thêm quy tắc",
                    submit: "Lưu quy tắc",
                    input: "rule",
                    content: <p>Store đang xem · {store}</p>,
                    confirm: (text, global) =>
                      void run(async () => {
                        await request("/drafts/rules", { text, global });
                      }),
                  })
                }
              >
                Thêm quy tắc
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={button} disabled={busy} onClick={handleImportHistory}>
              Bổ sung sản phẩm từ lịch sử FFP
            </button>
            <span className={sub}>Quét toàn bộ lịch sử của store, chỉ thêm sản phẩm còn thiếu vào SEO Review. Không ghi lên Shopify.</span>
          </div>
          {catalog?.rules.map((r) => (
            <div className="flex items-center gap-3 rounded-lg bg-slate-50 px-3 py-2 text-xs dark:bg-slate-800/60" key={r.id}>
              <p className="grow">
                <strong className="text-slate-700 dark:text-slate-200">{r.scope === "*" ? "Mọi store" : r.scope}</strong> · {r.text}
              </p>
              <button
                className={quiet}
                type="button"
                disabled={busy}
                onClick={() =>
                  setModal({
                    title: "Vô hiệu hóa quy tắc?",
                    content: (
                      <p>
                        {r.scope === "*" ? "Mọi store" : r.scope} · {r.text}
                      </p>
                    ),
                    submit: "Vô hiệu hóa",
                    confirm: () =>
                      void run(async () => {
                        await request("/drafts/rules", { id: r.id, global: r.scope === "*" });
                      }),
                  })
                }
              >
                Vô hiệu hóa
              </button>
            </div>
          ))}
          {batches
            .filter((b) => ["done", "stopped"].includes(b.status))
            .map((b) => (
              <div className={sub} key={b.id}>
                {b.agentName} · {b.runner} · {b.outcomes.length}/{b.total} ·{" "}
                {b.status === "done" ? "Đã xong" : "Đã dừng"} ·{" "}
                {b.outcomes.filter((x) => x.status === "skipped").length} bỏ qua
              </div>
            ))}
        </div>
      )}

      {batches
        .filter((b) => !["done", "stopped"].includes(b.status))
        .map((b) => (
          <div
            key={b.id}
            className="flex flex-wrap items-center gap-3 rounded-xl border border-blue-200/80 bg-blue-50/70 px-4 py-2.5 text-xs dark:border-blue-900 dark:bg-blue-950/50"
          >
            <Spinner />
            <strong className="text-slate-900 dark:text-slate-100">
              {b.agentName} · {b.runner.toUpperCase()}
            </strong>
            <progress className="h-1.5 w-28 overflow-hidden rounded-full" value={b.outcomes.length} max={b.total} />
            <span className="tabular-nums text-slate-600 dark:text-slate-300">
              {b.outcomes.length}/{b.total} ·{" "}
              {b.status === "paused" ? "Tạm dừng" : b.status === "running" ? "Đang duyệt" : "Đang chờ"} {b.reason}
            </span>
            <div className="ml-auto flex items-center gap-1.5">
              {(b.status === "paused" ? ["resume", "stop"] : ["pause"]).map((action) => (
                <button
                  type="button"
                  className={button}
                  key={action}
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await request("/" + b.id + "/" + action, {});
                    })
                  }
                >
                  {action === "resume" ? "Tiếp tục" : action === "stop" ? "Kết thúc" : "Tạm dừng"}
                </button>
              ))}
            </div>
          </div>
        ))}

      </>}

      {!isSalesOpen && <div className={"overflow-hidden rounded-xl border bg-white shadow-xs dark:bg-slate-900 " + border}>
        {selected.length > 0 ? (
          <div className={"flex flex-wrap items-center justify-between gap-2 border-b bg-slate-50/90 px-3.5 py-2.5 dark:bg-slate-800/60 " + border}>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                Đã chọn {selected.length} sản phẩm
              </span>
              <CopyProductId gids={selected.map((row) => row.gid)} />
              {salesCount < selected.length && <span className={sub}>{salesCount} có thể phân tích</span>}
              <button
                type="button"
                className="min-h-8 px-1 font-medium text-slate-500 hover:text-slate-900 hover:underline dark:text-slate-400 dark:hover:text-slate-100"
                onClick={() => setSelection([])}
              >
                Bỏ chọn
              </button>
            </div>
            <div className="grid w-full grid-cols-2 items-center gap-1.5 max-sm:[&>button:first-child]:col-span-full max-sm:[&>button:last-child]:col-span-full max-[19rem]:grid-cols-1 sm:flex sm:w-auto sm:flex-wrap">
              {salesButton}
              <button
                type="button"
                className={reviewButton}
                disabled={busy || !current || current.disabled}
                onClick={() => assign(selected)}
              >
                Duyệt AI ({selected.length})
              </button>
              {selectedApplicable.length > 0 && (
                <button
                  type="button"
                className={button}
                  disabled={busy || Object.keys(savingGids).length > 0}
                  onClick={() => void applyBatchProposals(selectedApplicable)}
                >
                  {Object.keys(savingGids).length > 0 && <Spinner />}
                  Áp dụng đề xuất ({selectedApplicable.length})
                </button>
              )}
              {selectedLiveDrafts.length > 0 && (
                <>
                  <button
                    type="button"
                    className={publishButton}
                    disabled={busy || Object.keys(savingGids).length > 0}
                    title="Không Customize: Active + gồm Shop app · Có Customize: Active + trừ Shop app"
                    onClick={() => publishSelectedDrafts(selectedLiveDrafts)}
                  >
                    Đăng bán ({selectedLiveDrafts.length})
                  </button>
                  <button
                    type="button"
                    className="inline-flex h-8 items-center justify-center gap-1 rounded-lg border border-transparent px-2.5 text-xs font-medium text-red-600 transition hover:border-red-200 hover:bg-red-50 disabled:opacity-40 dark:text-red-400 dark:hover:border-red-900 dark:hover:bg-red-950/50"
                    disabled={busy || Object.keys(savingGids).length > 0}
                    onClick={() => deleteSelectedDrafts(selectedLiveDrafts)}
                  >
                    <AppIcon name="trash" className="size-3.5" /> Xóa ({selectedLiveDrafts.length})
                  </button>
                </>
              )}
            </div>
          </div>
        ) : (
          <div className={"flex flex-wrap items-center gap-2 border-b bg-slate-50/60 px-3.5 py-2.5 dark:bg-slate-900/80 " + border}>
            <input
              className={input + " min-w-44 flex-1"}
              aria-label="Tìm sản phẩm"
              placeholder="Tìm tên sản phẩm, ASIN, listing ID…"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
            {selection.length > 0 && (
              <button type="button" className={quiet} onClick={() => setSelection([])}>
                Bỏ chọn {selection.length} mẫu ngoài bộ lọc
              </button>
            )}
            <div className="flex flex-wrap items-center gap-1.5 max-sm:w-full">
              <select
                className={input + " max-w-64 truncate max-sm:max-w-none max-sm:flex-1"}
                aria-label="Máy và CLI"
                value={current?.key ?? ""}
                onChange={(e) => setLane(e.target.value)}
              >
                <option value="">Chọn máy và CLI</option>
                {lanes.map((l) => (
                  <option key={l.key} value={l.key}>
                    {l.machine.name} · {l.runner.toUpperCase()} · {l.model} · {l.effort}
                    {!l.machine.audit
                      ? " · Cần cập nhật"
                      : !l.machine.enabled
                        ? " · Chưa cấp quyền"
                        : l.busyStore
                          ? " · Đang bận"
                          : l.reason
                            ? " · " + l.reason
                            : ""}
                  </option>
                ))}
              </select>
              {current?.machine.audit && !current.machine.enabled && (
                <button
                  type="button"
                  disabled={busy}
                  className={button}
                  onClick={() =>
                    void run(async () => {
                      await request("/enable", { agent: current.machine.id });
                    })
                  }
                >
                  Cấp quyền SEO
                </button>
              )}
              <input
                aria-label="Số lượng"
                className={input + " w-16 text-center tabular-nums"}
                min={1}
                max={5000}
                type="number"
                value={count}
                onChange={(e) => setCount(Number(e.target.value))}
              />
              <button
                type="button"
                className={reviewButton + " max-sm:w-full"}
                disabled={
                  busy ||
                  !current ||
                  current.disabled ||
                  !pending.length ||
                  count < 1 ||
                  count > 5000 ||
                  !Number.isInteger(count)
                }
                onClick={() => assign(pending.slice(0, count))}
              >
                {pending.length
                  ? "Giao AI duyệt (" + Math.min(pending.length, Math.max(0, Math.floor(count))) + ")"
                  : "Giao AI duyệt"}
              </button>
            </div>
            {salesButton}
          </div>
        )}

        {!catalog || phase === "checking" ? (
          <div role="status" aria-busy="true" className="flex min-h-80 items-center justify-center gap-2 p-8 text-xs text-slate-500 dark:text-slate-400">
            <Spinner />
            {catalog ? "Đang kiểm tra Draft trên Shopify…" : "Đang tải danh sách…"}
          </div>
        ) : phase === "unavailable" ? (
          <div className="flex min-h-80 items-center justify-center p-8">
            <button type="button" className={button} disabled={busy || loadingLive} onClick={reload}>
              Thử lại kết nối Shopify
            </button>
          </div>
        ) : (
          <div className="grid min-h-80 lg:grid-cols-[minmax(290px,32%)_minmax(0,1fr)]">
            <aside
              className={
                "max-h-72 min-w-0 overflow-y-auto border-b lg:max-h-[max(500px,calc(100dvh-260px))] lg:border-r lg:border-b-0 " +
                border
              }
            >
              <div className={"sticky top-0 z-10 flex items-center gap-2 border-b bg-white/95 px-3 py-2 backdrop-blur dark:bg-slate-900/95 " + border}>
                <input
                  type="checkbox"
                  aria-label="Chọn tất cả theo bộ lọc"
                  disabled={!eligible.length || eligible.length > 5000}
                  checked={!!eligible.length && selected.length === eligible.length}
                  onChange={(e) => setSelection(e.target.checked ? eligible.map((r) => r.gid) : [])}
                />
                <span className={sub}>
                  {selected.length ? "Đã chọn " + selected.length + "/" + eligible.length : visible.length + " sản phẩm"}
                </span>
                {pages > 1 && (
                  <div className="ml-auto flex items-center gap-1">
                    <button
                      type="button"
                      aria-label="Trang trước"
                      disabled={activePage <= 1}
                      className={quiet + " min-w-8"}
                      onClick={() => setPage(activePage - 1)}
                    >
                      ‹
                    </button>
                    <span className={sub + " tabular-nums"}>
                      {activePage}/{pages}
                    </span>
                    <button
                      type="button"
                      aria-label="Trang sau"
                      disabled={activePage >= pages}
                      className={quiet + " min-w-8"}
                      onClick={() => setPage(activePage + 1)}
                    >
                      ›
                    </button>
                  </div>
                )}
              </div>
              {items.map((row) => (
                <div
                  key={row.gid}
                  className={
                    "flex items-center gap-2.5 border-b pl-3 transition " +
                    border +
                    (row === active
                      ? " bg-blue-50/60 shadow-[inset_2.5px_0_0_#2563eb] dark:bg-blue-950/40"
                      : " hover:bg-slate-50/80 dark:hover:bg-slate-800/50")
                  }
                >
                  <input
                    type="checkbox"
                    aria-label={"Chọn " + row.title}
                    disabled={!eligible.includes(row)}
                    checked={selectedIds.has(row.gid)}
                    onChange={(e) =>
                      setSelection(
                        e.target.checked ? [...selection, row.gid] : selection.filter((id) => id !== row.gid),
                      )
                    }
                  />
                  <button
                    type="button"
                    aria-pressed={row === active}
                    className="flex min-w-0 grow items-center gap-3 py-2.5 pr-3 text-left"
                    onClick={() => setFocus(row.gid)}
                  >
                    <ProductImage row={row} />
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-2 text-[13px] font-medium leading-snug text-slate-900 dark:text-slate-100">
                        {row.title}
                      </span>
                      {renderStatusBadge(row)}
                    </span>
                  </button>
                </div>
              ))}
            </aside>

            <div
              key={active?.gid}
              className="min-w-0 overflow-y-auto leading-6 [overflow-wrap:anywhere] lg:max-h-[max(500px,calc(100dvh-260px))]"
            >
              {active ? (
                renderProduct(active)
              ) : (
                <div className="flex h-full min-h-60 items-center justify-center p-10 text-center text-xs text-slate-500">
                  {!catalog.rows.length
                    ? "Nếu đã từng sync, vào Tùy chọn và chọn Bổ sung sản phẩm từ lịch sử FFP."
                    : status === "draft" && !inDraft.length
                      ? "Không có sản phẩm FFP nào đang ở trạng thái Draft trên Shopify."
                      : "Không có sản phẩm phù hợp với bộ lọc."}
                </div>
              )}
            </div>
          </div>
        )}

        <footer className={"flex flex-wrap items-center justify-between gap-2 border-t bg-slate-50/60 px-4 py-2 text-[11px] text-slate-500 dark:bg-slate-900/60 dark:text-slate-400 " + border}>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="font-medium text-slate-600 dark:text-slate-300">Quy tắc đăng bán:</span>
            <span>Không Customize → Active · cả 6 kênh (gồm Shop app)</span>
            <span aria-hidden="true">·</span>
            <span>Có Customize → Active · 5 kênh (trừ Shop app)</span>
          </div>
          {live && <span className="tabular-nums">{inDraft.length} sản phẩm Draft trên Shopify</span>}
        </footer>
      </div>}
      {modal && <DraftDialog action={modal} close={() => setModal(undefined)} />}
    </section>
  );
}

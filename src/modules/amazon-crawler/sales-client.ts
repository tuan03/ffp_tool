import { z } from "zod";

const scopeSchema = z.object({
  mode: z.enum(["filtered", "selection"]),
  since: z.string(),
  until: z.string(),
  status: z.string(),
  search: z.string(),
});
const status = z.enum(["running", "paused", "done"]);
const summary = z.object({
  collectionStatus: status.nullish(),
  id: z.string(),
  created: z.string(),
  total: z.number(),
  covered: z.number(),
  source: z.enum(["black_box", "xray"]).nullable(),
  imported: z.string().nullable(),
  reusable: z.boolean(),
  asOf: z.string().nullable(),
  marketplace: z.literal("US"),
  scope: scopeSchema,
});
const entry = z.object({
  asin: z.string().regex(/^[A-Z0-9]{10}$/),
  units: z.number().nullish(),
  revenue: z.number().nullish(),
  parentUnits: z.number().nullish(),
  summaryUnits: z.number().nullish(),
  summaryRevenue: z.number().nullish(),
  rating: z.number().min(0).max(5).optional(),
  customers: z.string().nullish(),
  trend: z.number().nullish(),
});
const rankedDraft = z.object({
  gid: z.string(),
  title: z.string(),
  source: z.string(),
  itemId: z.string().optional(),
  jobId: z.string().nullish(),
  parentAsin: z.string().nullish(),
  rank: z.number().nullable(),
  units: z.number().nullable(),
  revenue: z.number().nullable(),
  trend: z.number().nullable(),
  entries: z.array(entry),
  reason: z.enum(["complete", "missing", "parent", "summary", "customers", "partial", "ambiguous", "unlinked", "incomplete"]),
});
const machine = z.object({
  agent: z.string(), name: z.string(), ready: z.boolean(), busy: z.boolean(),
  profiles: z.array(z.object({ id: z.string(), name: z.string() })),
});
const progress = z.object({ status, completed: z.number(), waitingCaptcha: z.boolean().optional() });
const collection = progress.extend({
  agent: z.string(), name: z.string(), profile: z.string(),
  total: z.number(),
  cached: z.number(), current: z.string().nullable(), reason: z.string(), errors: z.record(z.string(), z.string()),
});
const salesRunSchema = summary.extend({
  collection: collection.nullish(),
  rows: z.array(rankedDraft),
  matched: z.number().optional(),
  ignored: z.number().optional(),
  changed: z.number().optional(),
  excluded: z.number().optional(),
});
const salesHistorySchema = z.object({ runs: z.array(summary), more: z.boolean() });
export type SalesRun = z.infer<typeof salesRunSchema>;
export type SalesMachine = z.infer<typeof machine>;
export type SalesSummary = z.infer<typeof summary>;
export type RankedDraft = z.infer<typeof rankedDraft>;

export interface SalesHistory {
  runs: SalesSummary[];
  more: boolean;
}

interface SalesBatch {
  gids: readonly string[];
  scope: SalesSummary["scope"];
  reuse?: string;
}

interface SalesImport {
  source: "xray" | "black_box";
  asOf: string;
  files: readonly { name: string; content: string }[];
  allowGeneric: boolean;
}

export interface AmazonSalesClient {
  machines: () => Promise<SalesMachine[]>;
  progress: (runId: string) => Promise<z.infer<typeof progress>>;
  collect: (runId: string, options: { action: "pause" } |
    { action: "start" | "resume" | "retry"; agent: string; profile: string }) => Promise<SalesRun>;
  create: (batch: SalesBatch) => Promise<SalesRun>;
  history: (offset: number) => Promise<SalesHistory>;
  details: (runId: string) => Promise<SalesRun>;
  importReports: (runId: string, reports: SalesImport) => Promise<SalesRun>;
  rankingLink: (runId: string, percent: number) => string;
  exportLink: (runId: string, missing: boolean) => string;
}

function salesReader(request: (path: string, body?: unknown) => Promise<unknown>) {
  return read;
  async function read<T>(schema: z.ZodType<T>, endpoint: string, body?: unknown): Promise<T> {
    try {
      const parsed = schema.safeParse(await request(endpoint, body));
      if (parsed.success) return parsed.data;
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError) {
        throw new Error("Mất kết nối khi đọc báo cáo. Kiểm tra Lịch sử trước khi thử lại.", { cause: error });
      }
      throw error;
    }
    throw new Error("Không đọc được kết quả phân tích. Kiểm tra phiên bản server.");
  }
}

const etsySummary = summary.pick({ id: true, created: true, total: true, covered: true, scope: true })
  .extend({ marketplace: z.literal("ETSY") });
const etsyRun = etsySummary.extend({
  collection: collection.nullish(),
  excluded: z.number().optional(),
  rows: z.array(z.object({
    gid: z.string(), title: z.string(), listingId: z.string().regex(/^[0-9]{6,20}$/).nullable(),
    measured: z.string().nullable(), rank: z.number().int().positive().nullable(),
    orders24h: z.number().int().nonnegative().optional(), daily: z.number().nonnegative().optional(),
    totalOrders: z.number().int().nonnegative().optional(),
    totalViews: z.number().int().nonnegative().optional(),
    views24h: z.number().int().nonnegative().optional(),
    favorites: z.number().int().nonnegative().optional(),
    revenueUsd: z.number().nonnegative().optional(),
    conversionRate: z.number().min(0).max(100).optional(),
    createdOn: z.iso.date().optional(),
    fallbackScore: z.number().min(0).max(100).nullish(),
  })),
});
const etsyHistory = z.object({ runs: z.array(etsySummary), more: z.boolean() });
export type EtsySalesRun = z.infer<typeof etsyRun>;
export type EtsySalesHistory = z.infer<typeof etsyHistory>;

interface EtsySalesClient {
  machines: AmazonSalesClient["machines"];
  create: (batch: Omit<SalesBatch, "reuse">) => Promise<EtsySalesRun>;
  collect: (id: string, options: Parameters<AmazonSalesClient["collect"]>[1] & { cache?: boolean }) => Promise<EtsySalesRun>;
  history: (offset: number) => Promise<EtsySalesHistory>;
  details: (id: string) => Promise<EtsySalesRun>;
  progress: (id: string) => Promise<z.infer<typeof collection>>;
}

export function createEtsySalesClient(request: (path: string, body?: unknown) => Promise<unknown>): EtsySalesClient {
  const path = "/drafts/etsy-sales";
  const analysis = (id: string) => path + "/" + encodeURIComponent(id);
  const read = salesReader(request);
  return {
    machines: async () => (await read(z.object({ machines: z.array(machine) }), path + "/chrome/machines")).machines,
    create: (batch) => read(etsyRun, path, batch),
    collect: (id, options) => read(etsyRun, analysis(id) + "/collect", options),
    history: (offset) => read(etsyHistory, path + "?offset=" + offset),
    details: (id) => read(etsyRun, analysis(id)),
    progress: (id) => read(collection, analysis(id) + "/progress"),
  };
}

export function createAmazonSalesClient(
  store: string,
  request: (path: string, body?: unknown) => Promise<unknown>,
): AmazonSalesClient {
  const path = "/drafts/amazon-sales";
  const analysis = (id: string) => path + "/" + encodeURIComponent(id);
  const download = (id: string) => "/api/v1/operator/seo-cli/" + encodeURIComponent(store) + analysis(id);
  const read = salesReader(request);
  return {
    async machines() {
      const response = await read(z.object({ machines: z.array(machine) }), path + "/chrome/machines");
      return response.machines;
    },
    collect: (runId, options) => read(salesRunSchema, analysis(runId) + "/collect", options),
    progress: (runId) => read(progress, analysis(runId) + "/progress"),
    create: (batch) => read(salesRunSchema, path, batch),
    history: (offset) => read(salesHistorySchema, path + "?offset=" + offset),
    details: (runId) => read(salesRunSchema, analysis(runId)),
    importReports: (runId, reports) => read(salesRunSchema, analysis(runId) + "/reports", {
      ...reports, marketplace: "US", days: 30,
    }),
    rankingLink: (runId, percent) => download(runId) + "/ranking.xlsx?percent=" + percent,
    exportLink: (runId, missing) => download(runId) + "/export?missing=" + missing,
  };
}

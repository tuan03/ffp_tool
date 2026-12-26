import { z } from "zod";

const scopeSchema = z.object({
  mode: z.enum(["filtered", "selection"]),
  since: z.string(),
  until: z.string(),
  status: z.string(),
  search: z.string(),
});
const summary = z.object({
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
  reason: z.enum(["complete", "missing", "parent", "customers", "partial", "ambiguous", "unlinked", "incomplete"]),
});
const salesRunSchema = summary.extend({
  rows: z.array(rankedDraft),
  matched: z.number().optional(),
  ignored: z.number().optional(),
  changed: z.number().optional(),
  excluded: z.number().optional(),
});
const salesHistorySchema = z.object({ runs: z.array(summary), more: z.boolean() });
export type SalesRun = z.infer<typeof salesRunSchema>;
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
  create: (batch: SalesBatch) => Promise<SalesRun>;
  history: (offset: number) => Promise<SalesHistory>;
  details: (runId: string) => Promise<SalesRun>;
  importReports: (runId: string, reports: SalesImport) => Promise<SalesRun>;
  rankingLink: (runId: string, percent: number) => string;
  exportLink: (runId: string, missing: boolean) => string;
}

export function createAmazonSalesClient(
  store: string,
  request: (path: string, body?: unknown) => Promise<unknown>,
): AmazonSalesClient {
  const path = "/drafts/amazon-sales";
  const analysis = (id: string) => path + "/" + encodeURIComponent(id);
  const download = (id: string) => "/api/v1/operator/seo-cli/" + encodeURIComponent(store) + analysis(id);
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
  return {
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

export type ReviewAction = "stop" | "resume" | "retry" | "select" | "clear" | "exported" | "dismissed" | "approve_review" | "remove_results" | "delete_run";

export interface DiscoveryRow {
  asin: string;
  title: string;
  fit?: "pending" | "match" | "review" | "reject";
  reason?: string;
  image: string;
  collection: string;
  keywords: string[];
  status: "existing" | "missing" | "unknown";
  shopify?: { title: string; status: string; adminUrl: string } | null;
  activity?: string;
  decision: string;
  history: string[];
}

interface DiscoveryRun {
  agentName?: string;
  canResumeWithSavedCli?: boolean;
  screening?: boolean;
  id: string;
  agent: string;
  status: string;
  runner: string;
  model: string;
  effort?: string | null;
  niche: string;
  request: string;
  pages: number;
  target?: number | null;
  page: number;
  index: number;
  queries: string[];
  collections: string[];
  reason: string;
  pending?: string[];
  assessmentLimit?: number;
  lastKeyword?: string;
}

export interface ModelEfforts {
  levels: string[];
  default: string | null;
}

export interface DiscoveryLane {
  readonly runner: "codex" | "agy";
  readonly model: string;
  readonly effort: string | null;
  readonly reason: string;
}

interface DiscoveryMachine {
  readonly id: string;
  readonly name: string;
  readonly runner: "codex" | "agy" | null;
  readonly model: string;
  readonly effort: string | null;
  readonly reason: string;
  readonly lanes?: readonly DiscoveryLane[];
}

export interface DiscoverySnapshot {
  machines?: readonly DiscoveryMachine[];
  efforts?: Record<string, Record<string, Record<string, ModelEfforts>>>;
  niche: string;
  agents: Record<string, Record<string, string[]>>;
  agentNames?: Record<string, string>;
  runs: { id: string; created: number; request: string }[];
  run: DiscoveryRun | null;
  rows: DiscoveryRow[];
}

export type DiscoveryStart = { keyword: string; target: number | null } & ({ agent: string; runner?: "codex" | "agy" } | { runner: string });

export interface DiscoveryClient {
  read(store: string, id: string, signal: AbortSignal): Promise<DiscoverySnapshot>;
  start(store: string, input: DiscoveryStart): Promise<string>;
  update(store: string, id: string, action: ReviewAction, asins: readonly string[], agent?: string, runner?: "codex" | "agy"): Promise<void>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(v => typeof v === "string");
}
function validSnapshot(v: unknown): v is DiscoverySnapshot {
  if (!record(v) || typeof v.niche !== "string" || !record(v.agents) ||
    !Object.values(v.agents).every(a => record(a) && Object.values(a).every(strings)) ||
    !Array.isArray(v.runs) || !v.runs.every(r => record(r) && typeof r.id === "string" &&
      typeof r.created === "number" && typeof r.request === "string")) return false;
  if (v.agentNames !== undefined && (!record(v.agentNames) || !Object.values(v.agentNames).every(n => typeof n === "string"))) return false;
  if (v.machines !== undefined && (!Array.isArray(v.machines) || !v.machines.every(m => record(m)
    && typeof m.id === "string" && m.id.length > 0 && typeof m.name === "string"
    && (m.runner === "codex" || m.runner === "agy" || m.runner === null) && typeof m.model === "string"
    && (typeof m.effort === "string" || m.effort === null) && typeof m.reason === "string"
    && (m.lanes === undefined || (Array.isArray(m.lanes) && m.lanes.every(lane => record(lane)
      && (lane.runner === "codex" || lane.runner === "agy") && typeof lane.model === "string"
      && (typeof lane.effort === "string" || lane.effort === null) && typeof lane.reason === "string")))))) return false;
  if (v.efforts !== undefined && (!record(v.efforts) || !Object.values(v.efforts).every(machine =>
    record(machine) && Object.values(machine).every(cli => record(cli) && Object.values(cli).every(spec =>
      record(spec) && strings(spec.levels) && (spec.default === null || typeof spec.default === "string" && spec.levels.includes(spec.default))))))) return false;
  const run = v.run;
  if (run !== null && (!record(run) || !["id", "agent", "status", "runner", "model", "niche", "request", "reason"].every(k => typeof run[k] === "string")
    || !["pages", "page", "index"].every(k => typeof run[k] === "number") || !strings(run.queries) || !strings(run.collections)
    || (run.target != null && typeof run.target !== "number") || (run.effort != null && typeof run.effort !== "string")
    || (run.canResumeWithSavedCli !== undefined && typeof run.canResumeWithSavedCli !== "boolean")
    || (run.assessmentLimit !== undefined && (typeof run.assessmentLimit !== "number" || !Number.isInteger(run.assessmentLimit) || run.assessmentLimit < 0 || run.assessmentLimit > 12))
    || (run.pending !== undefined && !strings(run.pending)) || (run.lastKeyword !== undefined && typeof run.lastKeyword !== "string"))) return false;
  return Array.isArray(v.rows) && v.rows.every(r => record(r) && typeof r.asin === "string" && /^[A-Z0-9]{10}$/.test(r.asin)
    && ["title", "image", "collection", "decision"].every(k => typeof r[k] === "string") && strings(r.keywords)
    && (r.fit === undefined || ["pending","match","review","reject"].includes(String(r.fit)))
    && (r.reason === undefined || typeof r.reason === "string") && strings(r.history) && ["missing","existing","unknown"].includes(String(r.status))
    && (!r.shopify || (record(r.shopify) && typeof r.shopify.adminUrl === "string"
      && /^https:\/\/[a-z0-9-]+\.myshopify\.com\/admin\/products\/\d+$/.test(r.shopify.adminUrl)
      && typeof r.shopify.title === "string" && typeof r.shopify.status === "string")));
}

export function createDiscoveryClient(engineUrl: string, transport: typeof fetch): DiscoveryClient {
  const root = engineUrl.replace(/\/+$/, "") + "/api/v1/asin-discovery/";
  async function request(path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    const res = await transport(root + path, { signal, cache: "no-store", ...(body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }) });
    const value: unknown = await res.json();
    if (!res.ok) throw new Error(record(value) && typeof value.detail === "string" ? value.detail : "Yêu cầu tìm ASIN chưa thành công.");
    return value;
  }
  return {
    async read(store, id, signal) {
      const value = await request(encodeURIComponent(store) + "?runId=" + encodeURIComponent(id), undefined, signal);
      if (!validSnapshot(value)) throw new Error("Server trả danh sách tìm ASIN không hợp lệ.");
      return value;
    },
    async start(store, input) {
      const value = await request(encodeURIComponent(store), input);
      if (!record(value) || typeof value.id !== "string") throw new Error("Chưa nhận được mã lượt tìm.");
      return value.id;
    },
    async update(store, id, action, asins, agent, runner) {
      await request(encodeURIComponent(store) + "/" + encodeURIComponent(id), {
        action,
        asins,
        ...(agent ? { agent } : {}),
        ...(runner ? { runner } : {}),
      });
    },
  };
}

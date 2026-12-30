import { describeCliReason } from "../cli-queue";
import type { GptJobStatus, GptSeoJob, SeoProvider } from "../types";

export type QueueStatusGroup = "all" | "waiting" | "processing" | "attention" | "ready" | "cancelled";
export type QueueProviderFilter = "all" | SeoProvider;

export interface ProviderPresentation {
  readonly label: string;
  readonly description: string;
}

export interface StatusPresentation {
  readonly label: string;
  readonly badgeClassName: string;
  readonly dotClassName: string;
}

export interface QueueSummary {
  readonly key: Exclude<QueueStatusGroup, "all">;
  readonly label: string;
  readonly description: string;
  readonly count: number;
  readonly accentClassName: string;
}

export interface QueueFilters {
  readonly query: string;
  readonly group: QueueStatusGroup;
  readonly provider: QueueProviderFilter;
}

const PROVIDER_PRESENTATIONS: Record<SeoProvider, ProviderPresentation> = {
  gemini: { label: "Gemini", description: "Xử lý tự động qua API" },
  custom_gpt: { label: "GPT Custom", description: "Xử lý thủ công qua GPT" },
  codex_mcp: { label: "Codex MCP", description: "Xử lý thủ công qua MCP" },
};

const STATUS_PRESENTATIONS: Record<GptJobStatus, StatusPresentation> = {
  PENDING: {
    label: "Chờ xử lý",
    badgeClassName: "border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-slate-100",
    dotClassName: "bg-slate-200 dark:bg-slate-700",
  },
  IN_PROGRESS: {
    label: "Đang xử lý",
    badgeClassName: "border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300",
    dotClassName: "bg-blue-600",
  },
  WAITING_INPUT: {
    label: "Cần xử lý",
    badgeClassName: "border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300",
    dotClassName: "bg-amber-700",
  },
  VALIDATING: {
    label: "Đang kiểm tra",
    badgeClassName: "border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300",
    dotClassName: "bg-blue-600",
  },
  NEEDS_CHANGES: {
    label: "Cần chỉnh sửa",
    badgeClassName: "border-orange-200 dark:border-orange-800 bg-orange-50 dark:bg-orange-950/60 text-orange-700 dark:text-orange-300",
    dotClassName: "bg-orange-700",
  },
  REVIEW_READY: {
    label: "Sẵn sàng duyệt",
    badgeClassName: "border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300",
    dotClassName: "bg-emerald-700",
  },
  FAILED: {
    label: "Lỗi xử lý",
    badgeClassName: "border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300",
    dotClassName: "bg-rose-600",
  },
  CANCELLED: {
    label: "Đã hủy",
    badgeClassName: "border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400",
    dotClassName: "bg-slate-100 dark:bg-slate-700",
  },
};

const GROUP_STATUSES: Record<Exclude<QueueStatusGroup, "all">, readonly GptJobStatus[]> = {
  waiting: ["PENDING"],
  processing: ["IN_PROGRESS", "VALIDATING"],
  attention: ["WAITING_INPUT", "NEEDS_CHANGES", "FAILED"],
  ready: ["REVIEW_READY"],
  cancelled: ["CANCELLED"],
};

export function getStatusesForGroup(group: QueueStatusGroup): readonly GptJobStatus[] | undefined {
  return group === "all" ? undefined : GROUP_STATUSES[group];
}

const SUMMARY_DEFINITIONS: readonly Omit<QueueSummary, "count">[] = [
  {
    key: "waiting",
    label: "Chờ xử lý",
    description: "Đang đợi AI nhận việc",
    accentClassName: "text-slate-900 dark:text-slate-100",
  },
  {
    key: "processing",
    label: "Đang xử lý",
    description: "AI đang phân tích và viết",
    accentClassName: "text-blue-700 dark:text-blue-300",
  },
  {
    key: "attention",
    label: "Cần xử lý",
    description: "Cần bổ sung, sửa hoặc thử lại",
    accentClassName: "text-amber-700 dark:text-amber-300",
  },
  {
    key: "ready",
    label: "Sẵn sàng duyệt",
    description: "Có thể mở SEO Review",
    accentClassName: "text-emerald-700 dark:text-emerald-300",
  },
  {
    key: "cancelled",
    label: "Đã hủy",
    description: "Không còn trong luồng xử lý",
    accentClassName: "text-slate-500 dark:text-slate-400",
  },
];

export function getProviderPresentation(provider: string): ProviderPresentation {
  if (provider in PROVIDER_PRESENTATIONS) return PROVIDER_PRESENTATIONS[provider as SeoProvider];
  return {
    label: provider.replaceAll("_", " "),
    description: "AI xử lý chưa xác định",
  };
}

export function getBatchOwnerLabel(ownerId: string): string {
  if (ownerId === "custom_gpt") return "GPT Custom";
  if (ownerId === "codex_mcp:default") return "Máy mặc định";
  if (ownerId.startsWith("codex_mcp:")) return ownerId.slice("codex_mcp:".length);
  return ownerId.replaceAll("_", " ");
}

export function getStatusPresentation(status: string): StatusPresentation {
  if (status in STATUS_PRESENTATIONS) return STATUS_PRESENTATIONS[status as GptJobStatus];
  return {
    label: status.replaceAll("_", " "),
    badgeClassName: "border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300",
    dotClassName: "bg-slate-200 dark:bg-slate-700",
  };
}

export function getStatusGroup(status: GptJobStatus): Exclude<QueueStatusGroup, "all"> {
  if (status === "PENDING") return "waiting";
  if (status === "IN_PROGRESS" || status === "VALIDATING") return "processing";
  if (status === "WAITING_INPUT" || status === "NEEDS_CHANGES" || status === "FAILED") return "attention";
  if (status === "REVIEW_READY") return "ready";
  return "cancelled";
}

export function buildQueueSummaries(
  jobs: readonly GptSeoJob[],
  counts?: Readonly<Record<string, number>>,
): readonly QueueSummary[] {
  return SUMMARY_DEFINITIONS.map(definition => ({
    ...definition,
    count: counts
      ? GROUP_STATUSES[definition.key].reduce((total, status) => total + (counts[status] ?? 0), 0)
      : jobs.filter(job => getStatusGroup(job.status) === definition.key).length,
  }));
}

export function getJobProgress(job: GptSeoJob): { readonly completed: number; readonly total: number } {
  const total = 4;
  if (job.status === "REVIEW_READY") return { completed: total, total };
  return { completed: ["analysis", "research", "keywords", "submission"].filter(stage => Object.hasOwn(job.checkpoints, stage)).length, total };
}

export function canRetryJob(job: GptSeoJob): boolean {
  return job.status === "FAILED" || job.status === "WAITING_INPUT" || job.status === "NEEDS_CHANGES";
}

export function canProcessCliJob(job: GptSeoJob): boolean {
  return job.settings.provider === "codex_mcp" && (job.status === "PENDING" || canRetryJob(job));
}

export function canDeleteQueueJob(job: GptSeoJob): boolean {
  return job.status !== "IN_PROGRESS" && job.status !== "VALIDATING" && job.status !== "CANCELLED";
}

function readSourceString(job: GptSeoJob, keys: readonly string[]): string | undefined {
  if (!job.original || typeof job.original !== "object" || Array.isArray(job.original)) return undefined;
  const source = job.original as Readonly<Record<string, unknown>>;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

export function getJobSourceTitle(job: GptSeoJob): string {
  return job.queueDisplay?.sourceTitle ?? readSourceString(job, ["title", "sourceTitle"]) ?? getJobIdentityLabel(job);
}

export function getJobSourceHandle(job: GptSeoJob): string | undefined {
  return job.queueDisplay?.sourceHandle ?? readSourceString(job, ["handle"]);
}

export function getJobIdentityLabel(job: GptSeoJob): string {
  if (job.source === "etsy") {
    const identity = job.sourceIdentity.trim();
    return /^\d{6,20}$/.test(identity) ? "etsy:" + identity : identity;
  }
  if (job.source === "auto_seo") return `Shopify #${job.sourceIdentity.replace(/^gid:\/\/shopify\/Product\//, "")}`;
  const identity = job.sourceIdentity.replace(/^amazon:/i, "");
  const match = /^([A-Z0-9]{10})(?::(.+))?$/i.exec(identity);
  const child = (job.queueDisplay?.sourceAsin ?? readSourceString(job, ["asin"]))?.trim().toUpperCase();
  const asin = child && /^[A-Z0-9]{10}$/.test(child) ? child : match?.[1]?.toUpperCase();
  return asin ? `ASIN ${asin}${match?.[2] ? ` · ${match[2]}` : ""}` : identity;
}

export function getJobProgressPresentation(job: GptSeoJob, hasDetails = true): {
  readonly label: string; readonly detail: string; readonly completed: number | null;
} {
  const stages = ["analysis", "research", "keywords", "submission"] as const;
  const labels = { analysis: "Phân tích", research: "Nghiên cứu", keywords: "Từ khóa", submission: "Kết quả" };
  const checkpoints = job.queueDisplay?.checkpointStages ?? (hasDetails ? stages.filter(stage => Object.hasOwn(job.checkpoints, stage)) : null);
  const completed = job.status === "REVIEW_READY" ? 4 : checkpoints?.length ?? null;
  const detail = completed === null ? "Mở chi tiết để xem checkpoint" : `${completed}/4 bước đã có checkpoint`;
  if (job.status === "REVIEW_READY") return { label: "Đã hoàn tất kiểm tra", detail: "Kết quả đã sẵn sàng để duyệt", completed };
  if (job.status === "PENDING") return { label: "Chờ AI nhận việc", detail: completed ? detail : "Chưa bắt đầu lượt xử lý mới", completed };
  if (job.status === "VALIDATING") return { label: "Đang kiểm tra kết quả", detail, completed };
  const lastStage = stages.filter(stage => checkpoints?.includes(stage)).at(-1);
  return { label: lastStage ? `Đã lưu: ${labels[lastStage]}` : job.status === "IN_PROGRESS" ? "AI đang xử lý" : "Chưa có checkpoint hiển thị", detail, completed };
}

export function getJobIssueSummary(job: GptSeoJob): string | null {
  if (!canRetryJob(job)) return null;
  if (job.error?.startsWith("CLASSIFICATION_")) {
    const explanation = describeCliReason(job.error);
    if (explanation !== job.error) {
      const titles = job.classificationCollectionTitles?.map(title => `“${title}”`).join(", ");
      const original = job.original && typeof job.original === "object" && "crawlerConfiguredProductType" in job.original
        ? job.original.crawlerConfiguredProductType : undefined;
      const productType = job.queueDisplay?.configuredProductType ?? (typeof original === "string" ? original.slice(0, 80) : undefined);
      return [explanation, productType && `Loại sản phẩm đang gửi là “${productType}”.`,
        titles && `Collection liên quan gồm ${titles}.`, ...job.classificationCollectionRules ?? []].filter(Boolean).join(" ");
    }
  }
  const issue = job.error?.toLowerCase() ?? "";
  if (job.error === "PROFILE_COLLECTION_REQUIRED") return "Thiếu collection bắt buộc của hồ sơ sản phẩm. Kiểm tra collection và quyền truy cập Shopify.";
  if (job.error === "NOTEBOOK_SET_UNCERTAIN") return "Chưa xác định được bộ sổ kèm bút và hộp. Kiểm tra ảnh chính của mẫu rồi thử lại.";
  if (job.error === "NIV_EDITION_UNCERTAIN") return "Chưa xác nhận được sách NIV có khắc. Kiểm tra bản dịch, ảnh sách và thông tin cá nhân hóa của nguồn.";
  if (job.error === "NIV_ENGRAVING_OPTIONS_UNSUPPORTED") return "Form sách NIV có tùy chọn tính phí ngoài bảng khắc mặt trước và mặt sau. Kiểm tra form trước khi thử lại.";
  if (job.error === "PROFILE_PERSONALIZATION_CONFLICT") return "Có lựa chọn chưa phân loại được hoặc ô cá nhân hóa phụ thuộc vào biến thể của nguồn. Kiểm tra form trước khi thử lại.";
  if (job.error === "PREAUREUM_BACKGROUND_UNSUPPORTED") return "Mẫu túi có tùy chọn nền chưa được hỗ trợ. Kiểm tra form trước khi thử lại.";
  if (job.error === "NEW_PRODUCT_PROFILE_REQUIRED" || job.error === "PRODUCT_PROFILE_REQUIRED") {
    return "Thiếu hồ sơ phù hợp đang bật hoặc bảng giá chưa có biến thể. Mở Hồ sơ loại SP để bổ sung rồi thử lại.";
  }
  if (job.error === "PRODUCT_PROFILE_INVALID") {
    return "Hồ sơ sản phẩm không khớp với bản đã xác nhận. Kiểm tra Hồ sơ loại SP rồi chạy lại SEO.";
  }
  if (job.error === "PRODUCT_PROFILE_AMBIGUOUS") {
    return "AI chưa thể phân loại chắc chắn sản phẩm này từ hình ảnh và breadcrumb. Kiểm tra lại hình ảnh hoặc hồ sơ loại SP rồi thử lại.";
  }
  if (job.error && ["KEYWORD_CONFLICT", "CUSTOMIZER_FORM_MISSING", "SEO_PERSONALIZATION_UNVERIFIED"].includes(job.error)) return describeCliReason(job.error);
  if (job.error === "SEO_DESCRIPTION_POLICY" || issue.includes("visual-design-only policy")) return describeCliReason("SEO_DESCRIPTION_POLICY");
  if (issue.includes("unsupported personalization claim")) return describeCliReason("SEO_PERSONALIZATION_UNVERIFIED");
  if (/quota|rate.limit|resource.exhausted|429/.test(issue)) return "Máy xử lý đã chạm giới hạn quota. Kiểm tra tài khoản trước khi thử lại.";
  if (/token.expired|unauthori[sz]ed|invalid.token|authentication/.test(issue)) return "Quyền truy cập đã hết hạn hoặc không hợp lệ. Kiểm tra kết nối máy.";
  if (/timeout|timed.out|lease.expired|lease_expired/.test(issue)) return "Phiên xử lý đã hết thời gian hoặc mất kết nối. Kiểm tra máy trước khi thử lại.";
  if (job.status === "NEEDS_CHANGES" || /validat|schema/.test(issue)) return "Kết quả chưa đạt yêu cầu kiểm tra. Mở chi tiết để xem phần cần chỉnh.";
  if (job.status === "WAITING_INPUT") return "Cần bổ sung đầu vào hoặc kiểm tra máy xử lý trước khi tiếp tục.";
  return "Lượt xử lý chưa hoàn tất. Kiểm tra chi tiết trước khi thử lại.";
}

export function filterQueueJobs(jobs: readonly GptSeoJob[], filters: QueueFilters): readonly GptSeoJob[] {
  const normalizedQuery = filters.query.trim().toLocaleLowerCase();
  return jobs.filter(job => {
    if (filters.group !== "all" && getStatusGroup(job.status) !== filters.group) return false;
    if (filters.provider !== "all" && job.settings.provider !== filters.provider) return false;
    if (!normalizedQuery) return true;

    const searchableText = [
      job.id,
      job.sourceIdentity,
      getJobIdentityLabel(job),
      getJobSourceTitle(job),
      getJobSourceHandle(job),
      job.source,
      getProviderPresentation(job.settings.provider).label,
      job.settings.provider,
    ].join(" ").toLocaleLowerCase();
    return searchableText.includes(normalizedQuery);
  });
}

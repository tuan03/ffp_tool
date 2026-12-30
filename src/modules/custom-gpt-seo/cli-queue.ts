import { z } from "zod";

const effort = z.object({ levels: z.array(z.string()), default: z.string().nullable() });
const profile = z.object({ runner: z.string(), model: z.string(), effort: z.string().nullable(), reason: z.string() });
const snapshot = z.object({
  availability: z.object({ total: z.number().int().nonnegative(), assigned: z.number().int().nonnegative(), available: z.number().int().nonnegative() }).optional(),
  availabilityError: z.string().optional(),
  machines: z.array(z.object({ profile: profile.nullish(), lanes: z.array(profile.extend({ busyStore: z.string().nullish() })).optional(),
    id: z.string(), name: z.string(), enabled: z.boolean(), granted: z.boolean(), busyStore: z.string().nullish(),
    models: z.record(z.string(), z.array(z.string())), efforts: z.record(z.string(), z.record(z.string(), effort)) })),
  batches: z.array(z.object({ audit: z.boolean().optional(), agentName: z.string().optional(), runner: z.string().optional(), effort: z.string().nullish(), id: z.string(), status: z.string(), agent: z.string(), model: z.string(),
    current: z.string().nullable(), productLabel: z.string().optional(),
    lastToolError: z.object({ tool: z.string(), code: z.string(), summary: z.string(), at: z.number().optional() }).nullish(),
    diagnostic: z.string().nullish(),
    progressRetry: z.number().int().min(0).max(3).optional(),
    reservedJobIds: z.array(z.string()), pausing: z.boolean(), autoResume: z.boolean().optional(), total: z.number(), reason: z.string(), outcomes: z.array(z.object({
      jobId: z.string(), productLabel: z.string().optional(), status: z.string(), reason: z.string(), detail: z.string().optional() })) })),
});

export type CliQueueSnapshot = z.infer<typeof snapshot>;
export interface CliAssignment {
  readonly owner: string;
  readonly phase: "assigned" | "running" | "paused";
}

export function getCliAssignments(queue: CliQueueSnapshot): ReadonlyMap<string, CliAssignment> {
  const assignments = new Map<string, CliAssignment>();
  for (const batch of queue.batches) {
    const machineName = batch.agentName || queue.machines.find(machine => machine.id === batch.agent)?.name || batch.agent;
    const runner = batch.runner === "codex" ? "Codex" : batch.runner?.toUpperCase();
    const owner = [runner, machineName].filter(Boolean).join(" · ");
    for (const id of batch.reservedJobIds) {
      const phase = batch.status === "paused" ? "paused" : batch.status === "running" && id === batch.current ? "running" : "assigned";
      assignments.set(id, { owner, phase });
    }
  }
  return assignments;
}
const explanations: Record<string, string> = {
  WORKER_STORE_DISABLED: "Hãy bật nhận job MCP cho store trong mục Máy & phiên chạy.",
  GATEWAY_UNAVAILABLE: "Chưa kết nối được hàng đợi để kiểm tra số sản phẩm.",
  SEO_AGENT_UNAVAILABLE: "Chưa đọc được số sản phẩm có thể giao.",
  CLI_QUOTA: "CLI đã hết hạn mức. Có thể tiếp tục lô sau khi hạn mức được cấp lại.",
  CLI_NO_DRAFT: "CLI đã dừng trước khi gửi bản SEO. Kiểm tra kết nối MCP rồi tiếp tục.",
  CLI_NO_PROGRESS: "CLI đã tiếp tục hai lần mà chưa lưu thêm bước SEO. Kiểm tra phiên CLI rồi bấm Tiếp tục.",
  CLI_CAPACITY_CHANGED: "Máy đã đổi số tác vụ đồng thời hoặc CLI mặc định. Kiểm tra Cài đặt trên Windows Agent.",
  OPERATOR_PAUSED: "Đã tạm dừng theo yêu cầu.",
  JOB_RESERVED_BY_OTHER: "Sản phẩm đã được giao cho lô khác.",
  PRODUCT_IDENTITY_AMBIGUOUS: "Ảnh chưa đủ để xác định đúng sản phẩm.",
  IMAGE_UNUSABLE: "Ảnh sản phẩm chưa dùng được.",
  STALE_SOURCE: "Dữ liệu nguồn đã thay đổi.",
  VALIDATION_REPAIR_EXHAUSTED: "Bản SEO vẫn chưa đạt kiểm tra sau khi sửa.",
  SEO_DESCRIPTION_POLICY: "Mô tả cần sửa theo quy tắc nội dung của store.",
  CUSTOMIZER_FORM_MISSING: "Thiếu form Customize để xác nhận tùy chỉnh sản phẩm.",
  SEO_PERSONALIZATION_UNVERIFIED: "Nội dung SEO có nhắc đến tùy chỉnh nhưng form Customize chưa được xác nhận.",
  KEYWORD_CONFLICT: "Cần kiểm tra từ khóa theo quy tắc SEO của store. Các mẫu Amazon và Etsy có thể dùng chung từ khóa phù hợp. Hãy thử lại.",
  CLASSIFICATION_UNRESOLVED: "Chưa xác định được collection phù hợp với ảnh của biến thể và quy tắc của store.",
  CLASSIFICATION_AMBIGUOUS: "Ảnh của biến thể phù hợp với nhiều collection. Cần xác nhận collection muốn dùng.",
  CLASSIFICATION_RULES_NOT_MET: "Loại sản phẩm và các tag sẽ gửi chưa đáp ứng điều kiện của collection.",
  CLASSIFICATION_RULES_UNSUPPORTED: "Chưa thể xác minh điều kiện Shopify của collection từ dữ liệu sản phẩm sẽ gửi.",
  CLI_NOT_CONFIGURED: "Mở Cài đặt trên Windows Agent và chọn đường dẫn CLI.",
  CLI_PATH_INVALID: "Kiểm tra đường dẫn CLI trên máy.",
  CLI_VERSION_UNSUPPORTED: "Phiên bản CLI trên máy chưa hỗ trợ các lệnh cần thiết.",
  CLI_MODEL_UNAVAILABLE: "Chọn lại model và mức suy luận trên Windows Agent.",
  CLI_HELPER_UNAVAILABLE: "Máy thiếu chương trình hỗ trợ MCP.",
  CLI_EDGE_BLOCKED: "Cloudflare chặn kết nối của Windows Agent tới API SEO.",
  CLI_MCP_DENIED: "Server từ chối quyền truy cập MCP hoặc tiến độ SEO của lượt này.",
  CLI_MCP_START_TIMEOUT: "Codex chưa mở được phiên MCP trong thời gian chờ.",
  CLI_MCP_START_FAILED: "Codex báo lỗi khi mở phiên MCP. Xem nhật ký Windows Agent.",
  CLI_MCP_TOOLS_FAILED: "Codex chưa tải được danh sách công cụ SEO qua MCP. Xem nhật ký Windows Agent.",
  CLI_MCP_PROBE_UNSUPPORTED: "Cần cập nhật server để kiểm tra MCP bằng tiến trình Codex.",
  CLI_SERVER_UNREACHABLE: "Agent chưa kết nối được API FFP.",
  CLI_PROTOCOL_ERROR: "Agent chưa xác nhận được tiến độ. Bấm Tiếp tục để đối chiếu sản phẩm hiện tại.",
  CLI_PROGRESS_UNAVAILABLE: "Không đọc được tiến độ sau 3 lần thử lại. Kiểm tra kết nối rồi bấm Tiếp tục.",
  CLI_PROGRESS_INVALID: "API tiến độ trả dữ liệu sai định dạng sau 3 lần thử lại. Kiểm tra server và proxy.",
  CLI_PROGRESS_REJECTED: "Server từ chối yêu cầu kiểm tra tiến độ. Kiểm tra mã HTTP bên dưới.",
  CLI_GATEWAY_RETRY: "Đang kết nối lại để đối chiếu kết quả với server.",
  CLI_REPEATED_SCHEMA_ERROR: "3 sản phẩm liên tiếp gặp cùng lỗi dữ liệu MCP. Đã giữ lại sản phẩm hiện tại để kiểm tra.",
  MCP_INVALID_ARGUMENTS: "AI gửi thiếu hoặc sai định dạng dữ liệu MCP. Hãy xem các trường cần sửa.",
  INVALID_ANALYSIS: "Phân tích ảnh chưa đủ dữ liệu hợp lệ cho từng ảnh.",
  CLI_CONFIG_CHANGED: "Cấu hình CLI trên máy đã thay đổi. Kiểm tra cấu hình của lô trước khi tiếp tục.",
  CLI_PROBE_PENDING: "Đang chờ Windows Agent kiểm tra CLI.",
  CLI_AUTH: "Cần đăng nhập CLI trên Windows Agent.",
  CLI_IMAGE_UNAVAILABLE: "AGY chưa đọc đúng ảnh thử qua MCP. Kiểm tra CLI rồi tiếp tục lô.",
  CLI_UNAVAILABLE: "Kiểm tra CLI, model và kết nối MCP trên máy đã chọn.",
  CLI_PROMPT_UNAVAILABLE: "Agent không đọc được hướng dẫn SEO. Hãy cập nhật hoặc cài lại Windows Agent rồi bấm Tiếp tục.",
  CLI_TIMEOUT: "CLI đã hết thời gian xử lý sản phẩm.",
  AGENT_DISCONNECTED: "Máy mất kết nối. Lô sẽ đối chiếu kết quả khi máy kết nối lại.",
  CHECK_DELIVERY: "Đang chờ server xác nhận bàn giao.",
  LEASE_RECOVERY_PENDING: "Đang chờ thu hồi phiên cũ để tiếp tục sản phẩm.",
  PROFILE_PERSONALIZATION_CONFLICT: "Có lựa chọn chưa phân loại được hoặc ô cá nhân hóa phụ thuộc vào biến thể của nguồn.",
  NOTEBOOK_SET_UNCERTAIN: "Ảnh chính chưa đủ rõ để xác định bộ sổ kèm bút và hộp.",
  NIV_ENGRAVING_OPTIONS_UNSUPPORTED: "Chưa xác định được lựa chọn khắc hoặc phụ phí trong form NIV.",
  PREAUREUM_BACKGROUND_UNSUPPORTED: "Chưa xác định được lựa chọn nền của túi.",
  CLI_PRODUCT_FAILED: "CLI chưa hoàn tất bản SEO cho sản phẩm này.",
  JOB_UNAVAILABLE: "Sản phẩm đã đổi trạng thái hoặc đã được máy khác nhận.",
};

export function describeCliReason(reason: string): string {
  return explanations[reason] ?? reason;
}

async function request(store: string, route = "", body?: unknown, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch("/api/v1/operator/seo-cli/" + encodeURIComponent(store) + route, {
    method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store", signal,
    headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload: unknown = await response.json();
  if (!response.ok) {
    const detail = z.object({ detail: z.string() }).safeParse(payload);
    throw new Error(detail.success ? describeCliReason(detail.data.detail) : "Chưa kết nối được máy xử lý SEO.");
  }
  return payload;
}

export async function readCliQueue(store: string, mode: "waiting" | "attention" | null, query: string, signal: AbortSignal): Promise<CliQueueSnapshot> {
  const filters = mode ? "?" + new URLSearchParams({ mode, query }) : "";
  const parsed = snapshot.safeParse(await request(store, filters, undefined, signal));
  if (!parsed.success) throw new Error("Chưa đọc được danh sách sản phẩm đã giao. Hãy làm mới SEO Queue.");
  return { ...parsed.data, batches: parsed.data.batches.filter(batch => !batch.audit) };
}

export async function startCliQueue(store: string, body: unknown): Promise<number> {
  const receipt = z.object({ total: z.number().int().positive() }).safeParse(await request(store, "/start", body));
  if (!receipt.success) throw new Error("Chưa xác nhận được số lượng. Kiểm tra lô vừa giao trước khi thử lại.");
  return receipt.data.total;
}

export async function changeCliQueue(store: string, route: string, body: unknown): Promise<void> {
  await request(store, route, body);
}

import { z } from "zod";

const effort = z.object({ levels: z.array(z.string()), default: z.string().nullable() });
const snapshot = z.object({
  machines: z.array(z.object({ profile: z.object({ runner: z.string(), model: z.string(),
    effort: z.string().nullable(), reason: z.string() }).nullish(), id: z.string(), name: z.string(), enabled: z.boolean(), granted: z.boolean(), busyStore: z.string().nullish(),
    models: z.record(z.string(), z.array(z.string())), efforts: z.record(z.string(), z.record(z.string(), effort)) })),
  batches: z.array(z.object({ agentName: z.string().optional(), runner: z.string().optional(), effort: z.string().nullish(), id: z.string(), status: z.string(), agent: z.string(), model: z.string(),
    current: z.string().nullable(), pausing: z.boolean(), total: z.number(), reason: z.string(), outcomes: z.array(z.object({
      jobId: z.string(), status: z.string(), reason: z.string() })) })),
});

export type CliQueueSnapshot = z.infer<typeof snapshot>;
const explanations: Record<string, string> = {
  WORKER_STORE_DISABLED: "Hãy bật nhận job MCP cho store trong mục Máy & phiên chạy.",
  CLI_QUOTA: "CLI đã hết hạn mức. Có thể tiếp tục lô sau khi hạn mức được cấp lại.",
  CLI_NO_DRAFT: "CLI đã dừng trước khi gửi bản SEO. Kiểm tra kết nối MCP rồi tiếp tục.",
  PRODUCT_IDENTITY_AMBIGUOUS: "Ảnh chưa đủ để xác định đúng sản phẩm.",
  IMAGE_UNUSABLE: "Ảnh sản phẩm chưa dùng được.",
  STALE_SOURCE: "Dữ liệu nguồn đã thay đổi.",
  VALIDATION_REPAIR_EXHAUSTED: "Bản SEO vẫn chưa đạt kiểm tra sau khi sửa.",
  CLASSIFICATION_UNRESOLVED: "Chưa xác định được collection hoặc loại sản phẩm.",
  CLI_NOT_CONFIGURED: "Mở Cài đặt trên Windows Agent và chọn đường dẫn CLI.",
  CLI_PATH_INVALID: "Kiểm tra đường dẫn CLI trên máy.",
  CLI_VERSION_UNSUPPORTED: "Phiên bản CLI trên máy chưa hỗ trợ các lệnh cần thiết.",
  CLI_MODEL_UNAVAILABLE: "Chọn lại model và mức suy luận trên Windows Agent.",
  CLI_HELPER_UNAVAILABLE: "Máy thiếu chương trình hỗ trợ MCP.",
  CLI_EDGE_BLOCKED: "Cloudflare chặn kết nối của Windows Agent tới API SEO.",
  CLI_MCP_DENIED: "Server từ chối quyền truy cập MCP hoặc tiến độ SEO của lượt này.",
  CLI_SERVER_UNREACHABLE: "Agent chưa kết nối được API FFP.",
  CLI_PROTOCOL_ERROR: "API FFP chưa trả đúng phản hồi. Kiểm tra phiên bản server và agent.",
  CLI_CONFIG_CHANGED: "Cấu hình CLI trên máy đã thay đổi. Kiểm tra cấu hình của lô trước khi tiếp tục.",
  CLI_PROBE_PENDING: "Đang chờ Windows Agent kiểm tra CLI.",
  CLI_AUTH: "Cần đăng nhập CLI trên Windows Agent.",
  CLI_IMAGE_UNAVAILABLE: "AGY chưa đọc đúng ảnh thử qua MCP. Kiểm tra CLI rồi tiếp tục lô.",
  CLI_UNAVAILABLE: "Kiểm tra CLI, model và kết nối MCP trên máy đã chọn.",
  CLI_PROMPT_UNAVAILABLE: "Agent không đọc được hướng dẫn SEO. Hãy cập nhật hoặc cài lại Windows Agent rồi bấm Tiếp tục.",
  CLI_TIMEOUT: "CLI đã hết thời gian xử lý sản phẩm.",
  AGENT_DISCONNECTED: "Máy mất kết nối. Có thể tiếp tục trên cùng máy.",
  CHECK_DELIVERY: "Đang chờ xác nhận bàn giao. Bấm Tiếp tục để đối chiếu.",
  LEASE_RECOVERY_PENDING: "Phiên cũ đang được thu hồi. Hãy tiếp tục sau khi job sẵn sàng.",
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

export async function readCliQueue(store: string, signal?: AbortSignal): Promise<CliQueueSnapshot> {
  return snapshot.parse(await request(store, "", undefined, signal));
}

export async function changeCliQueue(store: string, route: string, body: unknown): Promise<void> {
  await request(store, route, body);
}

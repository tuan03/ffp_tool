import { AmazonAsinLink } from "../../shared/components/AmazonAsinLink";
import type { SalesRun } from "../../modules/amazon-crawler";

const reasons: Record<string, string> = {
  AGENT_BUSY: "Máy đang chạy một lô khác.",
  AGENT_PAUSED: "Bật lại nhận việc trên Windows Agent.",
  AUTH_REQUIRED: "Kiểm tra đăng nhập Amazon, Helium 10 và quyền SEO của máy.",
  CHROME_CLOSED: "Mở Chrome với đúng profile đã chọn rồi bấm Tiếp tục.",
  CHROME_PROFILE: "Mở một cửa sổ Chrome duy nhất cho profile đã chọn.",
  CHROME_ACCESS: "Kiểm tra cửa sổ Chrome và tiện ích Helium 10 trên máy.",
  WINDOW_NOT_ACTIVE: "Đưa Chrome ra trước và để trống chuột khi Agent mở Xray.",
  USER_CHECK: "Hoàn tất xác minh trên tab Amazon rồi bấm Tiếp tục để thử lại nhóm này.",
  DOWNLOAD_PERMISSION: "Kiểm tra quyền tải nhiều tệp của Amazon trong Chrome.",
  XRAY_LIMIT: "Helium 10 đã báo hết lượt. Chờ cấp lại lượt rồi tiếp tục.",
  DISCONNECTED: "Kết nối lại Windows Agent.",
  XRAY_ENTRY_MISSING: "Kiểm tra đăng nhập Helium 10 và quyền mở Xray.",
  PIN_HELIUM: "Ghim Helium 10 trên thanh công cụ Chrome.",
  XRAY_NOT_READY: "Xray chưa tải xong. Kiểm tra tiện ích trong Chrome.",
  POWERSHELL_7_REQUIRED: "Mở cấu hình Windows Agent và bấm Kiểm tra Helium 10 để xem lỗi PowerShell hoặc bộ cài.",
  DAY_CHANGED: "Đã sang ngày báo cáo mới theo UTC. Hãy tạo lô mới.",
  CHECK_SAVE_DIALOG: "Chưa xác định được đúng báo cáo Xray. Kiểm tra hộp thoại lưu và thư mục trên Windows Agent → Cấu hình CLI → Helium 10 → Thư mục CSV rồi bấm Tiếp tục.",
  NO_NEW_EXPORT: "Chưa thấy CSV Xray mới. Kiểm tra lịch sử tải bằng Ctrl + J và thư mục trên Agent → Cấu hình CLI → Helium 10 → Thư mục CSV.",
  XRAY_SAVE_INCOMPLETE: "Chưa xác nhận được file CSV sau khi lưu. Kiểm tra hộp thoại Save As và lịch sử tải bằng Ctrl + J.",
  XRAY_DOWNLOAD_PENDING: "CSV chưa tải xong sau 60 giây. Kiểm tra Ctrl + J. Khi tải xong, có thể nhập báo cáo ngay trên lô này.",
  XRAY_AMBIGUOUS: "Có nhiều CSV mới cùng khớp ASIN. Hãy chọn đúng file trong Nhập báo cáo.",
  XRAY_INVALID_REPORT: "Đã thấy CSV mới nhưng chưa đọc được báo cáo đúng ASIN. Kiểm tra nội dung file và mã trên Xray.",
  TIMEOUT: "Đã thử lại nhưng Xray vẫn chưa tải xong. Có thể thử lại ASIN thiếu.",
  NO_CHILD_SALES: "Thiếu số bán riêng",
  NO_DATA: "Thiếu dữ liệu biến thể",
  NO_COLUMNS: "Không đọc được bảng số bán",
  OTHER_ASIN: "ASIN trên Xray khác ASIN yêu cầu",
  CONFLICT: "Số liệu không khớp với báo cáo đã nhập",
};

export function XrayProgress({ job }: { job: NonNullable<SalesRun["collection"]> }): React.JSX.Element {
  const errors = Object.entries(job.errors);
  const status = { running: "Đang lấy số bán", paused: "Đã tạm dừng", done: "Đã kết thúc" };
  return (
    <div className="min-w-0 grow space-y-1 text-sm">
      <div role="status" className="flex flex-wrap items-baseline gap-x-2">
        <strong>{job.waitingCaptcha ? "Chờ xác minh Amazon" : status[job.status]}</strong>
        <span className="tabular-nums">{job.completed}/{job.total} nhóm ASIN</span>
        <span className="text-xs text-slate-600 dark:text-slate-300">
          {job.name}{job.current && <> · <AmazonAsinLink asin={job.current} amazon /></>}{job.cached > 0 && " · Dùng lại " + job.cached + " ASIN"}
        </span>
      </div>
      {job.total > 0 && job.status !== "done" && <progress aria-label="Tiến độ Xray" className="block h-1.5 w-full accent-violet-700"
        max={job.total} value={job.completed} />}
      {job.waitingCaptcha && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900 dark:bg-amber-950 dark:text-amber-200">
        Xác minh trên tab Amazon mà Agent đã mở rồi giữ tab đó ở phía trước. Xray sẽ tự tiếp tục nếu bạn xác minh trong 3 phút.
      </p>}
      {job.reason && <p className="text-amber-800 dark:text-amber-300">{reasons[job.reason] ?? "Kiểm tra máy và kết nối trước khi tiếp tục."}</p>}
      {errors.length > 0 && <details className="text-xs leading-5">
        <summary className="cursor-pointer text-amber-800 dark:text-amber-300">{errors.length} ASIN thiếu số liệu</summary>
        <ul className="max-h-28 overflow-auto">{errors.map(([asin, reason]) =>
          <li key={asin}><AmazonAsinLink asin={asin} amazon /> · {reasons[reason] ?? "Chưa có số bán"}</li>)}</ul>
      </details>}
    </div>
  );
}

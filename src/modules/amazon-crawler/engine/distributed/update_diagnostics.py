"""Safe, actionable messages for the portable Agent update lifecycle."""
from __future__ import annotations

import errno
import re
import urllib.error

from ..observability import redact


UPDATE_STAGE_LABELS = {
    'catalog': 'kiểm tra bản phát hành',
    'preflight': 'kiểm tra trạng thái Agent',
    'compatibility': 'kiểm tra tương thích',
    'download': 'tải bản cập nhật',
    'verify_archive': 'xác minh gói cập nhật',
    'drain': 'chờ công việc và kết quả gửi xong',
    'prepare': 'chuẩn bị bản cập nhật',
    'launch': 'khởi động bộ cài cập nhật',
}


def safe_update_error(error: BaseException) -> str:
    # Signed redirect URLs may contain credentials not known by the Agent.
    return redact(re.sub(r'https?://\S+', '[URL omitted]', str(error)), limit=400)


def update_failure_message(stage: str, error: BaseException) -> str:
    code = f'UPDATE_{stage.upper()}_FAILED'
    label = UPDATE_STAGE_LABELS.get(stage, stage)
    if isinstance(error, urllib.error.HTTPError):
        reason = f'Máy chủ trả HTTP {error.code}.'
    elif isinstance(error, (TimeoutError, urllib.error.URLError, ConnectionError)):
        reason = 'Kết nối bị ngắt hoặc hết thời gian chờ.'
    elif isinstance(error, PermissionError):
        reason = 'Không có quyền truy cập hoặc file đang bị khóa.'
    elif isinstance(error, OSError) and error.errno == errno.ENOSPC:
        reason = 'Ổ đĩa chứa file tạm hoặc chương trình không đủ dung lượng.'
    elif stage == 'preflight':
        reason = 'Agent chưa chạy hoặc thiếu thông tin bản phát hành. Hãy kết nối lại.'
    elif stage == 'compatibility':
        reason = 'Bản phát hành không tương thích hoặc không vượt qua xác thực.'
    elif stage == 'verify_archive':
        reason = 'Gói tải về không vượt qua kiểm tra tính toàn vẹn.'
    else:
        reason = f'Lỗi {type(error).__name__}.'
    return f'Không thể {label}. {reason} [{code}] Chi tiết trong agent-debug.jsonl (Mở thư mục dữ liệu).'

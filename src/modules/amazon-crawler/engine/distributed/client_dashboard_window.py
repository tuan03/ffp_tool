"""Windows-style local dashboard. All Tk calls belong to the main UI thread."""

from __future__ import annotations

import tkinter as tk
import os
from collections.abc import Callable, Mapping
from datetime import datetime, timezone
from tkinter import messagebox, ttk

from .client_storage_pressure import storage_warning_text

STATE_LABELS = {
    "paused": "Tạm dừng", "queued": "Đang chờ", "recovering": "Đang đối chiếu", "running": "Đang xử lý",
    "captcha": "Chờ CAPTCHA", "completed": "Hoàn tất", "failed": "Lỗi",
    "cancelled": "Đã hủy", "interrupted": "Gián đoạn",
}
DELIVERY_LABELS = {
    "none": "—", "pending": "Chờ gửi", "uploading": "Đang gửi", "sent": "Đã gửi",
    "retry": "Chờ thử lại", "quarantined": "Đã cách ly", "cancelled": "Đã hủy",
}
CHANNELS = {"amazon": "Cào Amazon", "etsy": "Cào Etsy", "pinterest": "Pinterest", "discovery": "Tìm ASIN", "seo": "SEO Queue"}
PHASE_LABELS = {
    "keywords": "Sinh từ khóa", "searching": "Tìm trên Amazon", "classifying": "Phân loại",
    "checking": "Đối chiếu Shopify", "seo": "Xử lý SEO", "paused": "Tạm dừng",
    "queued": "Đang chờ", "recovering": "Đang đối chiếu", "starting": "Khởi tạo",
    "product": "Cào sản phẩm", "parent": "Cào sản phẩm chính", "variant_matrix": "Tìm variants",
    "customization": "Amazon Customize", "captcha": "Chờ CAPTCHA", "pinterest": "Pinterest POD",
    "completed": "Hoàn tất", "failed": "Lỗi", "cancelled": "Đã hủy", "interrupted": "Gián đoạn",
}


def _mapping(value: object) -> Mapping[str, object]:
    return value if isinstance(value, dict) else {}


def _rows(value: object) -> list[dict[str, object]]:
    return [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []


def display_time(value: object) -> str:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).astimezone().strftime("%d/%m %H:%M:%S")
    except (ValueError, TypeError):
        return "—"


def elapsed_time(task: Mapping[str, object], now: datetime | None = None) -> str:
    try:
        start = datetime.fromisoformat(str(task.get("startedAt") or "").replace("Z", "+00:00"))
        end = datetime.fromisoformat(str(task["finishedAt"]).replace("Z", "+00:00")) if task.get("finishedAt") else (now or datetime.now(timezone.utc))
        seconds = max(0, int((end - start).total_seconds()))
        return f"{seconds // 3600:02d}:{seconds // 60 % 60:02d}:{seconds % 60:02d}"
    except (ValueError, TypeError):
        return "—"


def variant_progress(task: Mapping[str, object]) -> str:
    total = task.get("variantTotal")
    completed = task.get("variantCompleted")
    progress = str(task.get("progressText") or "")
    if task.get("channel") == "amazon" and isinstance(total, int) and total > 0:
        variants = f"{completed if isinstance(completed, int) else 0}/{total} variants"
        return f"{progress} · {variants}" if progress else variants
    if progress:
        return progress
    return "Đang xử lý…" if task.get("state") in {"running", "captcha"} else "—"


def browser_mode_text(snapshot: Mapping[str, object]) -> str:
    headless = _mapping(snapshot.get("limits")).get("headless")
    if headless is True:
        return "Chạy ẩn (headless)"
    if headless is False:
        return "Hiện cửa sổ Chrome"
    return "Chưa xác định"


class AgentDashboardWindow:
    def __init__(self, snapshot: Callable[[], Mapping[str, object]], action: Callable[[str], None], *, start_minimized: bool = False) -> None:
        self._snapshot = snapshot
        self._action = action
        self._task_rows: dict[str, dict[str, object]] = {}
        self._selected_key = ""
        self._is_closed = False
        if os.name == "nt":
            import ctypes

            # Avoid Windows bitmap scaling and mismatched window/screen coordinates at 125–150% DPI.
            user32 = ctypes.WinDLL("user32", use_last_error=True)
            try:
                user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
            except AttributeError:
                user32.SetProcessDPIAware()
        self.root = tk.Tk()
        self.root.withdraw()
        self.root.title("FFP Agent — Công việc và trạng thái")
        self.root.geometry("1000x700")
        self.root.minsize(860, 650)
        self.root.protocol("WM_DELETE_WINDOW", self.root.withdraw)
        self.root.bind("<Escape>", lambda _event: self.root.withdraw())
        self.root.option_add("*Font", "{Segoe UI} 10")
        style = ttk.Style(self.root)
        if "vista" in style.theme_names():
            style.theme_use("vista")
        style.configure("Treeview", rowheight=28)
        style.configure("Title.TLabel", font=("Segoe UI", 15, "bold"))
        style.configure("Warning.TLabel", foreground="#9a3412")
        style.configure("Metric.TLabel", font=("Segoe UI", 11, "bold"), foreground="#0e7490")

        shell = ttk.Frame(self.root, padding=16)
        shell.pack(fill="both", expand=True)
        shell.columnconfigure(0, weight=1)
        shell.rowconfigure(4, weight=1)
        self.title = ttk.Label(shell, text="FFP Agent", style="Title.TLabel", font=("Segoe UI", 15, "bold"))
        self.title.grid(row=0, column=0, sticky="w")
        self.connection = ttk.Label(shell, text="Đang khởi động…")
        self.connection.grid(row=1, column=0, sticky="w", pady=(5, 3))
        metrics = ttk.Frame(shell)
        metrics.grid(row=2, column=0, sticky="ew", pady=(8, 12))
        self.metrics = []
        for column, caption in enumerate(("Công việc", "Chờ gửi", "Cách ly")):
            metrics.columnconfigure(column, weight=1)
            panel = ttk.LabelFrame(metrics, text=caption, padding=(12, 8))
            panel.grid(row=0, column=column, sticky="ew", padx=(0, 8 if column < 2 else 0))
            label = ttk.Label(panel, text="", style="Metric.TLabel", font=("Segoe UI", 11, "bold"))
            label.pack(anchor="w")
            self.metrics.append(label)
        self.counters = self.metrics[0]
        self.warning = ttk.Label(shell, style="Warning.TLabel", wraplength=1000)
        self.warning.grid(row=3, column=0, sticky="w", pady=(0, 8))

        self.notebook = ttk.Notebook(shell)
        self.notebook.grid(row=4, column=0, sticky="nsew")
        work = ttk.Frame(self.notebook, padding=10)
        history = ttk.Frame(self.notebook, padding=10)
        info = ttk.Frame(self.notebook, padding=10)
        self.notebook.add(work, text="Công việc")
        self.notebook.add(history, text="Lịch sử")
        self.notebook.add(info, text="Cài đặt")
        history.columnconfigure(0, weight=1)
        history.rowconfigure(0, weight=1)
        self.history_notebook = ttk.Notebook(history)
        self.history_notebook.grid(row=0, column=0, sticky="nsew")
        task_history = ttk.Frame(self.history_notebook, padding=8)
        activity_history = ttk.Frame(self.history_notebook, padding=8)
        self.history_notebook.add(task_history, text="Các lượt công việc")
        self.history_notebook.add(activity_history, text="Hoạt động agent")
        for history_panel in (task_history, activity_history):
            history_panel.columnconfigure(0, weight=1)
            history_panel.rowconfigure(1, weight=1)
        info.columnconfigure(0, weight=1)
        info.rowconfigure(0, weight=1)
        self.empty = ttk.Label(work, text="Chưa có công việc. Agent sẽ tự nhận việc khi server phân công.")
        self.empty.pack(anchor="w", pady=(0, 8))
        columns = ("Loại", "Store", "ASIN / Tác vụ", "Trạng thái", "Bước", "Tiến độ", "Thời gian", "Gửi kết quả")
        self.work_tree = self._tree(work, columns, height=9)

        filters = ttk.Frame(task_history)
        filters.grid(row=0, column=0, sticky="ew", pady=(0, 8))
        ttk.Label(filters, text="Loại tác vụ:").pack(side="left")
        self.channel_filter = ttk.Combobox(filters, values=("Tất cả", *CHANNELS.values()), state="readonly", width=12)
        self.channel_filter.set("Tất cả")
        self.channel_filter.pack(side="left", padx=(6, 16))
        ttk.Label(filters, text="Trạng thái:").pack(side="left")
        self.state_filter = ttk.Combobox(filters, values=("Tất cả", *STATE_LABELS.values()), state="readonly", width=18)
        self.state_filter.set("Tất cả")
        self.state_filter.pack(side="left", padx=6)
        for combo in (self.channel_filter, self.state_filter):
            combo.bind("<<ComboboxSelected>>", lambda _event: self.render(self._snapshot()))
        self.history_tree = self._tree(task_history, ("Loại", "Store", "ASIN / Tác vụ", "Trạng thái", "Gửi kết quả", "Nhận lúc", "Bắt đầu", "Kết thúc"), height=5, grid_row=1)
        ttk.Label(activity_history, text="Hoạt động gần đây — tối đa 500 sự kiện mới nhất").grid(row=0, column=0, sticky="w", pady=(0, 4))
        self.events_tree = self._tree(activity_history, ("Thời điểm", "Tác vụ", "Hoạt động"), height=5, grid_row=1)
        self.events_tree.column("Hoạt động", width=420)
        self.info = self._text(info, height=15, grid_row=0)
        self.copy_agent_button = ttk.Button(info, text="Sao chép ID agent", command=lambda: self._copy(str(self._snapshot().get("clientId", ""))))
        self.copy_agent_button.grid(row=1, column=0, sticky="w", pady=6)
        self.cli_window = None
        ttk.Button(info, text="Cấu hình Codex / AGY", command=self.open_cli_settings).grid(row=1, column=0, sticky="e", pady=6)
        ttk.Button(info, text="Đổi kết nối / Chỉnh cấu hình", command=lambda: self._action("reconfigure")).grid(row=2, column=0, sticky="w", pady=6)

        details = ttk.LabelFrame(shell, text="Chi tiết công việc được chọn", padding=8)
        self.details_panel = details
        details.grid(row=5, column=0, sticky="ew", pady=(10, 8))
        self.details = self._text(details, height=5)
        copy_buttons = ttk.Frame(details)
        copy_buttons.pack(fill="x", pady=(4, 0))
        ttk.Button(copy_buttons, text="Sao chép Task ID", command=lambda: self._copy_selected("taskId")).pack(side="left")
        ttk.Button(copy_buttons, text="Sao chép Job ID", command=lambda: self._copy_selected("jobId")).pack(side="left", padx=6)
        for tree in (self.work_tree, self.history_tree):
            tree.bind("<<TreeviewSelect>>", lambda _event, selected_tree=tree: self._select(selected_tree))

        controls = ttk.Frame(shell)
        controls.grid(row=6, column=0, sticky="ew", pady=(4, 0))
        self.pause_button = ttk.Button(controls, text="Tạm ngưng nhận việc", command=lambda: self._action("pause"))
        self.pause_button.pack(side="left")
        ttk.Button(controls, text="Ngắt kết nối / Cài đặt", command=lambda: self._action("reconfigure")).pack(side="left", padx=8)
        more = ttk.Menubutton(controls, text="Thao tác khác ▾")
        menu = tk.Menu(more, tearoff=False)
        menu.add_command(label="Mở thư mục dữ liệu", command=lambda: self._action("folder"))
        menu.add_command(label="Kiểm tra cập nhật", command=lambda: self._action("check_update"))
        menu.add_command(label="Cập nhật và khởi động lại", command=lambda: self._action("update"))
        menu.add_separator()
        menu.add_command(label="Dừng và loại bỏ việc local…", command=self.confirm_stop)
        more.configure(menu=menu)
        more.pack(side="left")
        ttk.Button(controls, text="Thoát agent", command=lambda: self._action("exit")).pack(side="right")
        ttk.Label(shell, text="Đóng bằng X để tiếp tục chạy trong khay hệ thống.").grid(row=7, column=0, sticky="w", pady=(8, 0))
        self.root.bind("<Configure>", self._resize)
        self.render(snapshot())
        if not start_minimized:
            self.show()

    def _resize(self, event: tk.Event) -> None:
        if event.widget is not self.root:
            return
        self.details.configure(height=2 if event.height < 700 else (3 if event.height < 740 else 5))
        wraplength = max(360, event.width - 48)
        self.warning.configure(wraplength=wraplength)
        self.counters.configure(wraplength=wraplength)

    def _tree(self, parent: ttk.Frame, columns: tuple[str, ...], *, height: int, grid_row: int | None = None) -> ttk.Treeview:
        frame = ttk.Frame(parent)
        if grid_row is None:
            frame.pack(fill="both", expand=True)
        else:
            frame.grid(row=grid_row, column=0, sticky="nsew")
        frame.rowconfigure(0, weight=1)
        frame.columnconfigure(0, weight=1)
        tree = ttk.Treeview(frame, columns=columns, show="headings", height=height, selectmode="browse")
        for column in columns:
            tree.heading(column, text=column)
            tree.column(column, width=135, minwidth=100, stretch=True)
        tree.grid(row=0, column=0, sticky="nsew")
        vertical = ttk.Scrollbar(frame, orient="vertical", command=tree.yview)
        vertical.grid(row=0, column=1, sticky="ns")
        horizontal = ttk.Scrollbar(frame, orient="horizontal", command=tree.xview)
        horizontal.grid(row=1, column=0, sticky="ew")
        tree.configure(yscrollcommand=vertical.set, xscrollcommand=horizontal.set)
        return tree

    def _text(self, parent: ttk.Frame, *, height: int, grid_row: int | None = None) -> tk.Text:
        frame = ttk.Frame(parent)
        if grid_row is None:
            frame.pack(fill="both", expand=True)
        else:
            frame.grid(row=grid_row, column=0, sticky="nsew")
        text = tk.Text(frame, height=height, wrap="word", relief="flat", background="#ffffff", padx=8, pady=6, state="disabled")
        text.pack(side="left", fill="both", expand=True)
        scroll = ttk.Scrollbar(frame, command=text.yview)
        scroll.pack(side="right", fill="y")
        text.configure(yscrollcommand=scroll.set)
        return text

    def open_cli_settings(self):
        if self.cli_window and self.cli_window.winfo_exists():
            self.cli_window.lift()
            return
        from .machine_cli_window import MachineCliWindow
        self.cli_window = MachineCliWindow(self.root, str(self._snapshot().get("serverUrl", "")))

    def _set_text(self, widget: tk.Text, content: str) -> None:
        if widget.get("1.0", "end-1c") == content:
            return
        widget.configure(state="normal")
        widget.delete("1.0", "end")
        widget.insert("1.0", content)
        widget.configure(state="disabled")

    def _copy(self, text: str) -> None:
        if text:
            self.root.clipboard_clear()
            self.root.clipboard_append(text)

    def _copy_selected(self, field: str) -> None:
        self._copy(str(self._task_rows.get(self._selected_key, {}).get(field, "")))

    def _select(self, tree: ttk.Treeview) -> None:
        selected = tree.selection()
        if selected:
            self._selected_key = selected[0]
            self._render_details()

    def _render_details(self) -> None:
        task = self._task_rows.get(self._selected_key)
        if not task:
            self.details_panel.grid_remove()
            self._set_text(self.details, "Chọn một công việc để xem ASIN, tiến độ và các ID liên quan.")
            return
        self.details_panel.grid()
        variants = task.get("activeVariants")
        active = ", ".join(str(asin) for asin in variants) if isinstance(variants, list) else ""
        self._set_text(self.details, "\n".join((
            str(task.get("message") or ""),
            f"ASIN được giao: {task.get('asin') or '—'}    |    ASIN hiện tại: {task.get('currentAsin') or '—'}",
            f"Variants đang xử lý: {active or '—'}    |    {variant_progress(task)}",
            f"Task ID: {task.get('taskId')}    |    Job ID: {task.get('jobId')}",
            f"ZIP: {task.get('amazonZip') or '—'}    |    Route: {task.get('networkRoute') or '—'}    |    Profile: {task.get('browserProfile') or '—'}",
            f"Bước: {PHASE_LABELS.get(str(task.get('phase')), 'Đang xử lý')}    |    Gửi kết quả: {DELIVERY_LABELS.get(str(task.get('delivery')), '—')}",
        )))

    def _update_tree(self, tree: ttk.Treeview, rows: list[tuple[str, tuple[object, ...]]]) -> None:
        keys = {key for key, _values in rows}
        removed = [key for key in tree.get_children() if key not in keys]
        if removed:
            tree.delete(*removed)
        for index, (key, values) in enumerate(rows):
            if tree.exists(key):
                if tuple(str(value) for value in tree.item(key, "values")) != tuple(str(value) for value in values):
                    tree.item(key, values=values)
                tree.move(key, "", index)
            else:
                tree.insert("", index, iid=key, values=values)

    def render(self, snapshot: Mapping[str, object]) -> None:
        dashboard = _mapping(snapshot.get("dashboard"))
        self.title.configure(text=f"FFP Agent — {snapshot.get('displayName', '')}")
        connected = "Đã kết nối server" if snapshot.get("isConnected") else "Mất kết nối / đang kết nối lại"
        if snapshot.get("isPaused"):
            operating = (
                "Đang trả việc chưa hoàn tất về hàng đợi"
                if int(snapshot.get("releasingTasks") or 0) > 0
                else "Đã tạm ngưng; không nhận việc"
            )
        else:
            operating = "Đang làm việc" if snapshot.get("activeTasks") else "Sẵn sàng nhận việc"
        if _mapping(snapshot.get("storage")).get("blocked"):
            operating = "Tạm ngưng nhận việc do lưu trữ"
        self.connection.configure(text=f"{connected}  •  {operating}\nTrình duyệt Amazon: {browser_mode_text(snapshot)} (đặt trên máy)\n{snapshot.get('serverUrl', '')}",
                                  foreground="#047857" if snapshot.get("isConnected") else "#b45309")
        self.counters.configure(text=f"{snapshot.get('runningTasks', 0)} chạy · {snapshot.get('queuedTasks', 0)} chờ · {snapshot.get('activeTasks', 0)}/{snapshot.get('maxConcurrentInputs', 0)} slot")
        self.metrics[1].configure(text=f"{snapshot.get('pendingProducts', 0)} sản phẩm · {snapshot.get('pendingResults', 0)} kết quả")
        self.metrics[2].configure(text=f"{snapshot.get('quarantinedUploads', 0)} bản ghi")
        warnings = []
        if snapshot.get("updateMessage"):
            warnings.append(str(snapshot["updateMessage"]))
        storage_warning = storage_warning_text(snapshot.get("storage"))
        if storage_warning:
            warnings.append(storage_warning)
        if snapshot.get("agentStopped"):
            warnings.append("Agent đã dừng do lỗi. Hãy thoát và mở lại agent; xem log trong thư mục dữ liệu.")
        elif snapshot.get("connection") == "NEED_REAUTH":
            warnings.append("Agent Key cần cấp lại. Mở Cài đặt để đăng ký khóa mới; dữ liệu chưa gửi được giữ nguyên.")
        elif snapshot.get("lastError") and not snapshot.get("isConnected"):
            warnings.append("Chưa kết nối được server. Kiểm tra URL, mạng và quyền của Agent; hệ thống sẽ thử lại.")
        if snapshot.get("waitingCaptcha"):
            warnings.append("Cần giải CAPTCHA trong cửa sổ trình duyệt; task sẽ tự tiếp tục.")
        elif snapshot.get("captchaDetected"):
            warnings.append("Lượt hiện tại đã gặp CAPTCHA chưa xác định được ASIN; kiểm tra cửa sổ trình duyệt nếu cần.")
        if snapshot.get("pendingCancellations"):
            warnings.append(f"{snapshot['pendingCancellations']} job còn chờ server xác nhận yêu cầu hủy.")
        if snapshot.get("dashboardUnavailable"):
            warnings.append("Lịch sử local tạm thời không khả dụng; agent vẫn tiếp tục xử lý.")
        self.warning.configure(text="  ".join(warnings))
        if warnings:
            self.warning.grid()
        else:
            self.warning.grid_remove()
        self.pause_button.configure(text="Tiếp tục nhận việc" if snapshot.get("isPaused") else "Tạm ngưng nhận việc")
        history = _rows(dashboard.get("history"))
        self._task_rows = {f"{task.get('taskId')}/{task.get('leaseId')}": task for task in history}
        work = _rows(dashboard.get("tasks"))
        self.empty.configure(text="Chưa có công việc. Agent sẽ tự nhận việc khi server phân công." if not work else "Chọn một dòng để xem chi tiết ASIN và các variants đang xử lý.")
        self._update_tree(self.work_tree, [(f"{task.get('taskId')}/{task.get('leaseId')}", (
            CHANNELS.get(task.get("channel"), "—"), task.get("store") or "—", task.get("currentAsin") or task.get("label", ""), STATE_LABELS.get(str(task.get("state")), "—"),
            PHASE_LABELS.get(str(task.get("phase")), "Đang xử lý"), variant_progress(task), elapsed_time(task),
            DELIVERY_LABELS.get(str(task.get("delivery")), "—"))) for task in work])
        selected_channel = self.channel_filter.get()
        selected_state = self.state_filter.get()
        filtered = [task for task in history if (selected_channel == "Tất cả" or CHANNELS.get(task.get("channel")) == selected_channel)
                    and (selected_state == "Tất cả" or STATE_LABELS.get(str(task.get("state"))) == selected_state)]
        self._update_tree(self.history_tree, [(f"{task.get('taskId')}/{task.get('leaseId')}", (
            CHANNELS.get(task.get("channel"), "—"), task.get("store") or "—", task.get("currentAsin") or task.get("label", ""), STATE_LABELS.get(str(task.get("state")), "—"),
            DELIVERY_LABELS.get(str(task.get("delivery")), "—"), display_time(task.get("receivedAt")),
            display_time(task.get("startedAt")), display_time(task.get("finishedAt")))) for task in filtered])
        self._update_tree(self.events_tree, [(str(event["id"]), (display_time(event.get("timestamp")), event.get("label") or "Agent", event.get("message", "")))
            for event in _rows(dashboard.get("events")) if selected_channel == "Tất cả" or not event.get("channel") or CHANNELS.get(event.get("channel")) == selected_channel])
        resources = _mapping(_mapping(snapshot.get("observability")).get("resources"))
        cache = _mapping(snapshot.get("cache"))
        ram = resources.get("rssBytes")
        ram_text = f"{ram / 1024 / 1024:.0f} MiB" if isinstance(ram, (int, float)) else "Chưa có dữ liệu"
        self._set_text(self.info, "\n".join((
            f"Agent: {snapshot.get('displayName', '')}", f"ID: {snapshot.get('clientId', '')}",
            f"Phiên bản: {snapshot.get('agentVersion', '')}", f"Server: {snapshot.get('serverUrl', '')}",
            f"Trình duyệt Amazon: {browser_mode_text(snapshot)} (do máy này quyết định)",
            f"Link đồng thời: đã chọn {snapshot.get('configuredMaxConcurrentInputs', '—')} · đang áp dụng {snapshot.get('maxConcurrentInputs', '—')} · cấu hình quản trị v{snapshot.get('agentConfigVersion', 0)}",
            f"Khởi động: {display_time(snapshot.get('startedAt'))}",
            f"Giới hạn: {json_limits(_mapping(snapshot.get('limits')))}",
            f"RAM agent và tiến trình con: {ram_text}" + (" (số đo chưa đầy đủ)" if ram is not None and not resources.get("isComplete") else ""),
            f"Browser contexts: {resources.get('browserContexts', 'Chưa có dữ liệu')}  |  Pages: {resources.get('browserPages', 'Chưa có dữ liệu')}  |  Browser processes: {resources.get('browserProcesses', 'Chưa có dữ liệu')}",
            f"Đo tài nguyên lúc: {display_time(resources.get('sampledAt'))}",
            f"Cache: {cache.get('files', 0)} files  |  {cache.get('bytes', 0)} bytes  |  Hit: {cache.get('hit', 0)}  |  Miss: {cache.get('miss', 0)}",
            "Lịch sử: giữ 7 ngày; tối đa 1.000 lượt task và 5.000 sự kiện, bảo vệ dữ liệu công việc local còn tồn tại.",
        )))
        self._render_details()

    def confirm_stop(self) -> None:
        snapshot = self._snapshot()
        tasks = _rows(_mapping(snapshot.get("dashboard")).get("tasks"))
        jobs = {task.get("jobId") for task in tasks}
        question = ("Không đọc được đầy đủ lịch sử local. Dừng và loại bỏ toàn bộ công việc local, bao gồm kết quả đang chờ gửi?"
                    if snapshot.get("dashboardUnavailable") else f"Dừng và loại bỏ {len(tasks)} công việc thuộc {len(jobs)} job?")
        if messagebox.askyesno("Dừng công việc local", question + "\n\nYêu cầu hủy sẽ được gửi tới server khi kết nối lại. Cache sản phẩm được giữ nguyên.", parent=self.root, icon="warning"):
            self._action("stop")

    def show(self) -> None:
        self.root.deiconify()
        self.root.lift()
        self.root.focus_force()

    def close(self) -> None:
        if not self._is_closed:
            self._is_closed = True
            self.root.destroy()


def json_limits(limits: Mapping[str, object]) -> str:
    return "  |  ".join(f"{key}: {value}" for key, value in limits.items())

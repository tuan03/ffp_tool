"""Machine-local CLI settings. Worker threads never touch Tk widgets."""
from queue import Empty, Queue
from threading import Thread
import tkinter as tk
from tkinter import filedialog, ttk

from .discovery_ai import executable, local_catalog
from .machine_cli import REASONS, RUNNERS, inspect_cli, load_preferences, preferences_path, resolve_binary, save_preferences
from .heyetsy_agent import check_etsy, installed_profiles, save_etsy_profile
from .xray_agent import check_profile, chrome_profiles, etsy_profile, save_profile, selected_profile

CHROME_CHECK_MESSAGES = {
    "PINNED": "Đã thấy Helium 10. Agent sẽ kiểm tra đăng nhập và hạn mức khi chạy Xray.",
    "INACTIVE_TAB": "Đã thấy Helium 10. Tiện ích đang tắt trên tab này. Agent sẽ kiểm tra lại khi mở sản phẩm Amazon.",
    "TIMEOUT": "Chrome phản hồi quá lâu (15 giây). Mở cửa sổ Chrome rồi thử lại.",
    "CHROME_PROFILE": "Mở đúng một cửa sổ Chrome cho profile đã chọn rồi thử lại.",
    "PIN_HELIUM": "Hãy ghim Helium 10 lên thanh công cụ Chrome rồi thử lại.",
    "AGENT_BUSY": "Máy đang chạy Xray. Hãy đợi nhóm hiện tại hoàn tất rồi thử lại.",
    "POWERSHELL_UNAVAILABLE": "Không mở được PowerShell 7 hoặc Windows PowerShell 5.1 trên máy này.",
    "XRAY_SCRIPT_MISSING": "Thiếu export-xray.ps1. Hãy giải nén lại toàn bộ gói Windows Agent.",
    "XRAY_SCRIPT_BLOCKED": "Windows chặn script Xray. Hãy nhờ quản trị viên kiểm tra quyền chạy script.",
}


class MachineCliWindow(tk.Toplevel):
    def __init__(self, parent, server):
        super().__init__(parent)
        self.title("Cấu hình CLI trên máy")
        self.transient(parent)
        self.columnconfigure(0, weight=1)
        self.server = server
        self.results = Queue()
        self.fields = {}
        self.models = {}
        self.specs = {}
        self.messages = {}
        self.generations = {r: 0 for r in RUNNERS}
        try:
            prefs = load_preferences()
        except (OSError, ValueError):
            from .machine_cli import preferences
            prefs = preferences({})
        self.default = tk.StringVar(self, value=prefs["seoDefault"])
        for i, runner in enumerate(RUNNERS):
            box = ttk.LabelFrame(self, text=runner.upper(), padding=10)
            box.grid(row=i, column=0, sticky="ew", padx=12, pady=5)
            box.columnconfigure(1, weight=1)
            values = {key: tk.StringVar(self, value=value) for key, value in prefs[runner].items()}
            self.fields[runner] = values
            ttk.Label(box, text="Đường dẫn CLI").grid(row=0, column=0, sticky="w")
            entry = ttk.Entry(box, width=42, textvariable=values["path"])
            entry.grid(row=0, column=1, sticky="ew", padx=5)
            ttk.Button(box, text="Chọn tệp…", command=lambda r=runner: self.choose_path(r)).grid(row=0, column=2)
            ttk.Button(box, text="Tự tìm", command=lambda r=runner: self.choose_path(r, True)).grid(row=0, column=3)
            ttk.Label(box, text="Model").grid(row=1, column=0, sticky="w", pady=5)
            model = ttk.Combobox(box, textvariable=values["model"], state="readonly")
            model.grid(row=1, column=1, sticky="ew", padx=5)
            level = ttk.Combobox(box, textvariable=values["effort"], state="readonly", width=9)
            ttk.Label(box, text="Mức suy luận").grid(row=1, column=2)
            level.grid(row=1, column=3)
            self.models[runner] = model, level
            self.specs[runner] = {}
            model.bind("<<ComboboxSelected>>", lambda _, r=runner: self.levels(r))
            ttk.Button(box, text="Kiểm tra kết nối", command=lambda r=runner: self.check(r, True)).grid(row=2, column=0, sticky="w")
            msg = tk.StringVar(self, value="Chưa kiểm tra")
            self.messages[runner] = msg
            for variable in values.values():
                variable.trace_add("write", lambda *_, m=msg: m.set("Chưa kiểm tra cấu hình này"))
            ttk.Label(box, textvariable=msg, wraplength=460).grid(row=2, column=1, columnspan=3, sticky="w", padx=5)
            entry.bind("<FocusOut>", lambda _, r=runner: self.check(r, False))
            if values["path"].get():
                self.check(runner, False)
        chrome = ttk.LabelFrame(self, text="Helium 10 · Phân tích bán chạy", padding=10)
        chrome.grid(row=2, column=0, sticky="ew", padx=12, pady=5)
        self.profiles = chrome_profiles()
        selected = selected_profile(server)
        self.chrome = ttk.Combobox(chrome, state="readonly", width=32, values=[
            "Tắt Xray trên máy này", *(f'{p["name"]} · {p["id"]}' for p in self.profiles)])
        self.chrome.current(next((i for i, p in enumerate(self.profiles, 1) if p == selected), 0))
        self.chrome.grid(row=0, column=0, sticky="w")
        self.chrome.bind("<<ComboboxSelected>>", lambda _: self.chrome_note.set("Lưu cấu hình để áp dụng cho server này."))
        self.chrome_note = tk.StringVar(self, value="Mở Chrome, ghim Helium 10. Agent dùng chuột khi mở Xray.")
        self.chrome_check = ttk.Button(chrome, text="Kiểm tra Helium 10", command=self.check_chrome)
        self.chrome_check.grid(row=0, column=1, padx=8)
        ttk.Label(chrome, textvariable=self.chrome_note, wraplength=570).grid(row=1, column=0, columnspan=2, sticky="w")
        etsy = ttk.LabelFrame(self, text="HeyEtsy · Phân tích bán chạy", padding=10)
        etsy.grid(row=3, column=0, sticky="ew", padx=12, pady=5)
        self.etsy_profiles = installed_profiles(self.profiles)
        saved = etsy_profile(server)
        self.etsy = ttk.Combobox(etsy, state="readonly", width=32, values=[
            "Tắt HeyEtsy trên máy này", *(f'{p["name"]} · {p["id"]}' for p in self.etsy_profiles)])
        self.etsy.current(next((i for i, p in enumerate(self.etsy_profiles, 1) if p == saved), 0))
        self.etsy.grid(row=0, column=0, sticky="w")
        self.etsy_note = tk.StringVar(self, value="Chọn profile, mở một listing Etsy để kiểm tra rồi lưu cấu hình."
                                     if self.etsy_profiles else "Chưa tìm thấy HeyEtsy trong Chrome.")
        self.etsy.bind("<<ComboboxSelected>>", lambda _: self.etsy_note.set("Lưu cấu hình để áp dụng cho server này."))
        self.etsy_check = ttk.Button(etsy, text="Kiểm tra HeyEtsy", command=self.check_heyetsy)
        self.etsy_check.grid(row=0, column=1, padx=8)
        ttk.Label(etsy, textvariable=self.etsy_note, wraplength=570).grid(row=1, column=0, columnspan=2, sticky="w")
        footer = ttk.Frame(self, padding=10)
        footer.grid(row=4, column=0, sticky="ew")
        ttk.Label(footer, text="CLI mặc định cho SEO Queue").pack(side="left")
        ttk.Combobox(footer, state="readonly", values=RUNNERS, width=9, textvariable=self.default).pack(side="left", padx=8)
        ttk.Button(footer, text="Lưu cấu hình", command=self.save).pack(side="right")
        self.notice = ttk.Label(self, text="", padding=(12, 4))
        self.notice.grid(row=5, column=0, sticky="w")
        self.after(100, self.poll)

    def check_heyetsy(self):
        index = self.etsy.current()
        if index <= 0:
            self.etsy_note.set("Chọn profile Chrome có HeyEtsy.")
            return
        name = self.etsy_profiles[index - 1]["name"]
        self.etsy_check.configure(state="disabled")
        self.etsy_note.set("Đang kiểm tra số liệu HeyEtsy trên tab Etsy (tối đa 15 giây)…")

        def check():
            self.results.put(("heyetsy", index, None, check_etsy(name)))
        Thread(target=check, daemon=True).start()

    def check_chrome(self):
        index = self.chrome.current()
        if index <= 0:
            self.chrome_note.set("Chọn profile Chrome đã đăng nhập Helium 10.")
            return
        self.chrome_check.configure(state="disabled")
        self.chrome_note.set("Đang kiểm tra thanh tiện ích Chrome… (tối đa 15 giây)")
        name = self.profiles[index - 1]["name"]

        def check():
            status = "CHROME_ACCESS"
            try:
                status = check_profile(name)
            finally:
                self.results.put(("xray", index, None, status))
        Thread(target=check, daemon=True).start()

    def selection(self, runner):
        return {k: v.get().strip() for k, v in self.fields[runner].items()}

    def choose_path(self, runner, detect=False):
        path = executable(runner) if detect else filedialog.askopenfilename(parent=self,
            title="Chọn tệp chạy " + runner, filetypes=[("Windows CLI", "*.exe *.cmd *.ps1"), ("Tất cả", "*.*")])
        if path:
            self.fields[runner]["path"].set(path)
            self.check(runner, False)
        elif detect:
            self.messages[runner].set("Chưa tìm được CLI. Hãy chọn tệp đã cài trên máy.")

    def levels(self, runner):
        values = self.fields[runner]
        spec = self.specs[runner].get(values["model"].get(), {})
        levels = spec.get("levels", [])
        self.models[runner][1].configure(values=("", *levels))
        if values["effort"].get() not in levels:
            values["effort"].set(spec.get("default") or "")

    def check(self, runner, test):
        selection = self.selection(runner)
        self.generations[runner] += 1
        generation = self.generations[runner]
        self.messages[runner].set("Đang kiểm tra…" if test else "Đang đọc danh sách model…")
        def worker():
            try:
                binary = resolve_binary(runner, selection["path"])
                if test:
                    check, models, specs = inspect_cli(runner, selection, self.server, refresh=True)
                elif binary:
                    catalog, efforts = local_catalog({runner: binary})
                    models, specs, check = catalog.get(runner, []), efforts.get(runner, {}), None
                else:
                    models, specs, check = [], {}, None
                result = check, models, specs
            except (ValueError, OSError):
                result = None, [], {}
            self.results.put((runner, generation, selection, result))
        Thread(target=worker, daemon=True).start()

    def poll(self):
        while True:
            try:
                runner, generation, selection, result = self.results.get_nowait()
            except Empty:
                break
            if runner == "heyetsy":
                self.etsy_check.configure(state="normal")
                if generation == self.etsy.current():
                    self.etsy_note.set({
                        "READY": "Đã đọc được bảng số liệu HeyEtsy. Lưu cấu hình để nhận lô Etsy.",
                        "OPEN_LISTING": "Mở một listing Etsy và đợi số liệu HeyEtsy hiển thị rồi kiểm tra lại.",
                        "AUTH_REQUIRED": "Đăng nhập HeyEtsy trong Chrome rồi thử lại.",
                        "USER_CHECK": "Hoàn tất xác minh Etsy trong Chrome.",
                        "AGENT_BUSY": "Máy đang phân tích bán chạy.",
                        "CHROME_PROFILE": "Mở đúng profile Chrome đã chọn.",
                        "HEYETSY_LIMIT": "Đã hết lượt HeyEtsy."
                    }.get(result, "Không đọc được HeyEtsy. Kiểm tra Chrome và gói Windows Agent."))
                continue
            if runner == "xray":
                self.chrome_check.configure(state="normal")
                if generation == self.chrome.current():
                    self.chrome_note.set(CHROME_CHECK_MESSAGES.get(result, "Không đọc được thanh tiện ích Chrome. Hãy thử lại."))
                continue
            if generation != self.generations[runner] or selection != self.selection(runner):
                continue
            check, models, specs = result
            self.specs[runner] = specs
            self.models[runner][0].configure(values=models)
            changed = bool(models and selection["model"] not in models)
            if changed:
                self.fields[runner]["model"].set(models[0])
            self.levels(runner)
            if check and not changed and selection == self.selection(runner):
                msg = " · ".join(label + " — " + (REASONS.get(check[k]) or "Đạt kiểm tra kỹ thuật")
                                 for k, label in (("discovery", "Tìm ASIN"), ("seo", "SEO Queue")))
            else:
                msg = "Chọn model và kiểm tra kết nối." if models else "Chưa đọc được model. Kiểm tra đường dẫn và đăng nhập CLI."
            self.messages[runner].set(msg)
        self.after(100, self.poll)

    def save(self):
        values = {runner: self.selection(runner) for runner in RUNNERS}
        enabled = [r for r in RUNNERS if values[r]["path"]]
        if len(enabled) == 1:
            self.default.set(enabled[0])
        try:
            index = self.chrome.current()
            if self.server:
                save_profile(self.server, self.profiles[index - 1]["id"] if index > 0 else "")
                choice = self.etsy.current()
                save_etsy_profile(self.server, self.etsy_profiles[choice - 1]["id"] if choice > 0 else "")
            save_preferences(preferences_path(), {**values, "seoDefault": self.default.get()})
            self.notice.configure(text="Đã lưu. Agent sẽ kiểm tra và báo cấu hình cho server.")
        except OSError:
            self.notice.configure(text="Không lưu được cấu hình trong thư mục người dùng Windows.")

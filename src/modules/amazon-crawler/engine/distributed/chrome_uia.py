"""Windows UI Automation primitives used only in an isolated Agent child process."""
from contextlib import contextmanager
import ctypes as ct
from ctypes import wintypes as wt
from pathlib import Path
import re
import sys
import time


class DriverError(ValueError):
    """A safe diagnostic code, never the contents of the active tab."""


def one(controls, reason="WINDOW_NOT_ACTIVE"):
    if len(controls) != 1:
        raise DriverError(reason)
    return controls[0]


def _function(dll, name, result, *args):
    fn = getattr(dll, name)
    fn.argtypes = args
    fn.restype = result
    return fn


@contextmanager
def browser_lock():
    kernel = ct.WinDLL("kernel32", use_last_error=True)
    create = _function(kernel, "CreateMutexW", wt.HANDLE, ct.c_void_p, wt.BOOL, wt.LPCWSTR)
    handle = create(None, False, r"Local\FFP_XrayExport")
    if not handle:
        raise DriverError("CHROME_ACCESS")
    try:
        wait = _function(kernel, "WaitForSingleObject", wt.DWORD, wt.HANDLE, wt.DWORD)
        if wait(handle, 0) not in (0, 0x80):  # acquired or abandoned
            raise DriverError("AGENT_BUSY")
        try:
            yield
        finally:
            _function(kernel, "ReleaseMutex", wt.BOOL, wt.HANDLE)(handle)
    finally:
        _function(kernel, "CloseHandle", wt.BOOL, wt.HANDLE)(handle)


def _chrome_process(pid):
    kernel = ct.WinDLL("kernel32", use_last_error=True)
    handle = _function(kernel, "OpenProcess", wt.HANDLE, wt.DWORD, wt.BOOL, wt.DWORD)(0x1000, False, pid)
    if not handle:
        return False
    try:
        path = ct.create_unicode_buffer(32768)
        size = wt.DWORD(len(path))
        query = _function(kernel, "QueryFullProcessImageNameW", wt.BOOL, wt.HANDLE, wt.DWORD, wt.LPWSTR, ct.POINTER(wt.DWORD))
        return bool(query(handle, 0, path, ct.byref(size))) and Path(path.value).name.lower() == "chrome.exe"
    finally:
        _function(kernel, "CloseHandle", wt.BOOL, wt.HANDLE)(handle)


class Chrome:
    def __init__(self, profile, step):
        sys.coinit_flags = 0  # UI Automation client runs in a separate MTA.
        import comtypes.client
        if getattr(sys, "frozen", False):
            from comtypes.gen import UIAutomationClient as api
        else:
            api = comtypes.client.GetModule("UIAutomationCore.dll")
        self.api = api
        self.ui = comtypes.client.CreateObject(api.CUIAutomation, interface=api.IUIAutomation)
        self.walker = self.ui.ControlViewWalker
        self.user = ct.WinDLL("user32", use_last_error=True)
        self.foreground = _function(self.user, "GetForegroundWindow", wt.HWND)
        self.activate = _function(self.user, "SetForegroundWindow", wt.BOOL, wt.HWND)
        self.original = self.foreground()
        self.owned = None
        step("UIA")
        frames = self.find(self.ui.GetRootElement(), "ClassName", "Chrome_WidgetWin_1", children=True)
        windows = [frame for frame in frames if _chrome_process(frame.CurrentProcessId)]
        if not windows:
            raise DriverError("CHROME_CLOSED")
        step("CHROME")
        matches = []
        for window in windows:
            avatars = self.find(window, "ClassName", "AvatarToolbarButton")
            if len(avatars) == 1 and avatars[0].CurrentName == profile:
                matches.append(window)
        self.window = one(matches, "MULTIPLE_WINDOWS" if matches else "CHROME_PROFILE")
        self.handle = self.window.CurrentNativeWindowHandle
        step("PROFILE")
        if not self.window.CurrentIsEnabled or self.user.IsIconic(self.handle):
            raise DriverError("WINDOW_NOT_ACTIVE")
        if not self.by_class("OmniboxViewViews"):
            raise DriverError("TOOLBAR_MISSING")
        step("TOOLBAR")

    def find(self, root, prop, value, *, children=False, limit=None):
        condition = self.ui.CreatePropertyCondition(getattr(self.api, f"UIA_{prop}PropertyId"), value)
        scope = self.api.TreeScope_Children if children else self.api.TreeScope_Descendants
        collection = root.FindAll(scope, condition)
        count = collection.Length
        return [collection.GetElement(i) for i in range(count if limit is None else min(count, limit))]

    def by_class(self, name, root=None):
        return self.find(self.window if root is None else root, "ClassName", name)

    def controls(self, root, kind, **kwargs):
        return self.find(root, "ControlType", getattr(self.api, f"UIA_{kind}ControlTypeId"), **kwargs)

    def visible(self, root, kind, label):
        return [el for el in self.controls(root, kind)
                if not el.CurrentIsOffscreen and re.search(label, el.CurrentName or "", re.I)]

    def parent(self, element):
        return self.walker.GetParentElement(element)

    def pattern(self, element, name):
        ptr = element.GetCurrentPattern(getattr(self.api, f"UIA_{name}PatternId"))
        if not ptr:
            raise DriverError("CONTROL_UNAVAILABLE")
        return ptr.QueryInterface(getattr(self.api, f"IUIAutomation{name}Pattern"))

    def invoke(self, element):
        if not element.CurrentIsEnabled or element.CurrentIsOffscreen:
            raise DriverError("WINDOW_NOT_ACTIVE")
        self.pattern(element, "Invoke").Invoke()

    def document(self):
        docs = self.controls(self.window, "Document")
        return next((d for d in docs if not d.CurrentIsOffscreen and
                     not (self.value(d) or "").startswith("chrome-extension://")), None)

    def value(self, element):
        if not element or not element.GetCurrentPropertyValue(self.api.UIA_IsValuePatternAvailablePropertyId):
            return ""
        return self.pattern(element, "Value").CurrentValue or ""

    def address(self):
        return self.pattern(one(self.by_class("OmniboxViewViews")), "Value")

    def active_tab(self):
        # During a navigation Chrome may briefly report no selected tab.
        # Never retry a different or ambiguous selection.
        for attempt in range(4):
            tabs = [tab for tab in self.by_class("Tab") if self.pattern(tab, "SelectionItem").CurrentIsSelected]
            if tabs or attempt == 3:
                return one(tabs)
            time.sleep(0.15)

    def ensure_owned(self):
        if not self.owned or self.active_tab().GetRuntimeId() != self.owned:
            raise DriverError("WINDOW_NOT_ACTIVE")

    def open_tab(self, url):
        labels = ("New tab", "Thẻ mới")
        before = {tab.GetRuntimeId() for tab in self.by_class("Tab")}
        self.invoke(one([b for b in self.by_class("TabStripControlButton") if b.CurrentName in labels]))
        time.sleep(0.8)
        tab = self.active_tab()
        if (tab.GetRuntimeId() in before or tab.CurrentName not in labels
                or len(self.by_class("Tab")) != len(before) + 1):
            raise DriverError("WINDOW_NOT_ACTIVE")
        address = self.address()
        if address.CurrentValue:
            raise DriverError("WINDOW_NOT_ACTIVE")
        self.owned = tab.GetRuntimeId()
        self.ensure_owned()
        address.SetValue(url)
        end = time.monotonic() + 5
        while time.monotonic() < end:
            time.sleep(0.35)
            choices = self.visible(self.window, "ListItem", "^" + re.escape(url) + "(,|$)")
            if choices:
                self.ensure_owned()
                if address.CurrentValue != url:
                    raise DriverError("WINDOW_NOT_ACTIVE")
                self.invoke(one(choices))
                return
        raise DriverError("ADDRESS_UNAVAILABLE")

    def close_owned(self, matches):
        if not self.owned:
            return
        tab = self.active_tab()
        if tab.GetRuntimeId() != self.owned or not matches(self.address().CurrentValue):
            return
        buttons = self.visible(tab, "Button", r"^(Đóng|Close)( tab| thẻ)?$")
        if len(buttons) == 1:
            self.ensure_owned()
            self.invoke(buttons[0])
            if self.original and self.foreground() == self.handle:
                self.activate(self.original)

    def finish(self, matches):
        try:
            self.close_owned(matches)
        except Exception:
            # A disappearing tab during cleanup must not invalidate a verified report.
            return

    def click(self, element):
        """Chrome rejects Expand on the pinned icon. Click only after an exact UIA hit test."""
        rect = element.CurrentBoundingRectangle
        point = wt.POINT((rect.left + rect.right) // 2, (rect.top + rect.bottom) // 2)
        previous, current = wt.POINT(), wt.POINT()
        if self.foreground() != self.handle or not self.user.GetCursorPos(ct.byref(previous)):
            raise DriverError("WINDOW_NOT_ACTIVE")
        if not self.user.SetCursorPos(point.x, point.y):
            raise DriverError("WINDOW_NOT_ACTIVE")
        try:
            time.sleep(0.18)
            self.ensure_owned()
            hit = self.ui.ElementFromPoint(point)
            if (not hit or not self.ui.CompareElements(element, hit) or self.foreground() != self.handle
                    or not self.user.GetCursorPos(ct.byref(current)) or (current.x, current.y) != (point.x, point.y)):
                raise DriverError("WINDOW_NOT_ACTIVE")
            self.user.mouse_event(2, 0, 0, 0, 0)
            self.user.mouse_event(4, 0, 0, 0, 0)
        finally:
            if self.user.GetCursorPos(ct.byref(current)) and (current.x, current.y) == (point.x, point.y):
                self.user.SetCursorPos(previous.x, previous.y)

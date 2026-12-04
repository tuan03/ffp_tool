"""Native ttk surfaces, typography and icons for the agent dashboard."""

import tkinter as tk
from tkinter import ttk

from PIL import Image, ImageDraw, ImageTk

from .client_branding import load_agent_logo, set_agent_window_icon


PAGE = "#f7f9fc"
WHITE = "#ffffff"
INK = "#142640"
MUTED = "#536782"
LINE = "#dce4ee"
BLUE = "#245ff5"
GREEN = "#10804a"
AMBER = "#97500b"
RED = "#b93838"


class DashboardStyle:
    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        self._images = []
        style = ttk.Style(root)
        style.theme_use("clam")
        style.configure(".", font=("Segoe UI", 10), background=WHITE, foreground=INK)
        style.configure("Page.TFrame", background=PAGE)
        style.configure("Title.TLabel", background=PAGE, font=("Segoe UI", 18, "bold"))
        style.configure("Subtitle.TLabel", background=PAGE, foreground=MUTED, font=("Segoe UI", 9))
        style.configure("Small.TLabel", foreground=MUTED, font=("Segoe UI", 9))
        style.configure("Metric.TLabel", font=("Segoe UI", 21, "bold"))
        style.configure("Warning.TLabel", background="#fff5e4", foreground=AMBER, padding=(12, 6))

        def surface(name, base, fill, outline, radius, hover=None, pressed=None):
            element = name + ".surface"
            states = []
            for state, color in (("pressed", pressed), ("active", hover)):
                if color:
                    states.append((state, self._rounded(color, outline or color, radius)))
            style.element_create(element, "image", self._rounded(fill, outline or fill, radius),
                                 *states, border=radius + 1, width=radius * 2 + 1, height=radius * 2 + 1,
                                 padding=0, sticky="nsew")
            _, options = style.layout(base)[0]
            # Native border elements paint after their children. Our opaque surface belongs behind the label.
            style.layout(name, [(element, {key: value for key, value in options.items() if key != "border"})])

        surface("Card.TFrame", "TFrame", WHITE, LINE, 10)
        for name, fill, color in (("Ready", "#e6f5ed", GREEN), ("Busy", "#e9efff", BLUE),
                                  ("Wait", "#fff2df", AMBER), ("Error", "#fcebec", RED)):
            surface(name + ".TLabel", "TLabel", fill, None, 15)
            style.configure(name + ".TLabel", padding=(16, 5), foreground=color, font=("Segoe UI", 9, "bold"))

        for name, base, fill, outline, text, hover, pressed in (
            ("Primary.TButton", "TButton", BLUE, None, WHITE, "#174fd9", "#1646b8"),
            ("Action.TButton", "TButton", WHITE, "#cbd7e6", INK, "#f0f5fc", "#e4ecf6"),
            ("Exit.TButton", "TButton", WHITE, "#cbd7e6", RED, "#fff3f3", "#fbe4e4"),
            ("Action.TMenubutton", "TMenubutton", WHITE, "#cbd7e6", INK, "#f0f5fc", "#e4ecf6"),
        ):
            surface(name, base, fill, outline, 7, hover, pressed)
            style.configure(name, padding=(14, 7), foreground=text, font=("Segoe UI", 10), anchor="center")
            style.map(name, foreground=[("disabled", MUTED), ("active", text)])
        style.configure("Primary.TButton", font=("Segoe UI", 10, "bold"))

        style.configure("Desk.TNotebook", borderwidth=0, tabmargins=(8, 0, 0, 0), background=WHITE)
        style.element_create("Desk.client", "image", self._photo(Image.new("RGB", (128, 128), WHITE)),
                             width=1, height=1, padding=0, sticky="nsew")
        style.layout("Desk.TNotebook", [("Desk.client", {"sticky": "nsew"})])
        tab = Image.new("RGB", (64, 24), WHITE)
        selected = tab.copy()
        ImageDraw.Draw(selected).rectangle((0, 22, 63, 23), fill=BLUE)
        style.element_create("Desk.tab", "image", self._photo(tab), ("selected", self._photo(selected)),
                             border=(0, 0, 0, 2), width=1, height=2, padding=0, sticky="nsew")
        _, options = style.layout("TNotebook.Tab")[0]
        style.layout("Desk.TNotebook.Tab", [("Desk.tab", options)])
        style.configure("Desk.TNotebook.Tab", padding=(12, 8), foreground=MUTED)
        style.map("Desk.TNotebook.Tab", foreground=[("selected", BLUE)], font=[("selected", ("Segoe UI", 10, "bold"))],
                  padding=[("selected", (12, 8))], expand=[("selected", (0, 0, 0, 0))])

        style.configure("Desk.Treeview", background=WHITE, fieldbackground=WHITE, borderwidth=0,
                        rowheight=max(32, round(root.winfo_fpixels("22p"))), font=("Segoe UI", 10))
        style.map("Desk.Treeview", background=[("selected", "#dce9ff")], foreground=[("selected", "#153b80")])
        style.layout("Desk.Treeview", [("Treeview.treearea", {"sticky": "nsew"})])
        heading = Image.new("RGB", (96, 24), "#f5f8fc")
        ImageDraw.Draw(heading).line((0, 23, 95, 23), fill=LINE)
        style.element_create("Desk.heading", "image", self._photo(heading), border=(0, 0, 0, 1), padding=0)
        style.layout("Desk.Treeview.Heading", [("Desk.heading", {"sticky": "nsew", "children": [
            ("Treeheading.padding", {"sticky": "nsew", "children": [("Treeheading.text", {"sticky": "we"})]})]})])
        style.configure("Desk.Treeview.Heading", background="#f3f6fb", foreground=MUTED, padding=(7, 7),
                        font=("Segoe UI", 9, "bold"), relief="flat")
        self.logo = self._photo(load_agent_logo(round(44 * root.winfo_fpixels("1i") / 96)))
        self.inbox = self._icon("inbox", 48)
        self.pause = self._icon("pause", 14)
        self.play = self._icon("play", 14)
        set_agent_window_icon(root)

    def _photo(self, image: Image.Image) -> ImageTk.PhotoImage:
        photo = ImageTk.PhotoImage(image, master=self.root)
        self._images.append(photo)  # ttk holds only the Tcl name of each image.
        return photo

    def _rounded(self, fill: str, outline: str, radius: int) -> ImageTk.PhotoImage:
        # ttk tiles the center. A wide tile avoids thousands of tiny GDI draws when resizing the work panel.
        side = radius * 2 + 96
        image = Image.new("RGB", (side * 3, side * 3), PAGE)
        draw = ImageDraw.Draw(image)
        draw.rounded_rectangle((0, 0, image.width - 1, image.height - 1), radius=radius * 3,
                               fill=fill, outline=outline, width=3)
        return self._photo(image.resize((side, side), Image.Resampling.LANCZOS))

    def _icon(self, kind: str, size: int) -> ImageTk.PhotoImage:
        image = Image.new("RGBA", (144, 144))
        draw = ImageDraw.Draw(image)
        if kind == "inbox":
            draw.rounded_rectangle((0, 0, 143, 143), radius=38, fill="#f0f5ff")
            draw.line([(31, 65), (49, 39), (95, 39), (113, 65), (113, 105), (31, 105), (31, 65),
                       (54, 65), (61, 80), (83, 80), (90, 65), (113, 65)], fill="#6892e6", width=4, joint="curve")
        elif kind == "pause":
            for left in (22, 82):
                draw.rounded_rectangle((left, 21, left + 32, 122), radius=5, fill=WHITE)
        elif kind == "play":
            draw.polygon(((30, 15), (124, 72), (30, 129)), fill=WHITE)
        pixels = round(size * self.root.winfo_fpixels("1i") / 96)
        return self._photo(image.resize((pixels, pixels), Image.Resampling.LANCZOS))

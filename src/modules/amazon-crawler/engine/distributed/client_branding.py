"""Application artwork shared by the web client and the desktop agent."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import TYPE_CHECKING

from PIL import Image

if TYPE_CHECKING:
    from tkinter import Tk


def _assets_directory() -> Path:
    bundle = getattr(sys, "_MEIPASS", None)
    root = Path(bundle) if bundle is not None else Path(__file__).resolve().parents[5]
    return root / "public"


def load_agent_logo(pixels: int) -> Image.Image:
    with Image.open(_assets_directory() / "ffp-logo.png") as logo:
        return logo.resize((pixels, pixels), Image.Resampling.LANCZOS)


def set_agent_window_icon(root: Tk) -> None:
    if sys.platform == "win32":
        root.iconbitmap(default=str(_assets_directory() / "favicon.ico"))
    else:
        from tkinter import PhotoImage

        root.iconphoto(True, PhotoImage(master=root, file=str(_assets_directory() / "ffp-logo.png")))

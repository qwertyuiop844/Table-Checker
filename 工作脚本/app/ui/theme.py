"""
theme.py —— 配色、字体、通用小控件

配色走"浅色办公风"：白底、浅灰分隔线、一个主蓝。理由是这东西会长时间
贴在屏幕边缘，颜色越克制越不打扰；而且要和用户开着的业务系统（大多是
浅色表格页）不打架。
"""

from __future__ import annotations

import tkinter as tk
from tkinter import ttk

# ---------------------------------------------------------------------------
# 颜色
# ---------------------------------------------------------------------------
BG = "#FFFFFF"
SURFACE = "#F6F8FB"
SURFACE_2 = "#EEF2F7"
BORDER = "#E2E8F0"
TEXT = "#1F2937"
TEXT_MUTED = "#6B7280"
TEXT_FAINT = "#9CA3AF"

PRIMARY = "#1F6FB2"
PRIMARY_DARK = "#175A93"
PRIMARY_LIGHT = "#E8F1FA"

OK = "#2E7D32"
OK_LIGHT = "#E8F5E9"
WARN = "#B26B00"
WARN_LIGHT = "#FFF4E5"
DANGER = "#C62828"
DANGER_LIGHT = "#FDECEA"

# 差异类型 → (主色, 浅底色)
KIND_COLORS = {
    "missing_in_ledger": ("#E8590C", "#FFF1E8"),   # 漏录：橙
    "missing_in_system": ("#1D4ED8", "#EAF0FE"),   # 忘删：蓝
    "field_mismatch":    ("#B7791F", "#FFF8E6"),   # 忘标注：琥珀
    "ambiguous":         ("#6B7280", "#F3F4F6"),   # 存疑：灰
}

# 透明色键（Windows 专有的 -transparentcolor），让悬浮球的方形窗口"消失"
TRANSPARENT_KEY = "#FF00FE"

FONT_FAMILY = "Microsoft YaHei UI"
F_BALL = (FONT_FAMILY, 11, "bold")
F_TITLE = (FONT_FAMILY, 11, "bold")
F_BODY = (FONT_FAMILY, 9)
F_SMALL = (FONT_FAMILY, 8)
F_BOLD = (FONT_FAMILY, 9, "bold")
F_BIG = (FONT_FAMILY, 10, "bold")


def style_root(root: tk.Misc) -> ttk.Style:
    """统一 ttk 控件外观（滚动条等）。"""
    st = ttk.Style(root)
    try:
        st.theme_use("clam")
    except tk.TclError:
        pass
    st.configure(
        "DSH.Vertical.TScrollbar",
        gripcount=0,
        background="#C3CEDD",          # 滑块：太浅的话内容溢出时用户看不到能滚
        darkcolor="#C3CEDD",
        lightcolor="#C3CEDD",
        troughcolor="#F1F4F8",
        bordercolor="#F1F4F8",
        arrowcolor="#8A97A8",
        arrowsize=8,
        width=9,
    )
    st.map("DSH.Vertical.TScrollbar", background=[("active", "#9FB0C6")])
    return st


class FlatButton(tk.Label):
    """
    扁平按钮。用 Label 而不是 tk.Button，是为了在 Windows 上完全控住
    背景色和边框（原生 Button 的 3D 边框在浅色面板上很突兀）。
    """

    def __init__(self, master, text: str, command=None, kind: str = "secondary",
                 padx: int = 10, pady: int = 5, font=None, **kw):
        self._kind = kind
        self._command = command
        self._enabled = True

        colors = {
            "primary": (PRIMARY, "#FFFFFF", PRIMARY_DARK),
            "secondary": (SURFACE_2, TEXT, "#E3E9F2"),
            "ghost": (BG, TEXT_MUTED, SURFACE_2),
            "danger": (DANGER_LIGHT, DANGER, "#F9DAD6"),
        }[kind]
        self._bg, self._fg, self._hover = colors

        super().__init__(
            master, text=text, bg=self._bg, fg=self._fg,
            font=font or F_BOLD, padx=padx, pady=pady,
            cursor="hand2", bd=0, **kw,
        )
        self.bind("<Button-1>", self._on_click)
        self.bind("<Enter>", lambda _e: self._paint(self._hover))
        self.bind("<Leave>", lambda _e: self._paint(self._bg))

    def _paint(self, bg: str) -> None:
        if self._enabled:
            self.configure(bg=bg)

    def _on_click(self, _event=None):
        if self._enabled and self._command:
            self._command()

    def set_enabled(self, enabled: bool) -> None:
        self._enabled = enabled
        if enabled:
            self.configure(bg=self._bg, fg=self._fg, cursor="hand2")
        else:
            self.configure(bg=SURFACE_2, fg=TEXT_FAINT, cursor="arrow")

    def set_text(self, text: str) -> None:
        self.configure(text=text)


def hline(master, color: str = BORDER) -> tk.Frame:
    f = tk.Frame(master, bg=color, height=1)
    f.pack_propagate(False)
    return f


class ScrollFrame(tk.Frame):
    """
    可滚动的垂直容器。tkinter 没有现成的，用 Canvas 套 Frame 实现。
    内部用 self.body 作为父容器放内容。
    """

    def __init__(self, master, bg: str = BG, **kw):
        super().__init__(master, bg=bg, **kw)
        self._canvas = tk.Canvas(self, bg=bg, highlightthickness=0, bd=0)
        self._vsb = ttk.Scrollbar(
            self, orient="vertical", command=self._canvas.yview,
            style="DSH.Vertical.TScrollbar",
        )
        self.body = tk.Frame(self._canvas, bg=bg)
        self._win = self._canvas.create_window((0, 0), window=self.body, anchor="nw")

        self._canvas.configure(yscrollcommand=self._vsb.set)
        # 顺序很重要：滚动条必须先 pack，否则 canvas 的 expand=True 会
        # 把整条宽度吃干，滚动条宽度变 0——内容溢出时用户根本看不到能滚。
        # （之前就是这样，卡片被底栏切断却没有滚动条，等于内容丢了。）
        self._vsb.pack(side="right", fill="y")
        self._canvas.pack(side="left", fill="both", expand=True)

        self.body.bind("<Configure>", self._on_body_configure)
        self._canvas.bind("<Configure>", self._on_canvas_configure)
        # 鼠标滚轮：进入区域才接管，避免影响其它控件
        self._canvas.bind("<Enter>", lambda _e: self._bind_wheel(True))
        self._canvas.bind("<Leave>", lambda _e: self._bind_wheel(False))

    def _on_body_configure(self, _event=None) -> None:
        self._canvas.configure(scrollregion=self._canvas.bbox("all"))
        self._sync_scrollbar()

    def _on_canvas_configure(self, event) -> None:
        self._canvas.itemconfigure(self._win, width=event.width)
        self._sync_scrollbar()

    def _sync_scrollbar(self) -> None:
        """
        内容装得下就把滚动条收起来。

        否则空面板右侧会立着一根占满高度的浅色条，看起来像背景漏了条边；
        内容溢出时它又必须出现，所以只能动态显隐。
        留 4px 余量做迟滞，避免"收起来→变宽→内容变矮→再收起来"的抖动。
        """
        need = self.body.winfo_reqheight() > self._canvas.winfo_height() + 4
        mapped = bool(self._vsb.winfo_ismapped())
        if need and not mapped:
            # 必须 before=canvas，否则 canvas 的 expand 会把滚动条宽度吃成 0
            self._vsb.pack(side="right", fill="y", before=self._canvas)
        elif not need and mapped:
            self._vsb.pack_forget()

    def _bind_wheel(self, on: bool) -> None:
        if on:
            self._canvas.bind_all("<MouseWheel>", self._on_wheel)
        else:
            self._canvas.unbind_all("<MouseWheel>")

    def _on_wheel(self, event) -> None:
        if self._canvas.winfo_height() >= self.body.winfo_reqheight():
            return
        self._canvas.yview_scroll(int(-event.delta / 120), "units")

    def clear(self) -> None:
        for child in self.body.winfo_children():
            child.destroy()
        self._canvas.yview_moveto(0)


__all__ = [
    "BG", "SURFACE", "SURFACE_2", "BORDER", "TEXT", "TEXT_MUTED", "TEXT_FAINT",
    "PRIMARY", "PRIMARY_DARK", "PRIMARY_LIGHT", "OK", "OK_LIGHT", "WARN",
    "WARN_LIGHT", "DANGER", "DANGER_LIGHT", "KIND_COLORS", "TRANSPARENT_KEY",
    "FONT_FAMILY", "F_BALL", "F_TITLE", "F_BODY", "F_SMALL", "F_BOLD", "F_BIG",
    "style_root", "FlatButton", "hline", "ScrollFrame",
]

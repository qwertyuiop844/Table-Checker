"""
region_picker.py —— 全屏框选

交互：整个屏幕变暗，鼠标变成十字，按住拖动画出选框，松开即确认，Esc 取消。
关键点：松开后立刻销毁遮罩**再**截图，否则截到的会是这层半透明黑。
"""

from __future__ import annotations

import tkinter as tk
from typing import Callable, Optional

from ..ocr import capture
from . import theme

Box = tuple[int, int, int, int]


class RegionPicker(tk.Toplevel):
    """模态框选窗口。结果通过 on_done(box|None) 回调给出（物理像素坐标）。"""

    def __init__(self, master: tk.Misc, on_done: Callable[[Optional[Box]], None]):
        super().__init__(master)
        self._on_done = on_done
        self._start: Optional[tuple[int, int]] = None
        self._rect = None
        self._size = None
        self._done = False

        vx, vy, vx2, vy2 = capture.get_virtual_screen_rect()
        self._origin = (vx, vy)
        w, h = vx2 - vx, vy2 - vy

        self.overrideredirect(True)
        self.attributes("-topmost", True)
        self.attributes("-alpha", 0.30)
        self.configure(bg="#000000")
        self.geometry(f"{w}x{h}+{vx}+{vy}")

        self.canvas = tk.Canvas(self, bg="#000000", highlightthickness=0, cursor="crosshair")
        self.canvas.pack(fill="both", expand=True)

        # 顶部提示条
        self.canvas.create_rectangle(0, 0, w, 54, fill="#111827", outline="")
        self.canvas.create_text(
            w // 2, 27,
            text="按住鼠标左键拖动，框选系统里的工单表格区域（含表头）　·　松开确认　·　Esc 取消",
            fill="#F9FAFB", font=(theme.FONT_FAMILY, 12, "bold"),
        )

        self.canvas.bind("<ButtonPress-1>", self._on_press)
        self.canvas.bind("<B1-Motion>", self._on_drag)
        self.canvas.bind("<ButtonRelease-1>", self._on_release)
        self.bind("<Escape>", lambda _e: self._finish(None))
        self.focus_force()
        self.grab_set()

    # -- 事件 -----------------------------------------------------------------
    def _on_press(self, event) -> None:
        self._start = (event.x, event.y)
        if self._rect is not None:
            self.canvas.delete(self._rect)
        if self._size is not None:
            self.canvas.delete(self._size)
        self._rect = self.canvas.create_rectangle(
            event.x, event.y, event.x, event.y,
            outline=theme.PRIMARY, width=2, fill="",
        )
        self._size = self.canvas.create_text(
            event.x + 8, event.y + 16, text="", fill="#FFFFFF",
            font=(theme.FONT_FAMILY, 10, "bold"), anchor="w",
        )

    def _on_drag(self, event) -> None:
        if self._start is None or self._rect is None:
            return
        x0, y0 = self._start
        self.canvas.coords(self._rect, x0, y0, event.x, event.y)
        self.canvas.itemconfigure(
            self._size,
            text=f"{abs(event.x - x0)} × {abs(event.y - y0)}",
            anchor="w",
        )
        # 把尺寸标签跟着没被遮住的那一角走
        tx = min(x0, event.x) + 8
        ty = min(y0, event.y) + 14
        self.canvas.coords(self._size, tx, ty)

    def _on_release(self, event) -> None:
        if self._start is None:
            self._finish(None)
            return
        x0, y0 = self._start
        left, right = sorted((x0, event.x))
        top, bottom = sorted((y0, event.y))
        if right - left < 20 or bottom - top < 20:
            # 误点一下不算框选，让用户重来
            self.canvas.delete(self._rect)
            self.canvas.delete(self._size)
            self._rect = self._size = None
            self._start = None
            return
        ox, oy = self._origin
        self._finish((left + ox, top + oy, right + ox, bottom + oy))

    def _finish(self, box: Optional[Box]) -> None:
        if self._done:
            return
        self._done = True
        try:
            self.grab_release()
        except tk.TclError:
            pass
        self.destroy()
        # 稍等一帧，确保遮罩真的从屏幕上撤掉了，再让上层截图
        self.after(60, lambda: self._on_done(box))


def pick_region(master: tk.Misc) -> Optional[Box]:
    """
    阻塞式调用，返回框选结果。用于不支持回调的场景（如命令行自测）。
    注意：内部用 wait_window，调用方必须是主线程。
    """
    holder: dict[str, Optional[Box]] = {"box": None}
    picker = RegionPicker(master, lambda b: holder.update(box=b))
    master.wait_window(picker)
    return holder["box"]


__all__ = ["RegionPicker", "pick_region"]

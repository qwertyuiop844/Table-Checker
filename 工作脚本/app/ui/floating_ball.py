"""
floating_ball.py —— 屏幕边缘的悬浮球

形态：一个圆形小按钮，默认贴在屏幕右侧中部。
    · 左键拖动 → 移动（松手自动吸附到最近的左右边）
    · 左键单击 → 展开/收起核对面板
    · 右键 → 菜单（选台账 / 框选 / 立即核对 / 退出）
    · 右下角红点徽标 → 显示上次核对的差异条数

实现要点：
    1. 用 overrideredirect 去掉标题栏，再用 Windows 的 -transparentcolor
       把窗口底色抠掉，圆形之外的部分才是真正透明的。
    2. 拖动和单击共用左键：按下记录位置，松开时若位移 < 4px 才当单击。
       不这么做的话，用户每拖一次都会误触展开面板。
    3. 拖动时实时跟手，松开再吸附，避免拖到一半被"吸"走。
"""

from __future__ import annotations

import tkinter as tk
from typing import Callable, Optional

from ..ocr import capture
from . import theme

BALL_D = 52          # 圆球直径
MARGIN = 6           # 圆球到窗口边距（留给阴影）
WIN = BALL_D + MARGIN * 2


class FloatingBall(tk.Toplevel):
    def __init__(self, master: tk.Misc,
                 on_click: Optional[Callable[[], None]] = None,
                 on_menu: Optional[Callable[[], Optional[tk.Menu]]] = None,
                 start_corner: str = "right"):
        super().__init__(master)
        self._on_click = on_click
        self._on_menu = on_menu
        self._drag_off: Optional[tuple[int, int]] = None
        self._press_xy: Optional[tuple[int, int]] = None
        self._moved = False
        self._hover = False
        self._badge = 0
        self._state = "idle"          # idle / busy / ok / warn

        self.overrideredirect(True)
        self.attributes("-topmost", True)
        self.configure(bg=theme.TRANSPARENT_KEY)
        try:
            self.attributes("-transparentcolor", theme.TRANSPARENT_KEY)
        except tk.TclError:
            pass
        self.attributes("-alpha", 0.97)

        self.canvas = tk.Canvas(
            self, width=WIN, height=WIN, bg=theme.TRANSPARENT_KEY,
            highlightthickness=0, bd=0, cursor="hand2",
        )
        self.canvas.pack()

        self._draw()
        self._place_initial(start_corner)

        for w in (self.canvas, self):
            w.bind("<ButtonPress-1>", self._on_press)
            w.bind("<B1-Motion>", self._on_motion)
            w.bind("<ButtonRelease-1>", self._on_release)
            w.bind("<Button-3>", self._on_right)
            w.bind("<Enter>", lambda _e: self._set_hover(True))
            w.bind("<Leave>", lambda _e: self._set_hover(False))

    # -- 绘制 ---------------------------------------------------------------
    def _draw(self) -> None:
        c = self.canvas
        c.delete("all")
        cx = cy = WIN / 2
        r = BALL_D / 2

        # 阴影
        c.create_oval(cx - r + 2, cy - r + 3, cx + r + 2, cy + r + 3,
                      fill="#D8DEE8", outline="")

        if self._state == "busy":
            fill = theme.WARN
        elif self._state == "warn":
            fill = theme.DANGER
        elif self._state == "ok":
            fill = theme.OK
        else:
            fill = theme.PRIMARY_DARK if self._hover else theme.PRIMARY

        c.create_oval(cx - r, cy - r, cx + r, cy + r, fill=fill, outline="")

        if self._state == "busy":
            label = "识别中"
            font = (theme.FONT_FAMILY, 9, "bold")
        else:
            label = "核对"
            font = (theme.FONT_FAMILY, 12, "bold")
        # 单行居中。早先版本在下面加了一行小字"工单"，结果压在圆的边缘上，
        # 视觉上像被裁掉了，去掉更干净。
        c.create_text(cx, cy, text=label, fill="#FFFFFF", font=font)

        # 差异徽标
        if self._badge > 0:
            bx, by, br = cx + r - 6, cy - r + 6, 9
            c.create_oval(bx - br, by - br, bx + br, by + br,
                          fill=theme.DANGER, outline="#FFFFFF", width=2)
            c.create_text(bx, by, text=str(self._badge if self._badge < 100 else "99+"),
                          fill="#FFFFFF", font=(theme.FONT_FAMILY, 7, "bold"))

    def _set_hover(self, hover: bool) -> None:
        if hover != self._hover:
            self._hover = hover
            self._draw()

    # -- 交互 ---------------------------------------------------------------
    def _on_press(self, event) -> None:
        self._drag_off = (event.x_root - self.winfo_x(), event.y_root - self.winfo_y())
        self._press_xy = (event.x_root, event.y_root)
        self._moved = False

    def _on_motion(self, event) -> None:
        if self._drag_off is None:
            return
        dx = abs(event.x_root - self._press_xy[0])
        dy = abs(event.y_root - self._press_xy[1])
        if dx > 3 or dy > 3:
            self._moved = True
        x = event.x_root - self._drag_off[0]
        y = event.y_root - self._drag_off[1]
        self.geometry(f"+{x}+{y}")

    def _on_release(self, event) -> None:
        if self._drag_off is None:
            return
        self._drag_off = None
        if not self._moved:
            if self._on_click:
                self._on_click()
            return
        self.snap_to_edge()

    def _on_right(self, event) -> None:
        if not self._on_menu:
            return
        menu = self._on_menu()
        if menu is not None:
            try:
                menu.tk_popup(event.x_root, event.y_root)
            finally:
                menu.grab_release()

    # -- 位置 ---------------------------------------------------------------
    def _place_initial(self, corner: str) -> None:
        sw, sh = capture.get_screen_size()
        x = sw - WIN - 8 if corner != "left" else 8
        y = int(sh * 0.34)
        self.geometry(f"{WIN}x{WIN}+{x}+{y}")

    def snap_to_edge(self, threshold: int = 40) -> None:
        """
        松手后：**只有贴着边缘时才吸附**，其余位置就地停留。

        早先的写法是"永远吸到最近的边"，而且中间那段判断写成了 `x = x`
        的空操作——结果球根本停不到想放的地方：想把它摆在系统表格右侧，
        一松手就被甩到屏幕最右边，每次都得再拖回来。
        用户明确说过"放在屏幕边缘"，但那是**默认位置**，不是强制位置。
        """
        vx, vy, vx2, vy2 = capture.get_virtual_screen_rect()
        x, y = self.winfo_x(), self.winfo_y()

        if x - vx <= threshold:                      # 贴近左边缘 → 吸左
            x = vx + 8
        elif vx2 - (x + WIN) <= threshold:           # 贴近右边缘 → 吸右
            x = vx2 - WIN - 8

        # 无论吸不吸，都不许跑到屏幕外（多显示器用虚拟桌面边界算）
        x = max(vx, min(x, vx2 - WIN))
        y = max(vy, min(y, vy2 - WIN))
        self.geometry(f"{WIN}x{WIN}+{x}+{y}")

    # -- 对外 ---------------------------------------------------------------
    def set_badge(self, count: int) -> None:
        self._badge = max(0, int(count))
        self._draw()

    def set_state(self, state: str) -> None:
        """idle / busy / ok / warn"""
        self._state = state
        self._draw()

    def toggle_visible(self) -> None:
        if self.winfo_viewable():
            self.withdraw()
        else:
            self.deiconify()


__all__ = ["FloatingBall", "WIN"]

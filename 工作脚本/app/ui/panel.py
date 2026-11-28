"""
panel.py —— 展开后的核对面板

信息层级（从用户最关心往下排）：
    1. 一句话结论：对得上 / 发现几处问题        ← 底部固定，永远可见
    2. 差异清单：漏录 / 忘删 / 忘标注 / 存疑      ← 占最大面积
    3. 前置条件：台账选了没、截图框了没           ← 顶部，做完了就"隐入背景"
    4. 操作：识别并核对、导出报告

为什么把结论放底部：用户点开面板，眼睛先落在列表上，列表底部紧跟一句话总结，
比把结论放最上面然后被一堆按钮挤走要好。
"""

from __future__ import annotations

import tkinter as tk
from typing import Optional

from ..contracts import (
    DIFF_AMBIGUOUS, DIFF_FIELD_MISMATCH, DIFF_MISSING_IN_LEDGER,
    DIFF_MISSING_IN_SYSTEM, DIFF_KIND_LABELS, ReconcileResult,
)
from ..ocr import capture
from . import theme

PANEL_W = 432
PANEL_H = 720

# 置信度低于这个值的差异放进"疑似"区（多为 OCR 误读导致，不该混进主列表）
CONFIDENT_MIN = 0.7

# 首次打开 / 清空后显示的引导。第 4 步是这轮补的：
# 系统分页时用户不知道该不该继续翻，不写出来他会以为核一次就完事了。
_EMPTY_GUIDE = (
    "还没有核对结果。\n\n"
    "① 选择台账 Excel\n"
    "② 点「框选」框住系统里的工单表格\n"
    "③ 点「识别屏幕并核对」\n"
    "④ 每翻一页重复 ③，翻完点「都翻完了」"
)


class Panel(tk.Toplevel):
    def __init__(self, master: tk.Misc, controller, ball=None):
        super().__init__(master)
        self.ctl = controller
        self.ball = ball
        self._drag_off: Optional[tuple[int, int]] = None
        self._toast_job: Optional[str] = None

        self.overrideredirect(True)
        self.attributes("-topmost", True)
        self.configure(bg=theme.BORDER)

        outer = tk.Frame(self, bg=theme.BORDER)
        outer.pack(fill="both", expand=True)
        root = tk.Frame(outer, bg=theme.BG)
        root.pack(fill="both", expand=True, padx=1, pady=1)

        self._build_header(root)
        self._build_setup(root)
        # 注意顺序：底部栏必须先 pack 并占住 side="bottom"，
        # 否则后面那个 expand=True 的结果列表会把底部整条挤到窗口外面
        # （tkinter 的 pack 是先到先得，expand 控件会吃掉当时的全部剩余空间）。
        self._build_footer(root)
        self._build_result_area(root)

        # 屏幕矮的笔记本（1366×768）上，整块面板会超出屏幕，底部按钮点不到。
        # 按实际屏幕高度收一下，内容区自己会压缩滚动。
        sh = self.winfo_screenheight()
        self.height = min(PANEL_H, max(460, sh - 120))
        self.geometry(f"{PANEL_W}x{self.height}")
        self.withdraw()

    # ------------------------------------------------------------------ 顶部
    def _build_header(self, parent) -> None:
        head = tk.Frame(parent, bg=theme.BG, height=44)
        head.pack(fill="x")
        head.pack_propagate(False)

        title = tk.Label(head, text="工单核对助手", bg=theme.BG, fg=theme.TEXT,
                         font=(theme.FONT_FAMILY, 11, "bold"))
        title.pack(side="left", padx=(14, 6))

        sub = tk.Label(head, text="看一眼 · 对一遍", bg=theme.BG, fg=theme.TEXT_FAINT,
                       font=theme.F_SMALL)
        sub.pack(side="left")

        close = tk.Label(head, text="×", bg=theme.BG, fg=theme.TEXT_MUTED,
                         font=(theme.FONT_FAMILY, 14), cursor="hand2", padx=10)
        close.pack(side="right", padx=(0, 6))
        close.bind("<Button-1>", lambda _e: self.ctl.hide_panel())
        close.bind("<Enter>", lambda _e: close.configure(fg=theme.DANGER))
        close.bind("<Leave>", lambda _e: close.configure(fg=theme.TEXT_MUTED))

        # 整条标题栏可拖动
        for w in (head, title, sub):
            w.bind("<ButtonPress-1>", self._drag_start)
            w.bind("<B1-Motion>", self._drag_move)

        theme.hline(parent).pack(fill="x")

    # -------------------------------------------------------------- 前置条件
    def _build_setup(self, parent) -> None:
        box = tk.Frame(parent, bg=theme.BG)
        box.pack(fill="x", padx=14, pady=(12, 0))

        # 台账
        row1 = tk.Frame(box, bg=theme.BG)
        row1.pack(fill="x")
        tk.Label(row1, text="台账", bg=theme.BG, fg=theme.TEXT_MUTED,
                 font=theme.F_SMALL, width=4, anchor="w").pack(side="left")
        self.lbl_ledger = tk.Label(row1, text="未选择", bg=theme.BG, fg=theme.TEXT_FAINT,
                                   font=theme.F_BODY, anchor="w")
        self.lbl_ledger.pack(side="left", fill="x", expand=True)
        theme.FlatButton(row1, "选择台账", command=self.ctl.choose_ledger,
                         kind="ghost", padx=8, pady=3, font=theme.F_SMALL).pack(side="right")

        # 截图范围
        row2 = tk.Frame(box, bg=theme.BG)
        row2.pack(fill="x", pady=(4, 0))
        tk.Label(row2, text="范围", bg=theme.BG, fg=theme.TEXT_MUTED,
                 font=theme.F_SMALL, width=4, anchor="w").pack(side="left")
        self.lbl_region = tk.Label(row2, text="整屏", bg=theme.BG, fg=theme.TEXT_FAINT,
                                   font=theme.F_BODY, anchor="w")
        self.lbl_region.pack(side="left", fill="x", expand=True)
        theme.FlatButton(row2, "框选", command=self.ctl.pick_region,
                         kind="ghost", padx=8, pady=3, font=theme.F_SMALL).pack(side="right")
        theme.FlatButton(row2, "整屏", command=self.ctl.use_fullscreen,
                         kind="ghost", padx=8, pady=3, font=theme.F_SMALL).pack(side="right", padx=2)

        # 主按钮
        act = tk.Frame(parent, bg=theme.BG)
        act.pack(fill="x", padx=14, pady=(12, 0))
        self.btn_run = theme.FlatButton(
            act, "识别屏幕并核对", command=self.ctl.run_check,
            kind="primary", padx=10, pady=9,
            font=(theme.FONT_FAMILY, 10, "bold"),
        )
        self.btn_run.pack(fill="x")

        self.lbl_status = tk.Label(parent, text="先选台账，再框选系统里的工单区域",
                                   bg=theme.BG, fg=theme.TEXT_FAINT,
                                   font=theme.F_SMALL, anchor="w", justify="left",
                                   wraplength=PANEL_W - 32)
        self.lbl_status.pack(fill="x", padx=14, pady=(6, 0))

        # 累积条：系统分页时，这里显示"已经攒了多少条"，并给一个"都翻完了"的出口。
        # 默认隐藏，识别成功后才出现（放在 hline 之前，pack 时用 before 定位）。
        self.session_bar = tk.Frame(parent, bg=theme.PRIMARY_LIGHT)
        self.lbl_session = tk.Label(
            self.session_bar, text="", bg=theme.PRIMARY_LIGHT,
            fg=theme.PRIMARY_DARK, font=theme.F_SMALL, anchor="w",
        )
        self.lbl_session.pack(side="left", padx=(10, 6), pady=5)
        self.btn_finalize = theme.FlatButton(
            self.session_bar, "都翻完了", command=self.ctl.finalize_session,
            kind="primary", padx=8, pady=3, font=theme.F_SMALL,
        )
        self.btn_finalize.pack(side="right", padx=6, pady=4)

        self._setup_hline = theme.hline(parent)
        self._setup_hline.pack(fill="x", pady=(10, 0))

    # -------------------------------------------------------------- 结果区域
    def _build_result_area(self, parent) -> None:
        head = tk.Frame(parent, bg=theme.BG)
        head.pack(fill="x", padx=14, pady=(10, 4))

        tk.Label(head, text="核对结果", bg=theme.BG, fg=theme.TEXT,
                 font=theme.F_TITLE).pack(side="left")

        self.chips = tk.Frame(head, bg=theme.BG)
        self.chips.pack(side="right")

        self.list = theme.ScrollFrame(parent, bg=theme.BG)
        self.list.pack(fill="both", expand=True, padx=(10, 6))
        self._show_empty(_EMPTY_GUIDE)

    def _build_footer(self, parent) -> None:
        wrap = tk.Frame(parent, bg=theme.BG)
        wrap.pack(side="bottom", fill="x")
        theme.hline(wrap).pack(fill="x")
        foot = tk.Frame(wrap, bg=theme.SURFACE)
        foot.pack(fill="x")

        inner = tk.Frame(foot, bg=theme.SURFACE)
        inner.pack(fill="x", padx=14, pady=9)

        self.lbl_summary = tk.Label(inner, text="等待核对", bg=theme.SURFACE,
                                    fg=theme.TEXT_MUTED, font=theme.F_BOLD,
                                    anchor="w", justify="left",
                                    wraplength=PANEL_W - 132)
        self.lbl_summary.pack(side="left", fill="x", expand=True)

        self.btn_export = theme.FlatButton(
            inner, "导出报告", command=self.ctl.export_report,
            kind="secondary", padx=10, pady=5, font=theme.F_SMALL,
        )
        self.btn_export.pack(side="right")
        self.btn_export.set_enabled(False)

        self.toast = tk.Label(foot, text="", bg=theme.SURFACE, fg=theme.OK,
                              font=theme.F_SMALL)
        self.toast.pack(pady=(0, 4))

    # ----------------------------------------------------------------- 交互
    def _drag_start(self, event) -> None:
        self._drag_off = (event.x_root - self.winfo_x(), event.y_root - self.winfo_y())

    def _drag_move(self, event) -> None:
        if self._drag_off is None:
            return
        x = event.x_root - self._drag_off[0]
        y = event.y_root - self._drag_off[1]
        self.geometry(f"+{x}+{y}")

    def show_toast(self, text: str, color: str = theme.OK) -> None:
        self.toast.configure(text=text, fg=color)
        if self._toast_job:
            self.after_cancel(self._toast_job)
        self._toast_job = self.after(2200, lambda: self.toast.configure(text=""))

    def show(self, ball=None) -> None:
        """贴着悬浮球展开：球在右半屏就往左弹，反之往右。"""
        ball = ball or self.ball
        self.deiconify()
        self.lift()
        self.attributes("-topmost", True)
        if ball is not None:
            bx, by = ball.winfo_x(), ball.winfo_y()
            self.update_idletasks()
            vx, vy, vx2, vy2 = capture.get_virtual_screen_rect()
            mid = (vx + vx2) / 2
            if bx + ball.winfo_width() / 2 > mid:
                x = bx - PANEL_W - 8
            else:
                x = bx + ball.winfo_width() + 8
            # 用虚拟桌面边界夹住，副屏上也不会弹到看不见的地方
            x = max(vx + 8, min(x, vx2 - PANEL_W - 8))
            y = max(vy + 8, min(by - 40, vy2 - self.height - 8))
            self.geometry(f"{PANEL_W}x{self.height}+{x}+{y}")

    def hide(self) -> None:
        self.withdraw()

    # ----------------------------------------------------------------- 刷新
    def set_ledger(self, info) -> None:
        if info is None:
            self.lbl_ledger.configure(text="未选择", fg=theme.TEXT_FAINT)
            return
        import os
        name = os.path.basename(info.path)
        extra = f" · {len(info.rows)} 条"
        if info.n_sheets > 1:
            extra += f" · 表「{info.sheet}」"
        self.lbl_ledger.configure(text=f"{name}{extra}", fg=theme.TEXT)
        if info.warnings:
            self.lbl_status.configure(text=info.warnings[0], fg=theme.WARN)
        else:
            self.lbl_status.configure(
                text="台账已就绪。请框选系统里的工单表格区域，然后点上方按钮",
                fg=theme.TEXT_FAINT,
            )

    def set_region(self, box: Optional[tuple[int, int, int, int]]) -> None:
        if box is None:
            self.lbl_region.configure(text="整屏", fg=theme.TEXT_FAINT)
        else:
            w, h = box[2] - box[0], box[3] - box[1]
            self.lbl_region.configure(text=f"已框选 {w}×{h}", fg=theme.TEXT)

    def set_session(self, count: int, rounds: int, finalized: bool) -> None:
        """
        刷新"已累积多少条"这条。系统分页时用户能看见自己在攒数据，
        也知道什么时候该点「都翻完了」把结论定下来。
        """
        if count <= 0:
            self.session_bar.pack_forget()
            return
        if not self.session_bar.winfo_ismapped():
            self.session_bar.pack(fill="x", padx=14, pady=(8, 0),
                                  before=self._setup_hline)

        if finalized:
            self.lbl_session.configure(text=f"已累计 {count} 条 · 已出最终结论")
            self.btn_finalize.pack_forget()
        else:
            tail = f"（{rounds} 次识别）" if rounds > 1 else ""
            self.lbl_session.configure(text=f"已累计 {count} 条{tail} · 翻完所有页了吗？")
            if not self.btn_finalize.winfo_ismapped():
                self.btn_finalize.pack(side="right", padx=6, pady=4)

    def reset(self) -> None:
        """清空面板显示的上一轮结果，回到初始引导状态。"""
        self._clear_chips()
        self.session_bar.pack_forget()
        if not self.btn_finalize.winfo_ismapped():
            self.btn_finalize.pack(side="right", padx=6, pady=4)
        self._show_empty(_EMPTY_GUIDE)
        self.lbl_summary.configure(text="等待核对", fg=theme.TEXT_MUTED)
        self.btn_export.set_enabled(False)

    def set_busy(self, busy: bool, text: str = "") -> None:
        self.btn_run.set_enabled(not busy)
        self.btn_run.set_text("识别中，请稍候…" if busy else "识别屏幕并核对")
        if text:
            self.lbl_status.configure(text=text, fg=theme.TEXT_MUTED)
        self.update_idletasks()

    def set_status(self, text: str, color: str = theme.TEXT_FAINT) -> None:
        self.lbl_status.configure(text=text, fg=color)

    # --------------------------------------------------------------- 渲染结果
    def _clear_chips(self) -> None:
        for c in self.chips.winfo_children():
            c.destroy()

    def _add_chip(self, text: str, color: str, bg: str) -> None:
        tk.Label(self.chips, text=text, bg=bg, fg=color,
                 font=(theme.FONT_FAMILY, 8, "bold"), padx=6, pady=1
                 ).pack(side="left", padx=(4, 0))

    def _show_empty(self, text: str) -> None:
        self.list.clear()
        holder = tk.Frame(self.list.body, bg=theme.BG)
        holder.pack(fill="both", expand=True, pady=40)
        tk.Label(holder, text=text, bg=theme.BG, fg=theme.TEXT_FAINT,
                 font=theme.F_BODY, justify="left", wraplength=PANEL_W - 80
                 ).pack(anchor="w", padx=16)

    def render_result(self, result: ReconcileResult) -> None:
        self.list.clear()
        self._clear_chips()

        s = result.stats
        counts = {
            DIFF_MISSING_IN_LEDGER: s.missing_in_ledger,
            DIFF_MISSING_IN_SYSTEM: s.missing_in_system,
            DIFF_FIELD_MISMATCH: s.field_mismatch,
            DIFF_AMBIGUOUS: s.ambiguous,
        }
        short = {
            DIFF_MISSING_IN_LEDGER: "漏录",
            DIFF_MISSING_IN_SYSTEM: "忘删",
            DIFF_FIELD_MISMATCH: "忘标注",
            DIFF_AMBIGUOUS: "存疑",
        }
        for kind, n in counts.items():
            if n:
                fg, bg = theme.KIND_COLORS[kind]
                self._add_chip(f"{short[kind]} {n}", fg, bg)
        if s.pending_missing_in_system:
            self._add_chip(f"待确认 {s.pending_missing_in_system}",
                           theme.TEXT_MUTED, theme.SURFACE_2)

        if not result.diffs:
            if s.pending_missing_in_system:
                self._show_empty(
                    f"已识别的 {s.system_count} 条都和台账对上了。\n\n"
                    f"但台账里还有 {s.pending_missing_in_system} 条没在已看过的页面里出现——\n"
                    f"如果系统还有下一页，继续翻页识别；\n"
                    f"都翻完了就点上面的「都翻完了」出最终结论。"
                )
            else:
                self._show_empty(
                    f"✓ 全对上了\n\n系统 {s.system_count} 条，台账 {s.ledger_count} 条，"
                    f"逐条比对无差异。\n\n可以继续翻下一页了。"
                )
        else:
            sure = [d for d in result.diffs if d.confidence >= CONFIDENT_MIN]
            shaky = [d for d in result.diffs if d.confidence < CONFIDENT_MIN]

            if sure:
                self._section_title("要处理的", len(sure))
                for d in sure:
                    self._add_card(d)
            if shaky:
                self._section_title("疑似（可能受识别误差影响，建议看一眼）", len(shaky))
                for d in shaky:
                    self._add_card(d, dim=True)

        # 提示语
        for w in result.warnings:
            box = tk.Frame(self.list.body, bg=theme.WARN_LIGHT)
            box.pack(fill="x", padx=6, pady=(6, 0))
            tk.Label(box, text="! " + w, bg=theme.WARN_LIGHT, fg=theme.WARN,
                     font=theme.F_SMALL, justify="left", wraplength=PANEL_W - 70,
                     anchor="w").pack(fill="x", padx=8, pady=6)

        # 底部留白：不加的话最后一张卡片会紧贴底栏，看起来像被切断
        pad = tk.Frame(self.list.body, bg=theme.BG, height=10)
        pad.pack(fill="x")
        pad.pack_propagate(False)

        # 底部一句话
        from ..core.report import summary_text
        txt = summary_text(result)
        color = theme.OK if not result.diffs else (
            theme.WARN if any(d.confidence >= CONFIDENT_MIN for d in result.diffs)
            else theme.TEXT_MUTED
        )
        self.lbl_summary.configure(text=txt, fg=color)
        self.btn_export.set_enabled(bool(result.diffs))

    def _section_title(self, text: str, n: int) -> None:
        f = tk.Frame(self.list.body, bg=theme.BG)
        f.pack(fill="x", padx=8, pady=(10, 4))
        tk.Label(f, text=text, bg=theme.BG, fg=theme.TEXT_MUTED,
                 font=(theme.FONT_FAMILY, 8, "bold")).pack(side="left")
        tk.Label(f, text=str(n), bg=theme.BG, fg=theme.TEXT_FAINT,
                 font=theme.F_SMALL).pack(side="left", padx=4)

    def _add_card(self, d, dim: bool = False) -> None:
        fg, bg = theme.KIND_COLORS.get(d.kind, (theme.TEXT_MUTED, theme.SURFACE))
        card_bg = theme.SURFACE if dim else bg

        outer = tk.Frame(self.list.body, bg=card_bg)
        outer.pack(fill="x", padx=6, pady=3)

        # 左侧色条
        bar = tk.Frame(outer, bg=fg if not dim else theme.BORDER, width=3)
        bar.pack(side="left", fill="y")

        inner = tk.Frame(outer, bg=card_bg)
        inner.pack(side="left", fill="both", expand=True, padx=9, pady=7)

        top = tk.Frame(inner, bg=card_bg)
        top.pack(fill="x")
        tk.Label(top, text=DIFF_KIND_LABELS.get(d.kind, d.kind).split("（")[0],
                 bg=card_bg, fg=fg, font=(theme.FONT_FAMILY, 8, "bold")
                 ).pack(side="left")
        tk.Label(top, text=d.order_id, bg=card_bg, fg=theme.TEXT,
                 font=(theme.FONT_FAMILY, 9, "bold")).pack(side="left", padx=(8, 0))

        if d.ledger_order and d.ledger_order.row_index > 0:
            tk.Label(top, text=f"台账第 {d.ledger_order.row_index} 行", bg=card_bg,
                     fg=theme.TEXT_FAINT, font=theme.F_SMALL).pack(side="right")

        msg = tk.Label(inner, text=d.message, bg=card_bg, fg=theme.TEXT,
                       font=theme.F_BODY, justify="left", anchor="w",
                       wraplength=PANEL_W - 78)
        msg.pack(fill="x", pady=(3, 0))

        sug = None
        if d.suggestion:
            sug = tk.Label(inner, text="→" + d.suggestion, bg=card_bg,
                           fg=theme.TEXT_MUTED, font=theme.F_SMALL,
                           justify="left", anchor="w", wraplength=PANEL_W - 78)
            sug.pack(fill="x", pady=(2, 0))

        # 按卡片实际宽度动态设 wraplength。
        # 写死像素值在缩放屏/不同字号下会算错，导致文字溢出卡片或过早换行。
        def _wrap(event, _msg=msg, _sug=sug):
            w = max(140, event.width - 2)
            _msg.configure(wraplength=w)
            if _sug is not None:
                _sug.configure(wraplength=w)

        inner.bind("<Configure>", _wrap)

        # 点一下就复制工单号，方便去系统里搜。
        # 整张卡片（含"建议"那行、左侧色条、右上角行号）都要能点——
        # 只绑三四个控件时，用户最常见的动作"点工单号"反而是唯一点不动的地方。
        def _copy(_e=None, oid=d.order_id):
            self.clipboard_clear()
            self.clipboard_append(oid)
            self.show_toast(f"已复制工单号 {oid}")

        def _bind_copy(w):
            w.bind("<Button-1>", _copy)
            try:
                w.configure(cursor="hand2")
            except tk.TclError:
                pass
            for ch in w.winfo_children():
                _bind_copy(ch)

        _bind_copy(outer)


__all__ = ["Panel", "PANEL_W", "PANEL_H"]

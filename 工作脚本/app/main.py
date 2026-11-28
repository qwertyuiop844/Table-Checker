"""
main.py —— 程序入口

这个文件只做三件事：
    1. 装配（配置、日志、悬浮球、面板、OCR 引擎）
    2. 线程调度（识别很慢，绝不能卡住 UI）
    3. 状态持久化（球的停靠位置、上次用的台账、上次框选的范围）

一个容易被忽略但很影响体验的细节：**截图前必须把自己藏起来**。
悬浮球和面板都是置顶窗口，直接截图会把它们拍进去，OCR 就会把这些
界面文字当成工单数据。所以流程是"先隐藏 → 等窗口真的消失 → 再截"。
"""

from __future__ import annotations

import logging
import os
import queue
import threading
import tkinter as tk
from logging.handlers import RotatingFileHandler
from pathlib import Path
from tkinter import filedialog, messagebox
from typing import Optional

from . import config
from .contracts import ColumnMapping, ReconcileResult, SRC_SYSTEM, WorkOrder
from .core import session as session_store
from .core.reconcile import reconcile
from .core.report import export_xlsx, summary_text
from .io.ledger import LedgerError, read_ledger
from .ocr import capture, ensemble, extract, layout, winrt_bridge
from .ui import theme
from .ui.floating_ball import FloatingBall
from .ui.panel import Panel
from .ui.region_picker import RegionPicker

log = logging.getLogger("dsh")


def setup_logging(cfg: dict) -> None:
    config.LOG_DIR.mkdir(parents=True, exist_ok=True)
    level = getattr(logging, str(cfg["log"].get("level", "INFO")).upper(), logging.INFO)
    root = logging.getLogger()
    if root.handlers:
        return
    root.setLevel(level)
    fh = RotatingFileHandler(
        config.LOG_DIR / "app.log",
        maxBytes=int(cfg["log"].get("max_bytes", 1_048_576)),
        backupCount=int(cfg["log"].get("backup_count", 5)),
        encoding="utf-8",
    )
    fh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s"))
    root.addHandler(fh)
    sh = logging.StreamHandler()
    sh.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    root.addHandler(sh)


class App:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.state: dict = dict(cfg.get("state") or {})
        self.mapping = ColumnMapping()

        self.ledger_path: str = self.state.get("ledger_path", "") or ""
        self.ledger_info = None
        self.region: Optional[tuple[int, int, int, int]] = None
        r = self.state.get("region")
        if isinstance(r, (list, tuple)) and len(r) == 4:
            self.region = tuple(int(v) for v in r)  # type: ignore[assignment]

        self.bridge: Optional[winrt_bridge.OcrBridge] = None
        self.result: Optional[ReconcileResult] = None
        self.last_capture: str = ""
        self._q: "queue.Queue[tuple]" = queue.Queue()
        self._busy = False

        # ---- 会话累积（解决"系统有好多页"）----
        # 系统的工单列表通常分页，一页十几条。只截当前页去和全量台账比，
        # 后几页的工单在台账里明明有、屏幕上却没有，会被整片判成"忘删"，
        # 正好是用户最怕的假差异。所以这里按工单号把每次识别的结果攒起来，
        # 用户翻一页点一次，攒够了再点「都翻完了」才判忘删。
        self.session: dict[str, WorkOrder] = {}
        self.session_rounds = 0
        self.finalized = False

        # ---- root（藏起来，只当调度器用）----
        self.root = tk.Tk()
        self.root.withdraw()
        self.root.title("工单核对助手")
        theme.style_root(self.root)

        # ---- 窗口 ----
        self.ball = FloatingBall(
            self.root, on_click=self.toggle_panel, on_menu=self._ball_menu,
            start_corner=str(cfg["ui"].get("start_corner", "right")),
        )
        self._restore_ball_pos()
        self.panel = Panel(self.root, controller=self, ball=self.ball)

        self.root.bind_all("<Escape>", lambda _e: self.panel.hide())

        # ---- 台账 ----
        if self.ledger_path and Path(self.ledger_path).exists():
            self._load_ledger(self.ledger_path, silent=True)
        self.panel.set_region(self.region)

        # ---- OCR 预热（后台，别让用户等）----
        threading.Thread(target=self._warmup, name="ocr-warmup", daemon=True).start()
        self.root.after(80, self._pump)

        log.info("启动完成：脚本目录=%s", config.SCRIPTS_DIR)

    # ------------------------------------------------------------------ 预热
    def _warmup(self) -> None:
        try:
            bridge = winrt_bridge.OcrBridge(
                timeout=float(self.cfg["ocr"].get("timeout_sec", 25.0))
            )
            bridge.warmup()
            self.bridge = bridge
            log.info("OCR 引擎就绪：%s", bridge.is_ready)
        except Exception as exc:                          # noqa: BLE001
            log.exception("OCR 预热失败")
            self._q.put(("warmup_err", str(exc)))

    # ------------------------------------------------------------------ 台账
    def choose_ledger(self) -> None:
        path = filedialog.askopenfilename(
            title="选择台账 Excel",
            filetypes=[("Excel 工作簿", "*.xlsx *.xlsm"), ("所有文件", "*.*")],
            initialdir=str(Path.home()),
        )
        if not path:
            return
        self._load_ledger(path)

    def _load_ledger(self, path: str, silent: bool = False) -> None:
        try:
            info = read_ledger(path, mapping=self.mapping, cfg=self.cfg["ledger"])
        except LedgerError as exc:
            if not silent:
                messagebox.showerror("台账读取失败", str(exc))
            self.panel.set_status(str(exc), theme.DANGER)
            log.warning("台账读取失败：%s", exc)
            return
        except Exception as exc:                          # noqa: BLE001
            log.exception("台账读取异常")
            if not silent:
                messagebox.showerror("台账读取失败", f"读取时出错：{exc}")
            return

        self.ledger_info = info
        self.ledger_path = path
        self.panel.set_ledger(info)
        if not info.ok:
            self.panel.set_status("台账里没找到工单号列，请确认列名（工单号/工单编号/单号）",
                                  theme.WARN)
        log.info("台账已载入：%s（%d 行，表 %s）", path, len(info.rows), info.sheet)
        if not silent and info.warnings:
            self.panel.show_toast(info.warnings[0], theme.WARN)

    # ------------------------------------------------------------------ 截图范围
    def pick_region(self) -> None:
        self.panel.hide()
        self.ball.withdraw()
        self.root.after(120, self._open_picker)

    def _open_picker(self) -> None:
        RegionPicker(self.root, self._on_region_picked)

    def _on_region_picked(self, box) -> None:
        self.ball.deiconify()
        self.panel.show()
        if box:
            self.region = box
            self.panel.set_region(box)
            self.panel.set_status("已框选截图范围。点「识别屏幕并核对」开始", theme.TEXT_FAINT)
        else:
            self.panel.set_status("已取消框选", theme.TEXT_FAINT)

    def use_fullscreen(self) -> None:
        self.region = None
        self.panel.set_region(None)
        self.panel.set_status("改为整屏识别。整屏时字更小，建议还是框选表格区域", theme.TEXT_FAINT)

    # ------------------------------------------------------------------ 主流程
    def run_check(self) -> None:
        if self._busy:
            self.panel.show_toast("正在识别上一张，稍等一下", theme.WARN)
            return
        if not self.ledger_info or not self.ledger_info.ok:
            if not self.ledger_path:
                if not messagebox.askyesno("还没有台账", "还没选择台账文件，现在去选吗？"):
                    return
                self.choose_ledger()
                if not self.ledger_info or not self.ledger_info.ok:
                    return
            else:
                messagebox.showwarning(
                    "台账不可用",
                    "这份台账里没读到工单号列，无法核对。\n"
                    "请确认表头里有「工单号 / 工单编号 / 单号」这类列名。",
                )
                return

        self._busy = True
        self.panel.set_busy(True, "正在截图，请不要移动窗口…")
        self.ball.set_state("busy")
        # 先把自己藏起来，否则悬浮球会被拍进截图
        self.panel.hide()
        self.ball.withdraw()
        self.root.after(340, self._start_worker)

    def _start_worker(self) -> None:
        threading.Thread(target=self._worker, name="check", daemon=True).start()

    def _worker(self) -> None:
        try:
            if self.region:
                _img, path, warns = capture.grab_region(self.region, tag="check")
            else:
                _img, path, warns = capture.grab_fullscreen(tag="check")
            log.info("截图完成：%s %s", path, warns)

            if self.bridge is None:
                raise winrt_bridge.OcrError(
                    "OCR 引擎还没准备好。请稍等几秒再试；若一直这样，"
                    "可能是系统没装中文 OCR 语言包。"
                )

            ocr = ensemble.recognize_smart(self.bridge, path)
            grid = layout.build_grid(ocr, self.mapping, self.cfg["layout"])
            orders, ex_warn = extract.extract_orders(grid, self.mapping, SRC_SYSTEM)

            if not orders:
                msg = "屏幕上没识别到工单。"
                if grid.confidence < 0.4:
                    msg += "截图区域可能没框住表格，建议重新框选（要含表头和工单号列）。"
                elif ex_warn:
                    msg += ex_warn[-1]
                self._q.put(("empty", path, msg, grid.headers))
                return

            # 每次核对都重读台账，这样用户刚改完 Excel 能立刻生效
            info = read_ledger(self.ledger_path, mapping=self.mapping, cfg=self.cfg["ledger"])

            # 累积本页识别结果。用归一化后的工单号做键：同一单重复截到、
            # 或者两页有重叠行，都不会被算成两条。
            added = session_store.merge(self.session, orders)
            self.session_rounds += 1
            if added:
                # 又出现了新工单，说明页还没翻完，之前"已经翻完"的结论作废
                self.finalized = False

            result = reconcile(
                session_store.snapshot(self.session), info.rows, mapping=self.mapping,
                cfg=self.cfg["reconcile"],
                ledger_path=info.path, ledger_sheet=info.sheet,
                defer_missing_in_system=not self.finalized,
            )
            result.warnings.extend(w for w in ex_warn if w not in result.warnings)
            self._q.put(("ok", result, path, grid, added))
        except winrt_bridge.OcrError as exc:
            self._q.put(("err", str(exc), ""))
        except LedgerError as exc:
            self._q.put(("err", str(exc), "台账"))
        except Exception as exc:                          # noqa: BLE001
            log.exception("核对过程异常")
            self._q.put(("err", f"核对时出错：{exc}", ""))

    # ------------------------------------------------------------------ 队列轮询
    def _pump(self) -> None:
        try:
            while True:
                msg = self._q.get_nowait()
                self._handle(msg)
        except queue.Empty:
            pass
        self.root.after(80, self._pump)

    def _handle(self, msg: tuple) -> None:
        kind = msg[0]

        if kind == "warmup_err":
            log.warning("OCR 预热失败：%s", msg[1])
            return

        self._busy = False
        self.panel.set_busy(False)
        self.ball.deiconify()

        if kind == "ok":
            result: ReconcileResult = msg[1]
            self.result = result
            self.last_capture = msg[2]
            self.panel.show()
            self.panel.render_result(result)
            self.panel.set_session(len(self.session), self.session_rounds, self.finalized)
            n = sum(1 for d in result.diffs if d.confidence >= 0.7)
            self.ball.set_badge(n if result.diffs else 0)
            self.ball.set_state("warn" if n else "ok")
            stats = result.stats
            if msg[4]:
                tail = f"识别到 {msg[4]} 条，累计 {stats.system_count} 条已比对"
            else:
                tail = f"这一页没有新工单，累计 {stats.system_count} 条已比对"
            self.panel.set_status(tail, theme.TEXT_FAINT)
            log.info("核对完成：%s", summary_text(result))

        elif kind == "empty":
            self.panel.show()
            self.panel.render_result(ReconcileResult(warnings=[msg[2]]))
            self.panel.set_status(msg[2], theme.WARN)
            self.ball.set_state("idle")
            self.ball.set_badge(0)
            log.warning("识别为空：%s", msg[2])

        else:  # err
            text = msg[1]
            self.panel.show()
            self.panel.set_status(text, theme.DANGER)
            self.panel.show_toast(text, theme.DANGER)
            self.ball.set_state("idle")
            messagebox.showerror("出错了", text)

    # ------------------------------------------------------------------ 会话
    def finalize_session(self) -> None:
        """
        用户点「都翻完了」：把之前暂缓的"忘删"判定落实下来。

        只重算，不重新截图、不重新 OCR——所有页面都已攒在 session 里，
        核对本身只要 1~2 毫秒。
        """
        if self._busy:
            self.panel.show_toast("正在识别，稍等一下", theme.WARN)
            return
        if not self.session:
            self.panel.show_toast("还没识别过，先点「识别屏幕并核对」", theme.WARN)
            return
        if not self.ledger_info or not self.ledger_info.ok:
            self.panel.show_toast("台账还没选好", theme.WARN)
            return
        try:
            info = read_ledger(self.ledger_path, mapping=self.mapping, cfg=self.cfg["ledger"])
        except LedgerError as exc:
            messagebox.showerror("台账读取失败", str(exc))
            return
        except Exception as exc:                          # noqa: BLE001
            log.exception("出结论时读台账失败")
            messagebox.showerror("台账读取失败", str(exc))
            return

        self.finalized = True
        result = reconcile(
            session_store.snapshot(self.session), info.rows, mapping=self.mapping,
            cfg=self.cfg["reconcile"],
            ledger_path=info.path, ledger_sheet=info.sheet,
            defer_missing_in_system=False,
        )
        self.result = result
        self.panel.render_result(result)
        self.panel.set_session(len(self.session), self.session_rounds, True)
        n = sum(1 for d in result.diffs if d.confidence >= 0.7)
        self.ball.set_badge(n if result.diffs else 0)
        self.ball.set_state("warn" if n else "ok")
        self.panel.set_status(
            f"已按累计 {len(self.session)} 条系统工单出最终结论", theme.TEXT_FAINT
        )
        log.info("出最终结论：%s", summary_text(result))

    def reset_session(self) -> None:
        """清空已累积的识别结果，从头再核一轮。"""
        if self._busy:
            self.panel.show_toast("正在识别，稍等一下", theme.WARN)
            return
        self.session.clear()
        self.session_rounds = 0
        self.finalized = False
        self.result = None
        self.panel.reset()
        self.panel.set_session(0, 0, False)
        self.ball.set_badge(0)
        self.ball.set_state("idle")
        self.panel.set_status("已清空上一轮识别结果，可以重新开始", theme.TEXT_FAINT)
        log.info("会话已清空")

    # ------------------------------------------------------------------ 导出
    def export_report(self) -> None:
        if not self.result or not self.result.diffs:
            self.panel.show_toast("这次没有差异，不用导出报告", theme.TEXT_MUTED)
            return
        try:
            path = export_xlsx(self.result)
            self.panel.show_toast("报告已保存到 生成产物/核对报告")
            log.info("报告已导出：%s", path)
            try:
                os.startfile(str(Path(path).parent))
            except Exception:                             # noqa: BLE001
                pass
        except Exception as exc:                          # noqa: BLE001
            log.exception("导出失败")
            messagebox.showerror("导出失败", f"{exc}")

    # ------------------------------------------------------------------ 面板
    def toggle_panel(self) -> None:
        if self.panel.winfo_viewable():
            self.panel.hide()
        else:
            self.panel.show(self.ball)

    def hide_panel(self) -> None:
        self.panel.hide()

    def _ball_menu(self) -> tk.Menu:
        m = tk.Menu(self.root, tearoff=0,
                    font=(theme.FONT_FAMILY, 9))
        m.add_command(label="展开/收起面板", command=self.toggle_panel)
        m.add_separator()
        m.add_command(label="选择台账…", command=self.choose_ledger)
        m.add_command(label="框选识别区域…", command=self.pick_region)
        m.add_command(label="立即识别并核对", command=self.run_check)
        if self.session:
            m.add_command(label="都翻完了（出最终结论）", command=self.finalize_session)
            m.add_command(label="清空已识别，重来", command=self.reset_session)
        if self.result and self.result.diffs:
            m.add_command(label="导出差异报告", command=self.export_report)
        m.add_separator()
        m.add_command(label="退出", command=self.quit)
        return m

    # ------------------------------------------------------------------ 状态
    def _restore_ball_pos(self) -> None:
        x, y = self.state.get("ball_x"), self.state.get("ball_y")
        if isinstance(x, int) and isinstance(y, int):
            from .ui.floating_ball import WIN
            # 用虚拟桌面边界，否则副屏上的球会被拽回主屏
            vx, vy, vx2, vy2 = capture.get_virtual_screen_rect()
            x = max(vx, min(x, vx2 - WIN))
            y = max(vy, min(y, vy2 - WIN))
            self.ball.geometry(f"{WIN}x{WIN}+{x}+{y}")

    def _save_state(self) -> None:
        try:
            self.state.update({
                "ball_x": self.ball.winfo_x(),
                "ball_y": self.ball.winfo_y(),
                "ledger_path": self.ledger_path,
                "region": list(self.region) if self.region else None,
            })
            self.cfg["state"] = self.state
            config.save_config(self.cfg)
        except Exception:                                 # noqa: BLE001
            log.exception("保存状态失败")

    def quit(self) -> None:
        self._save_state()
        try:
            if self.bridge:
                self.bridge.close()
        except Exception:                                 # noqa: BLE001
            pass
        log.info("退出")
        try:
            self.root.destroy()
        except tk.TclError:
            pass

    # ------------------------------------------------------------------ 运行
    def run(self) -> None:
        self.root.after(300, lambda: self.panel.show(self.ball))
        self.root.mainloop()


def main() -> int:
    capture.set_dpi_aware()                 # 必须在建窗口之前
    config.ensure_dirs()
    cfg = config.load_config()
    setup_logging(cfg)

    app = App(cfg)
    try:
        app.run()
    except KeyboardInterrupt:
        app.quit()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

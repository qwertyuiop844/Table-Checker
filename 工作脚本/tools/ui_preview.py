"""
ui_preview.py —— 把真实核对结果直接渲染进面板并截图（调界面用）

不启动悬浮球、不注册热键，只做一件事：跑一遍"识别 → 核对"，把结果塞进
Panel，等界面画完，自动截自己窗口的图存到 生成产物/截图/。

用法：
    D:\\python.exe tools\\ui_preview.py            # 用示例数据
    D:\\python.exe tools\\ui_preview.py 图片.png 台账.xlsx
"""

from __future__ import annotations

import sys
import time
import tkinter as tk
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

from app import config                                   # noqa: E402
from app.contracts import ColumnMapping                   # noqa: E402
from app.core.reconcile import reconcile                  # noqa: E402
from app.io.ledger import read_ledger                     # noqa: E402
from app.ocr import capture, ensemble, extract, layout, winrt_bridge   # noqa: E402
from app.ui import theme                                  # noqa: E402
from app.ui.panel import PANEL_W, Panel                  # noqa: E402


class DummyController:
    """面板按钮的回调占位，预览时点按钮不做任何事。"""
    def choose_ledger(self): pass
    def pick_region(self): pass
    def use_fullscreen(self): pass
    def run_check(self): pass
    def export_report(self): pass
    def hide_panel(self): pass
    def finalize_session(self): pass
    def reset_session(self): pass


def main() -> int:
    config.ensure_dirs()
    img = sys.argv[1] if len(sys.argv) > 1 else str(
        config.EXAMPLE_DIR / "系统页面_模拟.png"
    )
    xlsx = sys.argv[2] if len(sys.argv) > 2 else str(config.EXAMPLE_DIR / "台账_模拟.xlsx")
    out = config.CAPTURE_DIR / "_ui_preview.png"

    print("① 识别屏幕…")
    t0 = time.time()
    bridge = winrt_bridge.OcrBridge()
    bridge.warmup()
    ocr = ensemble.recognize_smart(bridge, img)
    bridge.close()

    print("② 重建表格…")
    mapping = ColumnMapping()
    grid = layout.build_grid(ocr, mapping)
    orders, warns = extract.extract_orders(grid, mapping)
    print(f"   抽出 {len(orders)} 条工单，列数 {len(grid.col_centers)}，表头 {grid.headers}")

    print("③ 读台账并核对…")
    info = read_ledger(xlsx, mapping=mapping)
    # 与真实"第一次点识别"一致：忘删暂不判定，等用户点「都翻完了」
    result = reconcile(orders, info.rows, mapping=mapping,
                       ledger_path=info.path, ledger_sheet=info.sheet,
                       defer_missing_in_system=True)
    result.warnings.extend(w for w in warns if w not in result.warnings)
    print(f"   耗时 {time.time() - t0:.1f}s  差异 {len(result.diffs)} 条 "
          f"| 忘删待确认 {result.stats.pending_missing_in_system} 条")

    print("④ 渲染面板…")
    capture.set_dpi_aware()
    root = tk.Tk()
    root.withdraw()
    theme.style_root(root)
    panel = Panel(root, controller=DummyController(), ball=None)
    panel.geometry(f"{PANEL_W}x{panel.height}+40+40")
    panel.deiconify()
    panel.set_ledger(info)
    panel.set_region((0, 0, 1280, 788))
    panel.set_status(f"识别到 {len(orders)} 条，累计 {len(orders)} 条已比对", theme.TEXT_FAINT)
    panel.set_session(len(orders), 1, False)
    panel.render_result(result)
    panel.update_idletasks()

    def shoot():
        from PIL import ImageGrab
        panel.update_idletasks()
        x, y = panel.winfo_rootx(), panel.winfo_rooty()
        w, h = panel.winfo_width(), panel.winfo_height()
        ImageGrab.grab(bbox=(x, y, x + w, y + h)).save(out)
        print(f"⑤ 已截图：{out}  ({w}×{h})")
        root.destroy()

    root.after(900, shoot)
    root.mainloop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

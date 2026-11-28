"""
smoke_app.py —— 主流程冒烟测试（不用真的把业务页面放到屏幕上）

做法：启动真实的 App，但把"截图"这一步替换成读取现成的示例图片。
其余全走真实路径：隐藏自身窗口 → 后台线程 → OCR → 版面重建 → 抽工单
→ 读台账 → 核对 → 队列回传 → 面板渲染 → 悬浮球徽标。

这一步主要验证那些单测覆盖不到的坑：线程与 UI 的交接、窗口隐藏时序、
异常是否会把界面弄死。

用法：
    D:\\python.exe tools\\smoke_app.py
"""

from __future__ import annotations

import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

from PIL import Image                                     # noqa: E402

from app import config                                    # noqa: E402
from app.main import App                                  # noqa: E402
from app.ocr import capture                               # noqa: E402


def main() -> int:
    config.ensure_dirs()
    fixture = config.EXAMPLE_DIR / "系统页面_模拟.png"
    ledger = config.EXAMPLE_DIR / "台账_模拟.xlsx"
    if not fixture.exists() or not ledger.exists():
        print("缺少示例数据，请先跑 tools/make_fixture.py 和 tools/make_ledger_fixture.py")
        return 2

    cfg = config.load_config()
    # 冒烟测试会触发 App 的状态持久化（写入 config/user_config.json）。
    # 先备份，跑完还原，避免把示例台账路径留在用户真实配置里。
    cfg_path = config.USER_CONFIG_PATH
    backup = cfg_path.read_text(encoding="utf-8") if cfg_path.exists() else None

    app = App(cfg)
    app.ledger_path = str(ledger)
    app._load_ledger(str(ledger), silent=True)

    # 用固定图片代替真实截屏
    def fake_grab(box=None, out_dir=None, tag="", **kw):
        img = Image.open(fixture).convert("RGB")
        path = capture.save_capture(img, tag="smoke")
        return img, path, []

    capture.grab_region = fake_grab          # type: ignore[assignment]
    capture.grab_fullscreen = fake_grab      # type: ignore[assignment]

    t0 = time.time()
    app.root.after(500, app.run_check)

    state = {"stage": 0, "page1": None, "final": None}

    def tick():
        if time.time() - t0 > 60:
            print("✗ 超时，未得到结果")
            app.quit()
            return
        if app._busy or app.result is None:
            app.root.after(250, tick)
            return

        if state["stage"] == 0:
            # 第一页：忘删应该"暂不判定"，只报待确认
            r = app.result
            s = r.stats
            state["page1"] = (s.missing_in_system, s.pending_missing_in_system)
            print(f"\n[第1页] 系统 {s.system_count} 条 | 匹配 {s.matched_count} "
                  f"| 漏录 {s.missing_in_ledger} | 忘删 {s.missing_in_system} "
                  f"| 待确认 {s.pending_missing_in_system}")
            state["stage"] = 1
            app.finalize_session()          # 模拟用户点「都翻完了」
            app.root.after(250, tick)
            return

        if state["stage"] == 1:
            s = app.result.stats
            state["final"] = (s.missing_in_ledger, s.missing_in_system, s.matched_count)
            print(f"[翻完了] 系统 {s.system_count} 条 | 匹配 {s.matched_count} "
                  f"| 漏录 {s.missing_in_ledger} | 忘删 {s.missing_in_system} "
                  f"| 待确认 {s.pending_missing_in_system}")
            state["stage"] = 2
            app.run_check()                 # 同一页再识别一次，验证去重
            app.root.after(250, tick)
            return

        # 同一页重复识别：不能变多
        s = app.result.stats
        print(f"[重复识别] 系统 {s.system_count} 条 | 累积 {len(app.session)} 条 "
              f"| 已出结论 {app.finalized}")

        print("\n" + "=" * 60)
        print(f"✓ 流程跑通，耗时 {time.time() - t0:.1f}s")
        print(f"  漏录 {s.missing_in_ledger} | 忘删 {s.missing_in_system} "
              f"| 忘标注 {s.field_mismatch} | 存疑 {s.ambiguous}")
        print(f"  面板卡片数 {len(app.panel.list.body.winfo_children())} "
              f"| 悬浮球徽标 {app.ball._badge} | 球状态 {app.ball._state}")

        p1 = state["page1"]
        fn = state["final"]
        ok_defer = (p1[0] == 0 and p1[1] == 1)
        ok_final = (fn[0] == 1 and fn[1] == 1 and fn[2] == 17)
        ok_dedupe = (len(app.session) == 18 and s.system_count == 18)

        # 清空后应彻底回到初始状态，不留上一轮的结论
        app.reset_session()
        ok_reset = (app.result is None and len(app.session) == 0
                    and not app.finalized)
        print(f"  翻页暂缓：{'✓' if ok_defer else '✗'} | 最终结论：{'✓' if ok_final else '✗'} "
              f"| 重复识别去重：{'✓' if ok_dedupe else '✗'} "
              f"| 清空会话：{'✓' if ok_reset else '✗'}")
        print("=" * 60)
        app.quit()

    app.root.after(700, tick)
    try:
        app.run()
    finally:
        # 还原配置文件
        try:
            if backup is None:
                cfg_path.unlink(missing_ok=True)
            else:
                cfg_path.write_text(backup, encoding="utf-8")
        except Exception:                                # noqa: BLE001
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

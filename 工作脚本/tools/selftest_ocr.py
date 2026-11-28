"""
selftest_ocr.py —— 屏幕识别链路端到端自检

跑通：截屏/读图 → WinRT OCR → 版面重建(GridTable) → 工单抽取(WorkOrder)
用法：
    D:\\python.exe 工作脚本\\tools\\selftest_ocr.py            # 用模拟页面
    D:\\python.exe 工作脚本\\tools\\selftest_ocr.py --live      # 真截当前屏幕
    D:\\python.exe 工作脚本\\tools\\selftest_ocr.py 图片.png    # 指定图
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# 控制台中文
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:                             # noqa: BLE001
    pass

from app import config                       # noqa: E402
from app.contracts import ColumnMapping      # noqa: E402
from app.ocr import winrt_bridge, layout, extract, capture   # noqa: E402


def hr(title: str) -> None:
    print("\n" + "=" * 72)
    print(f"  {title}")
    print("=" * 72)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("image", nargs="?", default="")
    ap.add_argument("--live", action="store_true", help="实时截图当前屏幕")
    ap.add_argument("--json-out", default="", help="把结果存成 JSON")
    args = ap.parse_args()

    config.ensure_dirs()

    # ---------- 1. 取图 ----------
    hr("1. 获取图像")
    if args.live:
        capture.set_dpi_aware()
        img, path, warns = capture.grab_fullscreen()
        print(f"已实时截屏：{path}  尺寸={img.size}")
        for w in warns:
            print("  !", w)
    elif args.image:
        path = args.image
        from PIL import Image
        print(f"读取指定图：{path}  尺寸={Image.open(path).size}")
    else:
        path = str(Path(__file__).resolve().parents[2] / "生成产物" / "示例数据" / "系统页面_模拟.png")
        if not Path(path).exists():
            from tools.make_fixture import build
            build(path)
            print(f"（模拟页面不存在，已重新生成：{path}）")
        from PIL import Image
        print(f"使用模拟系统页面：{path}  尺寸={Image.open(path).size}")

    # ---------- 2. OCR ----------
    hr("2. Windows 内置 OCR")
    langs = winrt_bridge.OcrBridge.available_languages()
    print(f"系统已装 OCR 语言：{langs or '（探测失败）'}")

    t0 = time.time()
    bridge = winrt_bridge.OcrBridge()
    try:
        bridge.warmup()
        print(f"worker 启动耗时：{(time.time() - t0) * 1000:.0f}ms")

        t1 = time.time()
        ocr = bridge.recognize(path)
        dt = (time.time() - t1) * 1000
        print(f"识别耗时：{dt:.0f}ms（引擎内部 {ocr.elapsed_ms:.0f}ms）")
        print(f"识别到 {len(ocr.lines)} 个文本行，引擎={ocr.engine}")
        if ocr.warnings:
            for w in ocr.warnings:
                print("  !", w)

        print("\n--- 前 12 个文本行（原样，未做任何加工）---")
        for i, ln in enumerate(ocr.lines[:12]):
            print(f"  [{i:02d}] y={ln.cy:6.1f} h={ln.h:4.1f}  {ln.text}")
        if len(ocr.lines) > 12:
            print(f"  ... 其余 {len(ocr.lines) - 12} 行省略")

        # ---------- 3. 版面重建 ----------
        hr("3. 版面重建（散落文字 → 表格）")
        t2 = time.time()
        grid = layout.build_grid(ocr, ColumnMapping())
        print(f"重建耗时：{(time.time() - t2) * 1000:.0f}ms")
        print(f"识别到列数：{len(grid.col_centers)}")
        print(f"列中心 x：{[round(c, 1) for c in grid.col_centers]}")
        print(f"表头：{grid.headers if grid.headers else '（未识别到表头）'}")
        print(f"数据行数：{len(grid.rows)}   置信度：{grid.confidence}")
        if grid.warnings:
            print("warnings:")
            for w in grid.warnings:
                print("  !", w)

        print("\n--- 重建后的前 6 行 ---")
        for i, r in enumerate(grid.rows[:6]):
            cells = " | ".join(f"[{c.col_index}]{c.text}" for c in r.cells)
            print(f"  {i:02d}  {cells}")

        # ---------- 4. 抽取工单 ----------
        hr("4. 抽取工单记录")
        t3 = time.time()
        orders, ex_warns = extract.extract_orders(grid, ColumnMapping())
        print(f"抽取耗时：{(time.time() - t3) * 1000:.0f}ms")
        print(f"抽出 {len(orders)} 条工单")
        for w in ex_warns:
            print("  !", w)

        print("\n--- 工单列表 ---")
        print(f"  {'工单号':<18}{'电话':<14}{'负责人':<10}{'状态':<8}事项")
        for o in orders:
            print(f"  {o.order_id:<18}{o.phone:<14}{o.owner:<10}{o.status:<8}{o.subject[:24]}")

        # ---------- 5. 结论 ----------
        hr("5. 自检结论")
        ok = True
        if not ocr.lines:
            print("✗ OCR 没有输出任何文本行")
            ok = False
        else:
            print(f"✓ OCR 正常，{len(ocr.lines)} 行")
        if len(grid.col_centers) < 3:
            print(f"✗ 列数过少（{len(grid.col_centers)}），版面重建可能失败")
            ok = False
        else:
            print(f"✓ 版面重建出 {len(grid.col_centers)} 列")
        if not orders:
            print("✗ 没有抽出工单号")
            ok = False
        else:
            print(f"✓ 抽出 {len(orders)} 条工单")
        with_id = sum(1 for o in orders if extract.looks_like_order_id(o.order_id))
        if orders:
            print(f"  其中工单号形态合法：{with_id}/{len(orders)}")
        if grid.confidence < 0.5:
            print(f"! 置信度偏低（{grid.confidence}），实际使用时建议缩小框选范围")

        if args.json_out:
            payload = {
                "image": path,
                "ocr": ocr.to_dict(),
                "grid": grid.to_dict(),
                "orders": [o.to_dict() for o in orders],
                "warnings": ex_warns,
            }
            Path(args.json_out).write_text(
                json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            print(f"\n结果已存：{args.json_out}")

        print("\n" + ("通过 ✓" if ok else "未通过 ✗"))
        return 0 if ok else 1
    except winrt_bridge.OcrError as exc:
        print(f"\n[OCR 失败] {exc}")
        return 2
    finally:
        bridge.close()


if __name__ == "__main__":
    raise SystemExit(main())

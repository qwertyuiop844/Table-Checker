"""diag_layout.py —— 版面重建诊断：看清 OCR 词块是怎么聚成行、怎么切成格的。

只读诊断，不改任何逻辑。用法：
    python tools/diag_layout.py [图片路径]
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

from app import config                       # noqa: E402
from app.contracts import ColumnMapping      # noqa: E402
from app.ocr import winrt_bridge, layout     # noqa: E402


def main() -> int:
    img = sys.argv[1] if len(sys.argv) > 1 else str(
        config.PROJECT_ROOT / "生成产物" / "示例数据" / "系统页面_模拟.png"
    )
    res = winrt_bridge.recognize_once(img)
    words = layout.collect_words(res)
    print(f"图片: {img}  {res.image_width}x{res.image_height}")
    print(f"OCR 行数={len(res.lines)} 词块数={len(words)}")

    rows = layout.merge_into_rows(words, row_ratio=0.6)
    print(f"\n视觉行数={len(rows)}")
    for i, rw in enumerate(rows[:8]):
        cy = sum(w.cy for w in rw) / len(rw)
        hs = sorted({round(w.h, 1) for w in rw})
        print(f"\n--- 行{i}  cy={cy:.1f}  字高集合={hs[:6]}  词数={len(rw)}")
        for w in rw[:14]:
            print(f"     x={w.x:7.1f} x2={w.x2:7.1f} cy={w.cy:6.1f} h={w.h:5.1f}  {w.text!r}")
        groups = layout.split_cells(rw, gap_ratio=1.2)
        print(f"     >>> 切成 {len(groups)} 格: ", end="")
        print(" | ".join(layout._join_cell_text(g) for g in groups))

    cells = []
    for rw in rows:
        for g in layout.split_cells(rw, gap_ratio=1.2):
            t = layout._join_cell_text(g)
            if not t:
                continue
            x0 = min(w.x for w in g)
            y0 = min(w.y for w in g)
            x1 = max(w.x2 for w in g)
            y1 = max(w.y2 for w in g)
            from app.contracts import TableCell
            cells.append(TableCell(text=t, x=x0, y=y0, w=x1 - x0, h=y1 - y0))
    cols = layout.cluster_columns(cells)
    print(f"\n列聚类结果 {len(cols)} 列：")
    for i, (l, r, c) in enumerate(cols):
        print(f"  列{i}: left={l:7.1f} right={r:7.1f} center={c:7.1f}")
    grid = layout.build_grid(res, ColumnMapping())
    print(f"\nbuild_grid: 列数={len(grid.col_centers)} 表头={grid.headers} conf={grid.confidence}")
    print("warnings:", grid.warnings)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

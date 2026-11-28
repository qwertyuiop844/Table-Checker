"""
test_layout.py —— 列聚类（不用 OCR，直接构造单元格）

这里钉死一个踩过的坑：顶部"全部(18) 待处理(4) 处理中(8)"这类状态标签栏
如果参与列聚类，会把 6 列拆成 8 列、把表头挤成一格、电话整列丢失。
现在按"列骨架 + 支撑度"过滤，噪声行只出现一次，支撑度不够就被丢掉。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.contracts import TableCell                        # noqa: E402
from app.ocr.layout import build_columns                   # noqa: E402


def cell(text, x, y, w=None, h=13.0):
    w = w if w is not None else max(10.0, len(text) * 9.0)
    return TableCell(text=text, x=float(x), y=float(y), w=float(w), h=float(h))


def make_rows():
    """5 行 4 列的表 + 1 行噪声（状态标签栏，位置和列对不上）。"""
    rows = []
    ys = [40, 60, 80, 100, 120]
    ys_labels = 18
    # 噪声行：标签栏横跨前 3 列
    rows.append((float(ys_labels), [
        cell("全部（18）", 20, ys_labels),
        cell("待处理（4）", 120, ys_labels),
        cell("处理中（8）", 230, ys_labels),
    ]))
    for i, y in enumerate(ys):
        rows.append((float(y), [
            cell(f"GD2024112600{i}", 20, y, w=110),
            cell("13812345678", 150, y, w=90),
            cell("村道排水沟堵塞", 260, y, w=126),
            cell("张建国", 400, y, w=45),
        ]))
    return rows


class TestBuildColumns(unittest.TestCase):
    def test_noise_row_does_not_split_columns(self):
        cols = build_columns(make_rows())
        self.assertEqual(len(cols), 4, f"期望 4 列，实际 {len(cols)}：{cols}")

    def test_column_bounds_are_reasonable(self):
        cols = build_columns(make_rows())
        lefts = [round(c[0]) for c in cols]
        self.assertEqual(lefts, [20, 150, 260, 400])

    def test_single_row_table(self):
        rows = [(50.0, [cell("A1", 10, 50), cell("B1", 100, 50), cell("C1", 200, 50)])]
        cols = build_columns(rows)
        self.assertEqual(len(cols), 3)

    def test_empty(self):
        self.assertEqual(build_columns([]), [])

    def test_right_aligned_column(self):
        """右对齐的数字列：右边界一致，左边界随内容长度变化。"""
        rows = []
        for i, y in enumerate([40, 60, 80]):
            rows.append((float(y), [
                cell("项目", 20, y, w=40),
                cell(f"{100 + i}", 180 - (i + 1) * 8, y, w=(i + 1) * 8),
            ]))
        cols = build_columns(rows)
        self.assertEqual(len(cols), 2)


if __name__ == "__main__":
    unittest.main()

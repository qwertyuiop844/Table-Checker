"""
test_session.py —— 多页累积

核心行为：同一单不论出现几次（翻页重叠、重复识别、OCR 把号读得略有出入）
都只能算一条；新出现的才算新增。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.contracts import SRC_SYSTEM, WorkOrder        # noqa: E402
from app.core import session as store                  # noqa: E402


def wo(oid, status="处理中", subject="路灯损坏"):
    return WorkOrder(order_id=oid, status=status, subject=subject, source=SRC_SYSTEM)


class TestMerge(unittest.TestCase):
    def test_first_page_adds_all(self):
        s: dict[str, WorkOrder] = {}
        added = store.merge(s, [wo("GD001"), wo("GD002")])
        self.assertEqual(added, 2)
        self.assertEqual(len(s), 2)

    def test_same_page_twice_adds_nothing(self):
        s: dict[str, WorkOrder] = {}
        store.merge(s, [wo("GD001"), wo("GD002")])
        added = store.merge(s, [wo("GD001"), wo("GD002")])
        self.assertEqual(added, 0)
        self.assertEqual(len(s), 2)

    def test_overlapping_pages_dedupe(self):
        # 第 1 页 3 条，第 2 页与第 1 页重叠 1 条
        s: dict[str, WorkOrder] = {}
        store.merge(s, [wo("GD001"), wo("GD002"), wo("GD003")])
        added = store.merge(s, [wo("GD003"), wo("GD004")])
        self.assertEqual(added, 1)
        self.assertEqual(len(s), 4)

    def test_ocr_noise_does_not_duplicate(self):
        # 同一单第二次被读成 GD001S，归一化后应该还是 GD0015? —— 这里用真噪声形态：
        s: dict[str, WorkOrder] = {}
        store.merge(s, [wo("GD20241126005")])
        added = store.merge(s, [wo("GD2024112600S")])   # 末位 5→S
        self.assertEqual(added, 0)
        self.assertEqual(len(s), 1)

    def test_new_reading_overwrites_fields(self):
        s: dict[str, WorkOrder] = {}
        store.merge(s, [wo("GD001", status="处理中")])
        store.merge(s, [wo("GD001", status="已办结")])
        self.assertEqual(s["GD001"].status, "已办结")

    def test_blank_id_ignored(self):
        s: dict[str, WorkOrder] = {}
        added = store.merge(s, [wo(""), wo("   "), wo("GD001")])
        self.assertEqual(added, 1)

    def test_snapshot_is_stable_order(self):
        s: dict[str, WorkOrder] = {}
        store.merge(s, [wo("GD003"), wo("GD001"), wo("GD002")])
        ids = [o.order_id for o in store.snapshot(s)]
        self.assertEqual(ids, ["GD001", "GD002", "GD003"])


if __name__ == "__main__":
    unittest.main()

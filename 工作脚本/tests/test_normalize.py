"""
test_normalize.py —— 归一化与相似度

这里的每条用例都对应一次真实踩坑：屏幕识别出来的字和人工录台账的字
长得不一样，但业务上是同一个东西。归一层要是判错，后面全错。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.core import normalize as nz                      # noqa: E402


class TestOrderId(unittest.TestCase):
    def test_ocr_letter_to_digit(self):
        # 实测：末尾的 5 被读成 S
        self.assertEqual(nz.normalize_order_id("GD2024112600S"), "GD20241126005")

    def test_prefix_digit_to_letter(self):
        # G 被读成 6
        self.assertEqual(nz.normalize_order_id("6D20241126005"), "GD20241126005")

    def test_spaces_and_case(self):
        self.assertEqual(nz.normalize_order_id(" gd 2024-1126-005 "), "GD20241126005")

    def test_fullwidth_digits(self):
        self.assertEqual(nz.normalize_order_id("ＧＤ２０２４１１２６００５"), "GD20241126005")

    def test_pure_number(self):
        self.assertEqual(nz.normalize_order_id("20241126005"), "20241126005")

    def test_empty(self):
        self.assertEqual(nz.normalize_order_id(""), "")


class TestPhone(unittest.TestCase):
    def test_symbols_removed(self):
        self.assertEqual(nz.normalize_phone("138-1234-5678"), "13812345678")

    def test_country_code(self):
        self.assertEqual(nz.normalize_phone("+86 13812345678"), "13812345678")
        self.assertEqual(nz.normalize_phone("008613812345678"), "13812345678")

    def test_ocr_letters(self):
        # 实测：连续的 5 被读成 S
        self.assertEqual(nz.normalize_phone("136SSSS8888"), "13655558888")
        self.assertEqual(nz.normalize_phone("13S22223333"), "13522223333")

    def test_garbage(self):
        self.assertEqual(nz.normalize_phone("无"), "")


class TestStatus(unittest.TestCase):
    def test_equivalent_wording(self):
        self.assertTrue(nz.status_equivalent("办理中", "处理中"))
        self.assertTrue(nz.status_equivalent("已完成", "已办结"))
        self.assertTrue(nz.status_equivalent("办结", "已办结"))

    def test_not_equivalent(self):
        self.assertFalse(nz.status_equivalent("已办结", "处理中"))
        self.assertFalse(nz.status_equivalent("待处理", "已提交"))

    def test_ocr_one_char_wrong(self):
        # "已提交" 被读成 "已堤交"
        self.assertEqual(nz.canonical_status("已堤交"), "已提交")

    def test_empty_is_not_equivalent(self):
        self.assertFalse(nz.status_equivalent("", "已办结"))


class TestSimilarity(unittest.TestCase):
    def test_identical(self):
        self.assertEqual(nz.similarity("路灯损坏", "路灯损坏"), 1.0)

    def test_empty_vs_text(self):
        self.assertEqual(nz.similarity("", "路灯损坏"), 0.0)

    def test_ocr_noise_tolerated(self):
        # 实测：村卫生室药品短缺 被认成 村卫生室药晶短缺
        self.assertGreater(nz.similarity("村卫生室药品短缺", "村卫生室药晶短缺"), 0.6)

    def test_id_similarity_prefix(self):
        self.assertGreater(nz.id_similarity("GD2024112600S", "GD20241126005"), 0.99)

    def test_id_similarity_different(self):
        self.assertLess(nz.id_similarity("GD20241126004", "GD20241125099"), 0.9)


class TestAlias(unittest.TestCase):
    def test_ocr_header(self):
        self.assertEqual(nz.match_alias("工弟编号", ["工单编号", "单号"]), "工单编号")
        self.assertEqual(nz.match_alias("宋电号码", ["来电号码", "电话"]), "来电号码")

    def test_unrelated(self):
        self.assertIsNone(nz.match_alias("备注", ["工单编号", "联系电话"]))


if __name__ == "__main__":
    unittest.main()

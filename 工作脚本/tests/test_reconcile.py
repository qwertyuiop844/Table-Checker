"""
test_reconcile.py —— 核对算法

重点不是"能不能对上"，而是**该报的有没有被吞掉**。
早先版本把低置信度配对当成匹配消费掉，导致一条真漏录 + 一条真忘删
同时消失（用户最关心的两类问题），这里用用例把这个行为钉死。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.contracts import (                              # noqa: E402
    DIFF_AMBIGUOUS, DIFF_FIELD_MISMATCH, DIFF_MISSING_IN_LEDGER,
    DIFF_MISSING_IN_SYSTEM, SRC_LEDGER, WorkOrder,
)
from app.core.reconcile import compare_pair, reconcile    # noqa: E402


def wo(oid, phone="", subject="", owner="", status="", src="system", row=-1):
    return WorkOrder(order_id=oid, phone=phone, subject=subject, owner=owner,
                     status=status, source=src, row_index=row)


class TestExactMatch(unittest.TestCase):
    def test_same_id_no_diff(self):
        s = [wo("GD001", "13800000001", "路灯损坏", "张三", "处理中")]
        l = [wo("GD001", "13800000001", "路灯损坏", "张三", "处理中",
                src=SRC_LEDGER, row=5)]
        r = reconcile(s, l)
        self.assertEqual(r.stats.matched_count, 1)
        self.assertEqual(len(r.diffs), 0)
        self.assertEqual(r.stats.field_coverage, 1.0)

    def test_ocr_noise_still_matches(self):
        # 系统末位被读成 S，台账是 5
        s = [wo("GD2024112600S", "136SSSS8888", "村卫生室药品短缺", "朱桂芳", "处理中")]
        l = [wo("GD20241126005", "13655558888", "村卫生室药品短缺", "朱桂芳", "处理中",
                src=SRC_LEDGER, row=8)]
        r = reconcile(s, l)
        self.assertEqual(r.stats.matched_count, 1)
        self.assertEqual(r.stats.missing_in_ledger, 0)
        self.assertEqual(r.stats.missing_in_system, 0)


class TestMissing(unittest.TestCase):
    def test_missing_in_ledger(self):
        s = [wo("GD001"), wo("GD002")]
        l = [wo("GD001", src=SRC_LEDGER, row=2)]
        r = reconcile(s, l)
        self.assertEqual(r.stats.missing_in_ledger, 1)
        self.assertEqual(r.diffs[0].kind, DIFF_MISSING_IN_LEDGER)
        self.assertEqual(r.diffs[0].order_id, "GD002")

    def test_missing_in_system(self):
        s = [wo("GD001")]
        l = [wo("GD001", src=SRC_LEDGER, row=2),
             wo("GD999", subject="上月的旧单", src=SRC_LEDGER, row=3)]
        r = reconcile(s, l)
        self.assertEqual(r.stats.missing_in_system, 1)
        self.assertIn("第3行", r.diffs[0].message)

    def test_near_miss_id_on_same_page_is_not_a_match(self):
        """
        回归用例（浏览器扩展多页场景暴露）：系统 GD20241126004 不在台账里，
        台账有一行 GD20241126014，两个号只差一位数字，字面相似度 0.92。

        早先会被当成同一单匹配上，然后把状态/负责人/电话/事项四条全报成
        「忘标注」，真正的「漏录」反而消失了——用户按这个结果改台账会改错行。
        工单号是唯一标识，只差一位数字就是两张不同的单。
        """
        s = [wo("GD20241126004", "13711112222", "路灯损坏需要维修", "赵春梅", "已提交")]
        l = [wo("GD20241126014", "13522223333", "危房改造申请材料咨询", "沈秀珍",
                "处理中", src=SRC_LEDGER, row=14)]
        r = reconcile(s, l)
        self.assertEqual(r.stats.matched_count, 0)
        self.assertEqual(r.stats.missing_in_ledger, 1)
        self.assertEqual(r.stats.field_mismatch, 0)   # 关键：不能造假差异
        self.assertEqual(r.stats.missing_in_system, 1)

    def test_confusable_id_still_matches(self):
        """反过来：只差一个 OCR 形近字符（0/O）时仍要认成同一单。"""
        s = [wo("GD2024O1126004", "13711112222", "路灯损坏需要维修", "赵春梅", "已提交")]
        l = [wo("GD20241126004", "13711112222", "路灯损坏需要维修", "赵春梅",
                "已提交", src=SRC_LEDGER, row=5)]
        r = reconcile(s, l)
        self.assertEqual(r.stats.matched_count, 1)
        self.assertEqual(r.stats.missing_in_ledger, 0)

    def test_low_confidence_pair_does_not_swallow_records(self):
        """
        回归用例：系统 GD20241126004 与台账 GD20241125099 相似度约 0.77。
        这一对**不能**被当成匹配，必须同时报出漏录和忘删。
        """
        s = [wo("GD20241126004", "13711112222", "路灯损坏需要维修", "赵春梅", "已提交")]
        l = [wo("GD20241125099", "13800009999", "上月路灯维修（已办结未删除）",
                "王大力", "已办结", src=SRC_LEDGER, row=4)]
        r = reconcile(s, l)
        self.assertEqual(r.stats.matched_count, 0)
        self.assertEqual(r.stats.missing_in_ledger, 1)
        self.assertEqual(r.stats.missing_in_system, 1)
        # 两条里都要给出"可能是同一条录错号"的提示
        self.assertTrue(any("录错" in d.suggestion for d in r.diffs))


class TestFieldMismatch(unittest.TestCase):
    def test_status_not_updated(self):
        s = [wo("GD001", status="已办结")]
        l = [wo("GD001", status="处理中", src=SRC_LEDGER, row=10)]
        r = reconcile(s, l)
        self.assertEqual(r.stats.field_mismatch, 1)
        d = r.diffs[0]
        self.assertEqual(d.kind, DIFF_FIELD_MISMATCH)
        self.assertIn("第10行", d.suggestion)
        self.assertGreaterEqual(d.confidence, 0.9)

    def test_equivalent_status_is_not_a_diff(self):
        s = [wo("GD001", status="办理中")]
        l = [wo("GD001", status="处理中", src=SRC_LEDGER, row=3)]
        r = reconcile(s, l)
        self.assertEqual(len(r.diffs), 0)

    def test_empty_system_field_is_not_a_diff(self):
        """
        规则A：屏幕那格没认出来（空），不能报"状态不一致"，
        只能记为字段未识别。否则 OCR 丢格会变成满屏假差异。
        """
        s = [wo("GD001", status="")]
        l = [wo("GD001", status="已办结", src=SRC_LEDGER, row=3)]
        r = reconcile(s, l)
        self.assertEqual(r.stats.field_mismatch, 0)
        self.assertTrue(any("没能识别" in w for w in r.warnings))

    def test_phone_mismatch(self):
        s = [wo("GD001", phone="13711112222")]
        l = [wo("GD001", phone="13800009999", src=SRC_LEDGER, row=4)]
        r = reconcile(s, l)
        self.assertEqual(r.stats.field_mismatch, 1)

    def test_short_phone_is_unreadable_not_diff(self):
        s = [wo("GD001", phone="1374")]
        l = [wo("GD001", phone="13744441111", src=SRC_LEDGER, row=4)]
        r = reconcile(s, l)
        self.assertEqual(r.stats.field_mismatch, 0)


class TestAmbiguous(unittest.TestCase):
    def test_same_phone_subject_but_different_id(self):
        s = [wo("GD20241126001", "13812345678", "村道排水沟堵塞影响出行", "张建国", "处理中")]
        l = [wo("GD20241126999", "13812345678", "村道排水沟堵塞影响出行", "张建国",
                "处理中", src=SRC_LEDGER, row=6)]
        r = reconcile(s, l)
        self.assertEqual(r.stats.ambiguous, 1)
        self.assertEqual(r.diffs[0].kind, DIFF_AMBIGUOUS)
        # 已认定为同一条，所以不再重复报漏录/忘删
        self.assertEqual(r.stats.missing_in_ledger, 0)
        self.assertEqual(r.stats.missing_in_system, 0)


class TestWarnings(unittest.TestCase):
    def test_empty_system_orders(self):
        r = reconcile([], [wo("GD001", src=SRC_LEDGER, row=2)])
        self.assertTrue(any("没有识别到任何工单" in w for w in r.warnings))
        self.assertEqual(r.stats.missing_in_system, 1)

    def test_too_many_missing_in_system_hints_pagination(self):
        s = [wo("GD001")]
        l = [wo("GD001", src=SRC_LEDGER, row=2)] + [
            wo(f"GD10{i}", src=SRC_LEDGER, row=10 + i) for i in range(5)
        ]
        r = reconcile(s, l)
        self.assertTrue(any("翻页" in w for w in r.warnings))


class TestDeferredMissing(unittest.TestCase):
    """
    系统分页时的一类假差异：只截了第 1 页，后几页的台账工单会被判成"忘删"。
    翻页过程中必须**暂不判定**，只报"还有几条没出现"；翻完再判。
    """

    def test_defer_reports_pending_not_missing(self):
        s = [wo("GD001")]
        l = [wo("GD001", src=SRC_LEDGER, row=2),
             wo("GD002", src=SRC_LEDGER, row=3),
             wo("GD003", src=SRC_LEDGER, row=4)]
        r = reconcile(s, l, defer_missing_in_system=True)
        self.assertEqual(r.stats.missing_in_system, 0)
        self.assertEqual(r.stats.pending_missing_in_system, 2)
        self.assertTrue(any("没在已看过的页面里出现" in w for w in r.warnings))
        self.assertFalse(any(d.kind == DIFF_MISSING_IN_SYSTEM for d in r.diffs))

    def test_defer_does_not_block_missing_in_ledger(self):
        s = [wo("GD001"), wo("GD777")]
        l = [wo("GD001", src=SRC_LEDGER, row=2),
             wo("GD002", src=SRC_LEDGER, row=3)]
        r = reconcile(s, l, defer_missing_in_system=True)
        self.assertEqual(r.stats.missing_in_ledger, 1)
        self.assertEqual(r.stats.pending_missing_in_system, 1)

    def test_final_pass_reports_missing(self):
        s = [wo("GD001")]
        l = [wo("GD001", src=SRC_LEDGER, row=2),
             wo("GD002", src=SRC_LEDGER, row=3)]
        r = reconcile(s, l, defer_missing_in_system=False)
        self.assertEqual(r.stats.missing_in_system, 1)
        self.assertEqual(r.stats.pending_missing_in_system, 0)


class TestLedgerDoneRows(unittest.TestCase):
    def test_done_row_tells_user_to_delete(self):
        """
        台账里已经标了「已办结」的行还留着，属于日常收尾，不该让用户
        再去判断"这算不算忘删"，直接告诉他删第几行。
        """
        s = [wo("GD001")]
        l = [wo("GD001", src=SRC_LEDGER, row=2),
             wo("GD999", status="已办结", subject="上月旧单", src=SRC_LEDGER, row=7)]
        r = reconcile(s, l)
        d = [x for x in r.diffs if x.kind == DIFF_MISSING_IN_SYSTEM][0]
        self.assertIn("已办结", d.message)
        self.assertIn("删掉第7行", d.suggestion)

    def test_unfinished_row_keeps_pagination_hint(self):
        s = [wo("GD001")]
        l = [wo("GD001", src=SRC_LEDGER, row=2),
             wo("GD999", status="处理中", src=SRC_LEDGER, row=5)]
        r = reconcile(s, l)
        d = [x for x in r.diffs if x.kind == DIFF_MISSING_IN_SYSTEM][0]
        self.assertIn("翻页", d.suggestion)


class TestComparePairDirect(unittest.TestCase):
    def test_returns_unreadable_fields(self):
        s = wo("GD001", status="", owner="张三")
        l = wo("GD001", status="已办结", owner="张三", src=SRC_LEDGER, row=2)
        deltas, unreadable = compare_pair(s, l)
        self.assertEqual(deltas, [])
        self.assertIn("status", unreadable)


if __name__ == "__main__":
    unittest.main()

"""
test_report.py —— 差异报告导出

用户最终拿去干活的是一份能打开的 Excel：分 sheet、带行号、能筛选。
这里只验证"结构对不对、能不能打开"，不验证像素级样式。
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config                                     # noqa: E402
from app.contracts import (                                # noqa: E402
    DIFF_FIELD_MISMATCH, DIFF_MISSING_IN_LEDGER, SRC_LEDGER, WorkOrder,
)
from app.core.reconcile import reconcile                    # noqa: E402
from app.core.report import export_csv, export_xlsx, summary_text   # noqa: E402

import openpyxl                                             # noqa: E402


def wo(oid, **kw):
    src = kw.pop("src", "system")
    row = kw.pop("row", -1)
    return WorkOrder(order_id=oid, source=src, row_index=row, **kw)


def sample_result():
    system = [
        wo("GD001", phone="13800000001", subject="路灯损坏", owner="张三", status="处理中"),
        wo("GD002", phone="13800000002", subject="停水", owner="李四", status="已提交"),
    ]
    ledger = [
        wo("GD001", phone="13800000001", subject="路灯损坏", owner="张三",
           status="待处理", src=SRC_LEDGER, row=4),
        wo("GD999", phone="13800000009", subject="上月旧单", owner="王五",
           status="已办结", src=SRC_LEDGER, row=5),
    ]
    return reconcile(system, ledger, ledger_path="D:/x/台账.xlsx", ledger_sheet="台账")


class TestSummary(unittest.TestCase):
    def test_ok_summary(self):
        r = reconcile([wo("GD001", status="处理中")],
                      [wo("GD001", status="处理中", src=SRC_LEDGER, row=2)])
        self.assertIn("对得上", summary_text(r))

    def test_problem_summary(self):
        r = sample_result()
        t = summary_text(r)
        self.assertIn("共 3 处", t)
        self.assertIn("漏录1", t)

    def test_empty_system(self):
        r = reconcile([], [])
        self.assertIn("没有识别到工单", summary_text(r))


class TestExportXlsx(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.out = Path(self.tmp.name) / "报告.xlsx"

    def tearDown(self):
        self.tmp.cleanup()

    def test_sheets_and_content(self):
        r = sample_result()
        path = export_xlsx(r, str(self.out))
        self.assertTrue(Path(path).exists())

        wb = openpyxl.load_workbook(path)
        names = wb.sheetnames
        self.assertIn("汇总", names)
        self.assertIn("漏录-该补录", names)
        self.assertIn("忘删-该删除", names)
        self.assertIn("忘标注-该更新", names)

        ws = wb["忘删-该删除"]
        self.assertEqual(ws.cell(row=1, column=1).value, "台账行号")
        self.assertEqual(ws.cell(row=2, column=1).value, "5")
        self.assertEqual(ws.cell(row=2, column=2).value, "GD999")

    def test_no_diff_still_opens(self):
        r = reconcile([wo("GD001", status="处理中")],
                      [wo("GD001", status="处理中", src=SRC_LEDGER, row=2)])
        path = export_xlsx(r, str(self.out))
        wb = openpyxl.load_workbook(path)
        self.assertIn("无差异", wb.sheetnames)


class TestExportCsv(unittest.TestCase):
    def test_csv_bom_and_rows(self):
        r = sample_result()
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "报告.csv"
            path = export_csv(r, str(out))
            raw = Path(path).read_bytes()
            self.assertTrue(raw.startswith(b"\xef\xbb\xbf"), "CSV 应带 UTF-8 BOM，否则 Excel 乱码")
            text = raw.decode("utf-8-sig")
            self.assertIn("GD999", text)
            self.assertIn("漏录", text)


if __name__ == "__main__":
    unittest.main()

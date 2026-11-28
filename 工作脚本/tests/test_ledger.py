"""
test_ledger.py —— 台账读取

真实台账都很"脏"：上面有大标题、电话被存成数字、有空行、有合并单元格。
这些都要能读对，否则核对从第一步就歪了。
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config                                     # noqa: E402  (注入 vendor)
import openpyxl                                            # noqa: E402
from app.io.ledger import LedgerError, cell_to_text, read_ledger   # noqa: E402


def make_book(path: Path, header_row: int = 3, with_title: bool = True) -> None:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "台账"
    if with_title:
        ws.merge_cells("A1:E1")
        ws["A1"] = "XX镇 12345 工单台账"
        ws["A2"] = "统计周期：2024-11"
    headers = ["工单编号", "来电号码", "诉求内容", "承办单位", "办理状态"]
    for ci, h in enumerate(headers, start=1):
        ws.cell(row=header_row, column=ci, value=h)
    rows = [
        ["GD20241126001", 13812345678, "村道排水沟堵塞", "张建国", "处理中"],
        ["GD2024112600S", "13900001111", "自来水停水", "李秀英", "已办结"],  # 手工录错一位
        [None, None, None, None, None],                                    # 空行
        ["  GD20241126003 ", "13655558888", "低保申请进度查询", "王志强", "待处理"],
    ]
    for ri, row in enumerate(rows, start=header_row + 1):
        for ci, v in enumerate(row, start=1):
            ws.cell(row=ri, column=ci, value=v)
    wb.save(path)


class TestCellToText(unittest.TestCase):
    def test_float_phone(self):
        self.assertEqual(cell_to_text(13812345678.0), "13812345678")

    def test_none(self):
        self.assertEqual(cell_to_text(None), "")

    def test_whitespace(self):
        self.assertEqual(cell_to_text("  张建国\u3000"), "张建国")


class TestReadLedger(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "台账.xlsx"
        make_book(self.path)

    def tearDown(self):
        self.tmp.cleanup()

    def test_header_detected_below_title(self):
        info = read_ledger(str(self.path))
        self.assertEqual(info.header_row_index, 3)
        self.assertEqual(info.columns["order_id"], 0)
        self.assertEqual(info.columns["phone"], 1)

    def test_rows_and_excel_row_numbers(self):
        info = read_ledger(str(self.path))
        # 3 条有效数据（空行被跳过）
        self.assertEqual(len(info.rows), 3)
        # 第一条的 Excel 行号是 4（表头 3 + 1）
        self.assertEqual(info.rows[0].row_index, 4)
        # 空行后那条的 Excel 行号是 7，说明空行没有把行号算错
        self.assertEqual(info.rows[2].row_index, 7)

    def test_phone_numeric_cell(self):
        info = read_ledger(str(self.path))
        self.assertEqual(info.rows[0].phone, "13812345678")

    def test_order_id_normalized(self):
        info = read_ledger(str(self.path))
        # "GD2024112600S" → 归一化成 ...005；"  GD...003 " 去空白
        ids = [r.order_id for r in info.rows]
        self.assertIn("GD20241126005", ids)
        self.assertIn("GD20241126003", ids)

    def test_xls_rejected_with_clear_message(self):
        bad = Path(self.tmp.name) / "旧格式.xls"
        bad.write_bytes(b"not really excel")
        with self.assertRaises(LedgerError) as ctx:
            read_ledger(str(bad))
        self.assertIn(".xls", str(ctx.exception))

    def test_missing_file(self):
        with self.assertRaises(LedgerError):
            read_ledger(str(Path(self.tmp.name) / "不存在.xlsx"))

    def test_no_header_returns_warning(self):
        p2 = Path(self.tmp.name) / "没有表头.xlsx"
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.append(["随便写点东西"])
        ws.append(["还是没有表头"])
        wb.save(p2)
        info = read_ledger(str(p2))
        self.assertFalse(info.ok)
        self.assertTrue(any("表头" in w for w in info.warnings))


class TestRealFixture(unittest.TestCase):
    """示例台账（生成产物/示例数据/台账_模拟.xlsx）也应读对。"""

    def test_fixture(self):
        p = config.EXAMPLE_DIR / "台账_模拟.xlsx"
        if not p.exists():
            self.skipTest("示例台账还没生成，跑 tools/make_ledger_fixture.py")
        info = read_ledger(str(p))
        self.assertEqual(info.header_row_index, 3)
        self.assertEqual(len(info.rows), 18)
        self.assertTrue(info.ok)


if __name__ == "__main__":
    unittest.main()

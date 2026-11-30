"""生成翻页/左右滑动端到端测试台账（虚构数据）。"""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(ROOT / "vendor"))

from openpyxl import Workbook

wb = Workbook()
ws = wb.active
ws.title = "测试台账"
ws.append(["编号", "名称", "数量", "单价"])
ws.append(["A001", "甲", 10, 100])
ws.append(["A001", "乙", 20, 200])
ws.append(["A002", "丙", 30, 300])
ws.append(["A003", "丁", 40, 400])
ws.append(["A004", "戊", 50, 500])
out = HERE / "台账_翻页滑动.xlsx"
wb.save(out)
print(out)

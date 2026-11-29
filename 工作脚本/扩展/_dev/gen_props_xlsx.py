"""生成"没有编号列"的属性表台账，用来验证按行序/复合键兜底。

对应 mock-props.html：三列「类型 | 默认值 | 说明」，首列全是 boolean/string，
任何一列单看都不唯一，正是用户截图里那类表。
"""
from pathlib import Path

from openpyxl import Workbook

ROWS = [
    ["类型", "默认值", "说明"],
    ["boolean", "false", "默认继承父组件"],
    ["boolean", "false", "是否禁用"],
    ["string", "—", "尺寸"],
    ["boolean", "false", "是否加载中"],
    ["number", "0", "层级"],
    ["object", "—", "透传属性"],
]

wb = Workbook()
ws = wb.active
ws.title = "属性表"
for r in ROWS:
    ws.append(r)

out = Path(__file__).with_name("台账_属性表.xlsx")
wb.save(out)
print("已生成:", out.name, "共", len(ROWS) - 1, "条")

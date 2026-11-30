# -*- coding: utf-8 -*-
"""
make_s5_fixture.py —— 手工造 S5 的测试台账

数据是手写的（不是生成出来的），每一行的期望结果写在 _dev/s5_expected.json 里。
本脚本只负责把这些值放进一个真实的 .xlsx，把 Excel 的各种"坑"都摆上：

  · 多个工作表（说明 / 工单台账 / 合并示例），数据表不是第一张
  · 两行表头：第 2 行是合并的分组标题，第 3 行才是列名
  · 标题行 A1:H1 合并
  · 日期存成日期格式（序列号）
  · 金额用 #,##0.00，百分比用 0.00%
  · 一列公式（=F*1），带缓存结果
  · 一个单元格批注（绝不能当成业务数据）
  · 一行被隐藏（筛选掉的，仍然是业务数据）
  · 一列被隐藏（内部备注，辅助信息）
  · 同一工单号录了两遍（重复记录）
  · 台账里有、页面上没有的两行（Excel 多录）
  · 页面上有、台账里没有的一行（Excel 漏录）
  · 状态写错一行、诉求内容改写过一行

用法：
  python _dev/fixtures/make_s5_fixture.py
"""
import io
import os
import re
import shutil
import zipfile
from datetime import datetime

from openpyxl import Workbook
from openpyxl.comments import Comment
from openpyxl.styles import Alignment, Font
from openpyxl.utils import get_column_letter

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "台账_S5.xlsx")

# 页面第 1 页的 10 条（与 _dev/mock-gongdan.html 里的 ORDERS[0:10] 一致）
WEB = [
    ("GD20241126001", "13812345678", "村道排水沟堵塞影响出行", "张建国", "处理中"),
    ("GD20241126002", "13900001111", "自来水停水三天未恢复", "李秀英", "已办结"),
    ("GD20241126003", "13655558888", "低保申请进度查询", "王志强", "待处理"),
    ("GD20241126004", "13711112222", "路灯损坏需要维修", "赵春梅", "已提交"),
    ("GD20241126005", "13522223333", "邻里宅基地界址纠纷", "孙德海", "处理中"),
    ("GD20241126006", "13633334444", "村口垃圾清运不及时", "周长青", "待处理"),
    ("GD20241126007", "13844445555", "农村合作医疗报销咨询", "吴丽娟", "已办结"),
    ("GD20241126008", "13955556666", "灌溉渠年久失修漏水", "郑国平", "处理中"),
    ("GD20241126009", "13066667777", "五保户冬季取暖困难", "冯玉兰", "已提交"),
    ("GD20241126010", "13177778888", "村内道路硬化进度咨询", "陈志远", "处理中"),
]

# 台账行：编号, 电话, 诉求, 承办人, 状态, 金额, 日期, 办结率, 内部备注
# 手写，故意与 WEB 有出入：
#   004 不录        → Excel 漏录
#   098 / 099 多录  → Excel 多录
#   005 录两遍      → 重复记录
#   003 状态写成已提交 → 字段错误
#   006 诉求加了后缀   → 字段错误（需人工复核）
LEDGER = [
    ("GD20241126001", "13812345678", "村道排水沟堵塞影响出行", "张建国", "处理中", 1200.00, datetime(2026, 11, 1), 0.0645, "此单领导关注"),
    ("GD20241126002", "13900001111", "自来水停水三天未恢复", "李秀英", "已办结", 0, datetime(2026, 11, 2), 1.0, ""),
    ("GD20241126003", "13655558888", "低保申请进度查询", "王志强", "已提交", 300.00, datetime(2026, 11, 3), 0.0, ""),
    ("GD20241126005", "13522223333", "邻里宅基地界址纠纷", "孙德海", "处理中", 800.00, datetime(2026, 11, 5), 0.5, ""),
    ("GD20241126006", "13633334444", "村口垃圾清运不及时，已联系保洁", "周长青", "待处理", 0, datetime(2026, 11, 6), 0.0, ""),
    ("GD20241126007", "13844445555", "农村合作医疗报销咨询", "吴丽娟", "已办结", 56.50, datetime(2026, 11, 7), 1.0, ""),
    ("GD20241126008", "13955556666", "灌溉渠年久失修漏水", "郑国平", "处理中", 2400.00, datetime(2026, 11, 8), 0.35, ""),
    ("GD20241126009", "13066667777", "五保户冬季取暖困难", "冯玉兰", "已提交", 150.00, datetime(2026, 11, 9), 0.0, ""),
    ("GD20241126010", "13177778888", "村内道路硬化进度咨询", "陈志远", "处理中", 0, datetime(2026, 11, 10), 0.2, ""),
    ("GD20241126005", "13522223333", "邻里宅基地界址纠纷", "孙德海", "处理中", 800.00, datetime(2026, 11, 5), 0.5, ""),
    ("GD20241125098", "13800008888", "上月路灯维修（已办结未删除）", "王大力", "已办结", 90.00, datetime(2026, 10, 28), 1.0, ""),
    ("GD20241125099", "13800009999", "上月排水沟清理（已办结未删除）", "李大海", "已办结", 120.00, datetime(2026, 10, 29), 1.0, ""),
]

HEADERS = ["工单编号", "来电号码", "诉求内容", "承办人", "状态", "金额（元）", "受理日期", "办结率", "内部备注"]
FORMULA_COL = 10  # J 列：复核金额 =F*1


def build():
    wb = Workbook()

    # ---------------- 第一张：说明（不是数据表） ----------------
    ws0 = wb.active
    ws0.title = "说明"
    ws0["A1"] = "12345 便民服务热线工单台账（2026 年 11 月）"
    ws0["A2"] = "维护人：志愿者小李"
    ws0["A3"] = "本表由值班人员手工维护，办结后请及时删除对应行。"
    ws0["A4"] = "金额单位为元；办结率按当期已办结数除以受理数计算。"
    ws0.column_dimensions["A"].width = 60

    # ---------------- 第二张：真正的台账 ----------------
    ws = wb.create_sheet("工单台账")
    ws.merge_cells("A1:I1")
    ws["A1"] = "城关镇 12345 便民服务热线工单台账（2026 年 11 月）"
    ws["A1"].font = Font(bold=True, size=14)
    ws["A1"].alignment = Alignment(horizontal="center")

    # 第 2 行：合并的分组标题
    ws.merge_cells("A2:C2")
    ws["A2"] = "工单信息"
    ws.merge_cells("D2:E2")
    ws["D2"] = "办理情况"
    ws.merge_cells("F2:I2")
    ws["F2"] = "金额与时效"
    for ref in ("A2", "D2", "F2"):
        ws[ref].font = Font(bold=True)
        ws[ref].alignment = Alignment(horizontal="center")

    # 第 3 行：真正的列名
    for ci, name in enumerate(HEADERS, start=1):
        c = ws.cell(row=3, column=ci, value=name)
        c.font = Font(bold=True)

    for ri, row in enumerate(LEDGER, start=4):
        oid, phone, subj, owner, status, amount, date, rate, note = row
        ws.cell(row=ri, column=1, value=oid)
        ws.cell(row=ri, column=2, value=phone)
        ws.cell(row=ri, column=3, value=subj)
        ws.cell(row=ri, column=4, value=owner)
        ws.cell(row=ri, column=5, value=status)
        c = ws.cell(row=ri, column=6, value=amount)
        c.number_format = '#,##0.00'
        c = ws.cell(row=ri, column=7, value=date)
        c.number_format = 'yyyy-mm-dd'
        c = ws.cell(row=ri, column=8, value=rate)
        c.number_format = '0.00%'
        ws.cell(row=ri, column=9, value=note)
        # 公式列（缓存值在下面 postprocess 里补）
        ws.cell(row=ri, column=FORMULA_COL, value=f"=F{ri}*1")

    # 隐藏行：第 11 行（008 那一条，模拟被筛选掉）
    ws.row_dimensions[11].hidden = True
    # 隐藏列：I 列「内部备注」是辅助信息，不参与核对
    ws.column_dimensions["I"].hidden = True

    # 批注：只说事，不是业务数据。位置刻意有两种：
    #   F5 —— 在「金额」这格，金额不参与核对，用来验"不相干的批注不会外泄成差异"
    #   C8 —— 在 006 的「诉求内容」这格，那一格本身也有差异，用来验"批注作为证据展示"
    ws["F5"].comment = Comment("金额已与财务核对，按 1200 元结账。", "小李")
    ws["C8"].comment = Comment("来电人要求匿名。", "小李")

    for ci in range(1, FORMULA_COL + 1):
        ws.column_dimensions[get_column_letter(ci)].width = 18
    ws.column_dimensions["C"].width = 34
    ws.column_dimensions["I"].width = 20

    # ---------------- 第三张：纵向合并示例 ----------------
    ws2 = wb.create_sheet("合并示例")
    ws2["A1"] = "部门"
    ws2["B1"] = "姓名"
    ws2.merge_cells("A2:A4")
    ws2["A2"] = "便民服务组"
    ws2["B2"] = "张建国"
    ws2["B3"] = "李秀英"
    ws2["B4"] = "王志强"

    wb.save(OUT)
    postprocess_formula_cache()


def postprocess_formula_cache():
    """
    openpyxl 写公式时不写缓存值，Excel 打开才计算。
    真实的台账（Excel 存过的）一定带 <v>，读取器读的也是这个缓存值。
    这里手工把每行 J 列的缓存值补成 F 列金额（=F*1 的结果），
    让测试文件与"用户真实保存过"的文件一致。
    """
    tmp = OUT + ".tmp"
    with zipfile.ZipFile(OUT, "r") as zin, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == "xl/worksheets/sheet2.xml":
                xml = data.decode("utf-8")
                amounts = {}
                for ri, row in enumerate(LEDGER, start=4):
                    amounts[ri] = row[5]
                def add_v(m):
                    ref, attrs, body = m.group(1), m.group(2), m.group(3)
                    row_no = int(re.match(r"[A-Z]+(\d+)", ref).group(1))
                    val = amounts.get(row_no)
                    if val is None:
                        return m.group(0)
                    v = ("%g" % float(val))
                    # openpyxl 会写成 <f>..</f><v></v>，也可能只写 <f>..</f>
                    return f'<c r="{ref}"{attrs}>{body}<v>{v}</v></c>'
                xml = re.sub(
                    r'<c r="([A-Z]+\d+)"([^>]*)>(<f>[^<]*</f>)(?:<v>[^<]*</v>)?</c>',
                    add_v, xml)
                data = xml.encode("utf-8")
            zout.writestr(item, data)
    shutil.move(tmp, OUT)


if __name__ == "__main__":
    build()
    print("生成", OUT)

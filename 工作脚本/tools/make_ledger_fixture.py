"""
make_ledger_fixture.py —— 生成"模拟台账.xlsx"，用于离线验证核对算法

刻意还原真实台账的样子：
    · 第 1 行是大标题"XX镇 12345 工单台账"，第 2 行是统计周期说明（表头在第 3 行）
    · 列名用的是人工习惯叫法：工单编号 / 来电号码 / 诉求内容 / 承办单位 / 办理状态
    · 电话列存成文本（真实台账里常常是数字，两种都要能读）

并且**故意埋了四类问题**，用来检验核对结果：
    1. 漏录：系统有 GD20241126004，台账没有
    2. 忘删：台账有 GD20241125099（已办结的旧单没删），系统里没有
    3. 忘标注：GD20241126007 系统已办结，台账还写着"处理中"
    4. 忘标注：GD20241126013 系统已办结，台账还写着"已提交"

用法：
    python tools/make_ledger_fixture.py
输出：
    生成产物/示例数据/台账_模拟.xlsx
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config                                  # noqa: E402  (注入 vendor)

import openpyxl                                         # noqa: E402
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side   # noqa: E402

# 与系统页面（tools/make_fixture.py 的 ROWS）对应的台账数据
# 字段：工单号, 电话, 事项, 负责人, 状态
SYSTEM_ROWS = [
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
    ("GD20241126011", "13288889999", "退耕还林补贴发放查询", "褚明辉", "待处理"),
    ("GD20241126012", "13399990000", "养殖场粪污处理投诉", "卫红梅", "办理中"),
    ("GD20241126013", "13411112222", "小学门口交通拥堵", "蒋文斌", "已办结"),
    ("GD20241126014", "13522223333", "危房改造申请材料咨询", "沈秀珍", "处理中"),
    ("GD20241126015", "13633330000", "水库泄洪预警通知咨询", "韩立新", "已提交"),
    ("GD20241126016", "13744441111", "田间机井损坏无法灌溉", "杨振华", "待处理"),
    ("GD20241126017", "13855552222", "村卫生室药品短缺", "朱桂芳", "处理中"),
    ("GD20241126018", "13966663333", "土地流转合同纠纷调解", "秦建军", "办理中"),
]

# 台账 = 系统 - 漏录的 + 忘删的，并改掉两条状态
MISSING_IN_LEDGER = "GD20241126004"          # 系统有、台账无
GHOST_IN_LEDGER = ("GD20241125099", "13800009999", "上月路灯维修（已办结未删除）", "王大力", "已办结")
STATUS_STALE = {"GD20241126007": "处理中", "GD20241126013": "已提交"}


def build(out_path: str | Path) -> Path:
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    headers = ["工单编号", "来电号码", "诉求内容", "承办单位", "办理状态"]
    rows = []
    for oid, phone, subj, owner, status in SYSTEM_ROWS:
        if oid == MISSING_IN_LEDGER:
            continue
        rows.append([oid, phone, subj, owner, STATUS_STALE.get(oid, status)])
    # 插一条"忘删"的旧单，放在最前面，更像真实台账的乱序
    rows.insert(0, list(GHOST_IN_LEDGER))

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "11月台账"

    # 第1行：大标题（跨列合并）
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=5)
    c = ws.cell(row=1, column=1, value="XX镇 12345 便民服务热线工单台账")
    c.font = Font(name="微软雅黑", size=15, bold=True)
    c.alignment = Alignment(horizontal="center", vertical="center")
    ws.row_dimensions[1].height = 30

    # 第2行：说明行（故意带与列名相似的文字，考察表头探测会不会误判）
    ws.merge_cells(start_row=2, start_column=1, end_row=2, end_column=5)
    c = ws.cell(row=2, column=1, value="统计周期：2024-11-01 至 2024-11-30    维护人：志愿者小李")
    c.font = Font(name="微软雅黑", size=9, color="808080")
    c.alignment = Alignment(horizontal="left")

    # 第3行：表头
    thin = Side(style="thin", color="BFBFBF")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    header_fill = PatternFill("solid", fgColor="D9E2F3")
    for ci, h in enumerate(headers, start=1):
        cell = ws.cell(row=3, column=ci, value=h)
        cell.font = Font(name="微软雅黑", size=10, bold=True)
        cell.fill = header_fill
        cell.border = border
        cell.alignment = Alignment(horizontal="center", vertical="center")

    # 数据行
    for ri, row in enumerate(rows, start=4):
        for ci, v in enumerate(row, start=1):
            cell = ws.cell(row=ri, column=ci, value=v)
            cell.font = Font(name="微软雅黑", size=10)
            cell.border = border
            # 电话列留成文本，避免 Excel 显示成科学计数法
            cell.alignment = Alignment(
                horizontal="left" if ci in (1, 3, 4, 5) else "center",
                vertical="center",
                wrap_text=(ci == 3),
            )
            cell.number_format = "@" if ci in (1, 2) else "General"

    widths = [16, 14, 34, 12, 11]
    for i, w in enumerate(widths, start=1):
        ws.column_dimensions[openpyxl.utils.get_column_letter(i)].width = w
    ws.freeze_panes = "A4"

    wb.save(out_path)
    return out_path


if __name__ == "__main__":
    out = config.PROJECT_ROOT / "生成产物" / "示例数据" / "台账_模拟.xlsx"
    p = build(out)
    print(f"已生成模拟台账：{p}")
    print("埋点：漏录 GD20241126004 / 忘删 GD20241125099 / 忘标注 007、013")

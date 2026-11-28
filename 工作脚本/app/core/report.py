"""
report.py —— 把核对结果导出成一份能直接看的文件

设计原则：
    1. **分 sheet**：漏录 / 忘删 / 忘标注 各自一张表。用户处理问题时是按类型
       批量处理的（先把该录的都录了，再删该删的），混在一张表里来回翻很烦。
    2. **每张表第一列就是"台账行号"**，用户拿着报告能直接定位到 Excel 的哪一行。
    3. **不改原台账**。报告是独立新文件，用户自己决定怎么改。
"""

from __future__ import annotations

import csv
import time
from pathlib import Path
from typing import Optional

from .. import config
from ..contracts import (
    DIFF_AMBIGUOUS, DIFF_FIELD_MISMATCH, DIFF_KIND_LABELS,
    DIFF_MISSING_IN_LEDGER, DIFF_MISSING_IN_SYSTEM, DiffItem, ReconcileResult,
)

try:
    import openpyxl
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter
except Exception:                                       # noqa: BLE001
    openpyxl = None

# 纸质台账上贴标签用的颜色（浅色，打印也看得清）
_KIND_STYLE = {
    DIFF_MISSING_IN_LEDGER: ("FFF2CC", "漏录"),
    DIFF_MISSING_IN_SYSTEM: ("DDEBF7", "忘删"),
    DIFF_FIELD_MISMATCH:    ("FCE4D6", "忘标注"),
    DIFF_AMBIGUOUS:         ("EDEDED", "存疑"),
}

_HEADERS = ["台账行号", "工单号", "电话", "事项", "负责人",
            "系统状态", "台账状态", "说明", "建议"]


def _row_of(d: DiffItem) -> list[str]:
    """把一条差异摊平成一行单元格。"""
    s = d.system_order
    l = d.ledger_order
    return [
        str(l.row_index) if l and l.row_index > 0 else "",
        d.order_id,
        (s.phone if s and s.phone else (l.phone if l else "")),
        (s.subject if s and s.subject else (l.subject if l else "")),
        (s.owner if s and s.owner else (l.owner if l else "")),
        s.status if s else "",
        l.status if l else "",
        d.message,
        d.suggestion,
    ]


def default_report_path(result: Optional[ReconcileResult] = None) -> Path:
    stamp = time.strftime("%Y%m%d_%H%M%S")
    return config.REPORT_DIR / f"核对报告_{stamp}.xlsx"


def export_xlsx(result: ReconcileResult, out_path: Optional[str] = None) -> str:
    """导出 xlsx。返回文件绝对路径。"""
    if openpyxl is None:
        raise RuntimeError("缺少 openpyxl 组件，无法导出 Excel 报告，请改用 CSV")

    path = Path(out_path) if out_path else default_report_path(result)
    path.parent.mkdir(parents=True, exist_ok=True)

    wb = openpyxl.Workbook()
    wb.remove(wb.active)

    thin = Side(style="thin", color="D0D0D0")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    # ---- 汇总页 ----
    ws = wb.create_sheet("汇总")
    ws.column_dimensions["A"].width = 26
    ws.column_dimensions["B"].width = 60
    title = ws.cell(row=1, column=1, value="工单核对报告")
    title.font = Font(name="微软雅黑", size=16, bold=True)
    ws.merge_cells("A1:B1")

    s = result.stats
    rows = [
        ("生成时间", result.generated_at or time.strftime("%Y-%m-%d %H:%M:%S")),
        ("台账文件", result.ledger_path or "（未指定）"),
        ("工作表", result.ledger_sheet or "（未指定）"),
        ("系统识别到", f"{s.system_count} 条工单"),
        ("台账里有", f"{s.ledger_count} 条工单"),
        ("成功匹配", f"{s.matched_count} 条"),
        ("—— 漏录（该往台账补）", f"{s.missing_in_ledger} 条"),
        ("—— 忘删（该从台账删）", f"{s.missing_in_system} 条"),
        ("—— 忘删待定（页没翻完，暂不判定）", f"{s.pending_missing_in_system} 条"),
        ("—— 忘标注（该改台账）", f"{s.field_mismatch} 条"),
        ("—— 存疑（需人工确认）", f"{s.ambiguous} 条"),
    ]
    r = 3
    for k, v in rows:
        a = ws.cell(row=r, column=1, value=k)
        a.font = Font(name="微软雅黑", size=10, bold=k.startswith("——"))
        b = ws.cell(row=r, column=2, value=v)
        b.font = Font(name="微软雅黑", size=10)
        b.alignment = Alignment(vertical="center")
        r += 1

    if result.warnings:
        r += 1
        ws.cell(row=r, column=1, value="提示").font = Font(name="微软雅黑", size=10, bold=True)
        r += 1
        for w in result.warnings:
            c = ws.cell(row=r, column=1, value="· " + w)
            c.font = Font(name="微软雅黑", size=9, color="B26B00")
            c.alignment = Alignment(wrap_text=True, vertical="top")
            ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=2)
            ws.row_dimensions[r].height = 30
            r += 1

    # ---- 分类页 ----
    kinds = [
        (DIFF_MISSING_IN_LEDGER, "漏录-该补录"),
        (DIFF_MISSING_IN_SYSTEM, "忘删-该删除"),
        (DIFF_FIELD_MISMATCH, "忘标注-该更新"),
        (DIFF_AMBIGUOUS, "存疑-待确认"),
    ]
    for kind, sheet_name in kinds:
        items = [d for d in result.diffs if d.kind == kind]
        if not items:
            continue
        ws = wb.create_sheet(sheet_name)
        color = _KIND_STYLE.get(kind, ("FFFFFF", kind))[0]

        for ci, h in enumerate(_HEADERS, start=1):
            c = ws.cell(row=1, column=ci, value=h)
            c.font = Font(name="微软雅黑", size=10, bold=True)
            c.fill = PatternFill("solid", fgColor=color)
            c.border = border
            c.alignment = Alignment(horizontal="center", vertical="center")

        for ri, d in enumerate(items, start=2):
            for ci, v in enumerate(_row_of(d), start=1):
                c = ws.cell(row=ri, column=ci, value=v)
                c.font = Font(name="微软雅黑", size=10)
                c.border = border
                c.alignment = Alignment(
                    vertical="center",
                    wrap_text=(ci in (4, 8, 9)),
                    horizontal="left" if ci in (4, 8, 9) else "center",
                )

        widths = [9, 17, 13, 32, 10, 10, 10, 44, 44]
        for i, w in enumerate(widths, start=1):
            ws.column_dimensions[get_column_letter(i)].width = w
        ws.freeze_panes = "A2"
        ws.auto_filter.ref = f"A1:{get_column_letter(len(_HEADERS))}{len(items) + 1}"

    # ---- 识别明细页 ----
    # 核对结果对不对，取决于"屏幕上到底认出了什么"。把识别结果原样列出来，
    # 用户发现有离谱的错行、错字时能立刻判断是重新框选还是手工核，
    # 而不是只能被动相信那几行差异。
    if result.system_orders:
        ws = wb.create_sheet("系统识别明细")
        heads = ["序号", "工单号", "电话", "事项", "负责人", "系统状态"]
        for ci, h in enumerate(heads, start=1):
            c = ws.cell(row=1, column=ci, value=h)
            c.font = Font(name="微软雅黑", size=10, bold=True)
            c.fill = PatternFill("solid", fgColor="EDEDED")
            c.border = border
            c.alignment = Alignment(horizontal="center", vertical="center")
        for ri, o in enumerate(result.system_orders, start=2):
            vals = [ri - 1, o.order_id, o.phone, o.subject, o.owner, o.status]
            for ci, v in enumerate(vals, start=1):
                c = ws.cell(row=ri, column=ci, value=v)
                c.font = Font(name="微软雅黑", size=10)
                c.border = border
                c.alignment = Alignment(
                    vertical="center",
                    wrap_text=(ci == 4),
                    horizontal="left" if ci == 4 else "center",
                )
        for i, w in enumerate([7, 18, 14, 40, 11, 11], start=1):
            ws.column_dimensions[get_column_letter(i)].width = w
        ws.freeze_panes = "A2"
        extra = ws.cell(row=len(result.system_orders) + 3, column=1,
                        value="说明：以上是本次从屏幕识别出的全部工单，用于核对识别是否准确；"
                              "有错行或错字时，建议重新框选后再核一次。")
        extra.font = Font(name="微软雅黑", size=9, color="6B7280")

    if not result.diffs:
        ws = wb.create_sheet("无差异")
        if s.pending_missing_in_system:
            text = (f"本次已识别的 {s.system_count} 条工单与台账比对无差异；"
                    f"但还有 {s.pending_missing_in_system} 条台账工单没在已看过的页面里出现，"
                    f"请翻完所有页后再核对一次。")
            color = "B26B00"
        else:
            text = "✓ 本次核对没有发现差异，系统与台账一致。"
            color = "2E7D32"
        c = ws.cell(row=1, column=1, value=text)
        c.font = Font(name="微软雅黑", size=12, color=color)

    wb.save(path)
    return str(path.resolve())


def export_csv(result: ReconcileResult, out_path: Optional[str] = None) -> str:
    """导出 CSV（给不想开 Excel 或要贴进别的系统用）。UTF-8 BOM 防止 Excel 乱码。"""
    path = Path(out_path) if out_path else (
        config.REPORT_DIR / f"核对报告_{time.strftime('%Y%m%d_%H%M%S')}.csv"
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(["类型"] + _HEADERS)
        for d in result.diffs:
            w.writerow([DIFF_KIND_LABELS.get(d.kind, d.kind)] + _row_of(d))
    return str(path.resolve())


def summary_text(result: ReconcileResult) -> str:
    """
    面板底部那一句话。必须"先给结论，再给数字"——
    用户扫一眼就知道"今天有没有问题、有几处"。
    """
    s = result.stats
    total = len(result.diffs)
    if s.system_count == 0:
        return "没有识别到工单，请重新框选截图区域"

    if total == 0:
        if s.pending_missing_in_system:
            return (f"{s.system_count}条已对完；还有"
                    f"{s.pending_missing_in_system}条台账工单没出现，翻完页再看")
        return f"✓ 对得上：系统 {s.system_count} 条，台账 {s.ledger_count} 条，无差异"

    parts = []
    if s.missing_in_ledger:
        parts.append(f"漏录{s.missing_in_ledger}")
    if s.missing_in_system:
        parts.append(f"忘删{s.missing_in_system}")
    if s.field_mismatch:
        parts.append(f"忘标注{s.field_mismatch}")
    if s.ambiguous:
        parts.append(f"存疑{s.ambiguous}")
    # 紧凑写：底部栏只有一行宽，多一个字就会折行把导出按钮挤歪。
    # "待确认"那几条不放在这里——分类标签和顶部累积条已经写了，
    # 再塞进这一行只会让它换行。
    return f"共 {total} 处：{'  '.join(parts)}"


__all__ = ["export_xlsx", "export_csv", "summary_text", "default_report_path"]

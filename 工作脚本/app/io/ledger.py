"""
ledger.py —— 读取 Excel 台账

现实约束（这才是重点）
----------------------
用户手里的台账是**手工维护的**，不是干净的数据表：
    · 表头不一定在第 1 行（上面常有"XX村工单台账""统计周期：2024年11月"之类的大标题）
    · 列名五花八门（工单号/工单编号/单号/编号；电话/来电号码/联系电话）
    · 有空行、合并单元格、单元格里带前导空格、电话被存成数字
    · 可能有多个 sheet，用户当前用的是哪一个自己也不一定记得

所以读取策略是：
    1. 扫前 12 行，找"命中列别名最多"的那一行当表头
    2. 用同一套别名逻辑（core.normalize.match_alias）匹配列，容忍错字
    3. 空行跳过；把每行 Excel 行号记下来，差异提示里能直接告诉用户"第几行"
    4. **全程只读**：openpyxl 打开时不做任何写入，用户的原文件永远安全
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

from .. import config                                  # 触发 vendor 路径注入
from ..contracts import ColumnMapping, SRC_LEDGER, WorkOrder
from ..core import normalize as nz

try:
    import openpyxl
    from openpyxl.utils.exceptions import InvalidFileException
except Exception:                                       # noqa: BLE001
    openpyxl = None
    InvalidFileException = Exception


class LedgerError(RuntimeError):
    """台账读取失败，message 是给人看的中文提示。"""


@dataclass
class LedgerInfo:
    """一次台账读取的完整结果。"""
    path: str = ""
    sheet: str = ""
    header_row_index: int = -1        # 表头所在的 Excel 行号（1-based）
    columns: dict[str, int] = field(default_factory=dict)   # 逻辑字段 → 列下标(0-based)
    header_texts: dict[str, str] = field(default_factory=dict)  # 逻辑字段 → 原始表头文字
    rows: list[WorkOrder] = field(default_factory=list)
    n_sheets: int = 1
    warnings: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return bool(self.rows) and "order_id" in self.columns

    def to_dict(self) -> dict:
        return {
            "path": self.path,
            "sheet": self.sheet,
            "header_row_index": self.header_row_index,
            "columns": dict(self.columns),
            "header_texts": dict(self.header_texts),
            "n_rows": len(self.rows),
            "n_sheets": self.n_sheets,
            "warnings": list(self.warnings),
        }


# ---------------------------------------------------------------------------
# 单元格取值
# ---------------------------------------------------------------------------
def cell_to_text(value: Any) -> str:
    """
    把单元格值转成干净的字符串。
    · 数字存成的电话/工单号要去掉 ".0"（13812345678.0 → 13812345678）
    · 日期时间统一成 "YYYY-MM-DD HH:MM"
    · 去掉各种空白（含全角空格、不换行空格）
    """
    if value is None:
        return ""
    if isinstance(value, bool):
        return "是" if value else "否"
    if isinstance(value, float):
        if value.is_integer():
            return str(int(value))
        return repr(value)
    if isinstance(value, int):
        return str(value)
    if hasattr(value, "strftime"):
        try:
            if getattr(value, "hour", 0) or getattr(value, "minute", 0):
                return value.strftime("%Y-%m-%d %H:%M")
            return value.strftime("%Y-%m-%d")
        except Exception:                              # noqa: BLE001
            return str(value)
    text = str(value)
    for ch in ("\u00a0", "\u3000", "\t", "\r", "\n"):
        text = text.replace(ch, " ")
    return text.strip()


def list_sheets(path: str) -> list[str]:
    """列出所有 sheet 名。读不了就抛 LedgerError。"""
    p = Path(path)
    if not p.exists():
        raise LedgerError(f"找不到台账文件：{path}")
    if openpyxl is None:
        raise LedgerError("缺少 openpyxl 组件，无法读取 Excel")

    try:
        wb = openpyxl.load_workbook(str(p), read_only=True, data_only=True)
        try:
            return list(wb.sheetnames)
        finally:
            wb.close()
    except InvalidFileException as exc:
        raise LedgerError(f"文件格式不支持（只支持 .xlsx/.xlsm）：{exc}") from exc
    except Exception as exc:                           # noqa: BLE001
        raise LedgerError(f"打开台账失败：{exc}") from exc


# ---------------------------------------------------------------------------
# 表头探测
# ---------------------------------------------------------------------------
def detect_header_row(rows: list[list[str]], mapping: ColumnMapping,
                      scan_limit: int = 12) -> tuple[int, dict[str, int], dict[str, str], list[str]]:
    """
    在前 scan_limit 行里找表头。返回 (行号下标, {逻辑字段:列下标}, {逻辑字段:表头原文}, warnings)。
    命中 2 个及以上字段才算表头（只命中 1 个多半是"注：工单号一经录入不得修改"这种说明文字）。
    """
    warnings: list[str] = []
    best_idx, best_hits, best_texts, best_score = -1, {}, {}, 0

    for i, row in enumerate(rows[:scan_limit]):
        hits: dict[str, int] = {}
        texts: dict[str, str] = {}
        for ci, cell in enumerate(row):
            if not cell:
                continue
            for logical in mapping.logical_fields():
                if logical in hits:
                    continue
                alias = nz.match_alias(cell, mapping.aliases(logical))
                if alias is not None:
                    hits[logical] = ci
                    texts[logical] = cell
                    break
        if len(hits) > best_score:
            best_idx, best_hits, best_texts, best_score = i, hits, texts, len(hits)

    if best_score < 2:
        warnings.append(
            "没能在前 12 行里认出表头（至少需要认出 2 列，比如「工单号」「电话」）。"
            "请确认台账第 1~12 行内有列名。"
        )
        return -1, {}, {}, warnings

    if "order_id" not in best_hits:
        warnings.append("表头里没找到工单号列（工单号/工单编号/单号/编号），无法核对")
    missing = [f for f in mapping.logical_fields() if f not in best_hits]
    if missing and "order_id" in best_hits:
        cn = {"order_id": "工单号", "phone": "电话", "subject": "事项",
              "owner": "负责人", "status": "状态"}
        warnings.append("台账缺少这些列：" + "、".join(cn.get(m, m) for m in missing)
                        + "（缺的列不参与比对）")
    return best_idx, best_hits, best_texts, warnings


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------
def read_ledger(path: str, sheet: Optional[str] = None,
                mapping: Optional[ColumnMapping] = None,
                cfg: Optional[dict] = None) -> LedgerInfo:
    """
    读取台账。只读，不修改原文件。

    参数
        path     .xlsx / .xlsm 绝对路径
        sheet    指定 sheet 名；None 表示用活动表
        mapping  列别名映射（默认用 contracts.ColumnMapping）
    """
    p = Path(path)
    if not p.exists():
        raise LedgerError(f"找不到台账文件：{path}")
    if p.suffix.lower() in (".xls",):
        raise LedgerError(
            "不支持旧版 .xls。请在 Excel 里「另存为」→ Excel 工作簿(.xlsx) 后再选。"
        )
    if openpyxl is None:
        raise LedgerError("缺少 openpyxl 组件，无法读取 Excel")

    mapping = mapping or ColumnMapping()
    cfg = cfg or config.DEFAULTS["ledger"]
    scan_rows = int(cfg.get("header_scan_rows", 12))
    max_rows = int(cfg.get("max_rows", 5000))

    try:
        wb = openpyxl.load_workbook(str(p), read_only=True, data_only=True)
    except Exception as exc:                           # noqa: BLE001
        raise LedgerError(
            f"打开台账失败：{exc}。若文件正被 Excel 打开且加了密码，请先关闭或取消密码。"
        ) from exc

    info = LedgerInfo(path=str(p), n_sheets=len(wb.sheetnames))
    try:
        if sheet and sheet in wb.sheetnames:
            ws = wb[sheet]
        elif sheet:
            info.warnings.append(f"没找到名为「{sheet}」的 sheet，已改用活动表")
            ws = wb[wb.sheetnames[0]]
        else:
            ws = wb[wb.sheetnames[0]]
        info.sheet = ws.title

        raw_rows: list[list[str]] = []
        for i, row in enumerate(ws.iter_rows(values_only=True)):
            if i > max_rows + scan_rows:
                info.warnings.append(f"台账超过 {max_rows} 行，只读取前 {max_rows} 行")
                break
            raw_rows.append([cell_to_text(v) for v in row])

        if len(wb.sheetnames) > 1:
            info.warnings.append(
                f"这份台账有 {len(wb.sheetnames)} 个 sheet，当前读的是「{ws.title}」"
            )
    finally:
        wb.close()

    if not raw_rows:
        raise LedgerError("台账是空的（第一行就没有内容）")

    header_idx, columns, texts, warnings = detect_header_row(raw_rows, mapping, scan_rows)
    info.warnings.extend(warnings)
    info.header_row_index = header_idx + 1
    info.columns = columns
    info.header_texts = texts

    if header_idx < 0 or "order_id" not in columns:
        return info                                     # 没表头就没法核对，交由上层提示

    id_col = columns["order_id"]
    seen: dict[str, int] = {}
    for r_off, row in enumerate(raw_rows[header_idx + 1:]):
        excel_row = header_idx + 2 + r_off             # 1-based 的 Excel 行号
        if not any(cell.strip() for cell in row):
            continue                                   # 空行

        def pick(logical: str) -> str:
            ci = columns.get(logical)
            if ci is None or ci >= len(row):
                return ""
            return row[ci]

        raw_id = pick("order_id")
        order_id = nz.normalize_order_id(raw_id)
        if not order_id:
            continue

        if order_id in seen:
            info.warnings.append(
                f"台账第 {excel_row} 行与第 {seen[order_id]} 行的工单号重复（{raw_id}），"
                f"核对时按两条处理"
            )
        else:
            seen[order_id] = excel_row

        info.rows.append(WorkOrder(
            order_id=order_id,
            phone=pick("phone"),
            subject=pick("subject"),
            owner=pick("owner"),
            status=pick("status"),
            raw={f: pick(f) for f in mapping.logical_fields()},
            source=SRC_LEDGER,
            row_index=excel_row,
            confidence=1.0,
        ))

    if not info.rows:
        info.warnings.append("表头下面没有读到任何工单（工单号列全是空的？）")
    return info


def default_ledger_hint() -> str:
    """给 UI 显示一句"去哪找台账"的提示。"""
    return f"台账一般是 .xlsx 文件，选中后只读取、不会改动原文件。"

"""
extract.py —— 从 GridTable 抽出结构化工单记录

两种路径：
A. 有表头 → 用表头映射拿列号，精确取字段（主路径，confidence 高）
B. 没表头 → 启发式猜列（工单号列最像数字长串、电话列像手机/固话、
   状态列命中已知状态词表、最宽的文本列当事项），confidence 明显降低

无论哪条路径，**抽不出工单号的行一律丢弃**并记 warning —— 因为工单号是核对主键，
没有主键的行进了核对流程只会制造假差异，比漏掉更糟。
"""

from __future__ import annotations

import re
from typing import Optional, Sequence

from ..contracts import (
    ColumnMapping, GridTable, TableRow, WorkOrder, SRC_SYSTEM,
)

# ---------------------------------------------------------------------------
# 形态判断
# ---------------------------------------------------------------------------
_RE_PREFIX_BODY = re.compile(r"^(?P<prefix>[A-Z]{0,8})(?P<body>.+)$")
_RE_PHONE_MOBILE = re.compile(r"^1[3-9]\d{9}$")
_RE_PHONE_LAND = re.compile(r"^0\d{2,3}\d{7,8}$")
_RE_HAS_DIGITS = re.compile(r"\d{4,}")
_RE_TRAILING_NOISE = re.compile(
    r"^(共|总计|合计|当前|第\s*\d+|上一页|下一页|首页|末页|尾页|\d+/\d+|每页|跳至)"
)

# OCR 形近字 → 数字的收敛表（只对"数字主体"生效，不碰字母前缀）
_LEET = str.maketrans({
    "O": "0", "o": "0", "C": "0", "c": "0", "D": "0", "Q": "0", "q": "0",
    "I": "1", "l": "1", "i": "1", "|": "1", "L": "1",
    "B": "8", "S": "5", "s": "5", "Z": "2", "z": "2",
    "G": "6", "g": "9", "T": "7", "A": "4",
})

_KNOWN_STATUS = {
    "处理中", "办理中", "在办", "进行中", "已办结", "办结", "已完成", "完成",
    "已归档", "归档", "待处理", "未处理", "待受理", "待办", "已提交", "已上报",
    "已报送", "提交", "已退回", "退回", "已转办", "转办", "已受理", "受理",
    "催办", "挂起", "已回复", "回复",
}


def _clean(text: str) -> str:
    """去掉首尾空白与常见首尾标点。"""
    return (text or "").strip().strip("|｜、,，;；:：")


def looks_like_order_id(text: str) -> bool:
    """
    判断一个单元格像不像工单号。

    常见形态：GD20241126001 / 20241126001 / GB2024110001 / 12345-2024-0001
    OCR 噪声容忍：数字里混进字母（实测 GD2024112600S）时，先按形近字表还原
    数字主体再判断——否则主键列会被整列判为无效，核对直接失效。
    """
    t = _clean(text).replace(" ", "").replace("-", "").replace("—", "")
    if not t or len(t) < 6 or len(t) > 40:
        return False
    if not _RE_HAS_DIGITS.search(t):
        return False

    m = _RE_PREFIX_BODY.match(t)
    if not m:
        return False
    prefix = m.group("prefix") or ""
    body = (m.group("body") or "").translate(_LEET)
    if not body.isdigit():
        return False
    # 纯数字的工单号至少 8 位（太短的多半是数量、页码、序号）
    if not prefix and len(body) < 8:
        return False
    # 数字必须占主体，避免把 "处理中2024" 这类误认成工单号
    if len(body) / len(t) < 0.5:
        return False
    return True


def looks_like_phone(text: str) -> bool:
    t = re.sub(r"[\s\-()（）+]", "", _clean(text))
    if t.startswith("86"):
        t = t[2:]
    if _RE_PHONE_MOBILE.match(t) or _RE_PHONE_LAND.match(t):
        return True
    digits = re.sub(r"\D", "", t)
    return len(digits) in (7, 8, 11) and digits == t


def looks_like_status(text: str) -> bool:
    t = _clean(text).replace(" ", "")
    if not (1 <= len(t) <= 8):
        return False
    if t in _KNOWN_STATUS:
        return True
    # "已办结(2024-11-26)" 这种带尾巴的
    for s in _KNOWN_STATUS:
        if t.startswith(s):
            return True
    return False


def is_noise_row(row: TableRow) -> bool:
    """页脚/工具栏/分页器这类行要丢掉。"""
    texts = [_clean(c.text) for c in row.cells]
    if not texts:
        return True
    joined = "".join(texts)
    if len(joined) <= 2:
        return True
    first = texts[0]
    if first and _RE_TRAILING_NOISE.match(first):
        return True
    # 整行没有任何数字，且只有一两个格子 —— 基本是标题
    if len(texts) <= 2 and not any(ch.isdigit() for ch in joined):
        return True
    return False


# ---------------------------------------------------------------------------
# 路径 B：无表头时的列猜测
# ---------------------------------------------------------------------------
def _guess_columns(rows: Sequence[TableRow], n_cols: int) -> tuple[dict[str, int], list[str]]:
    """在没有表头的情况下，猜每列是什么。返回 ({逻辑字段: 列号}, warnings)。"""
    warnings: list[str] = []
    if not rows or n_cols <= 0:
        return {}, ["没有数据行，无法推断列含义"]

    samples: dict[int, list[str]] = {i: [] for i in range(n_cols)}
    for r in rows:
        for c in r.cells:
            if 0 <= c.col_index < n_cols:
                t = _clean(c.text)
                if t:
                    samples[c.col_index].append(t)

    guessed: dict[str, int] = {}

    def _rate(idx: int, fn) -> float:
        vals = samples.get(idx) or []
        if not vals:
            return 0.0
        return sum(1 for v in vals if fn(v)) / len(vals)

    # 工单号列：比例最高且过半
    id_scores = {i: _rate(i, looks_like_order_id) for i in samples}
    if id_scores:
        best_id = max(id_scores, key=lambda i: id_scores[i])
        if id_scores[best_id] >= 0.5:
            guessed["order_id"] = best_id
        else:
            warnings.append("没能可靠定位工单号列，核对结果可能不可靠")

    # 电话列
    phone_scores = {i: _rate(i, looks_like_phone) for i in samples if i != guessed.get("order_id")}
    if phone_scores:
        best_ph = max(phone_scores, key=lambda i: phone_scores[i])
        if phone_scores[best_ph] >= 0.5:
            guessed["phone"] = best_ph

    # 状态列
    st_scores = {i: _rate(i, looks_like_status) for i in samples
                 if i not in guessed.values()}
    if st_scores:
        best_st = max(st_scores, key=lambda i: st_scores[i])
        if st_scores[best_st] >= 0.5:
            guessed["status"] = best_st

    # 事项列：剩下里平均文本最长的
    rest = [i for i in samples if i not in guessed.values()]
    if rest:
        def _avg_len(i: int) -> float:
            vals = samples.get(i) or [""]
            return sum(len(v) for v in vals) / len(vals)
        subj = max(rest, key=_avg_len)
        if _avg_len(subj) >= 4:
            guessed["subject"] = subj
            rest.remove(subj)

    # 负责人：剩下里较短的
    rest = [i for i in rest if i not in guessed.values()]
    if rest:
        def _avg_len2(i: int) -> float:
            vals = samples.get(i) or [""]
            return sum(len(v) for v in vals) / len(vals)
        guessed["owner"] = min(rest, key=_avg_len2)

    return guessed, warnings


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------
def extract_orders(grid: GridTable,
                   mapping: Optional[ColumnMapping] = None,
                   source: str = SRC_SYSTEM) -> tuple[list[WorkOrder], list[str]]:
    """
    GridTable → list[WorkOrder]。
    返回 (工单列表, warnings)。不抛异常。
    """
    mapping = mapping or ColumnMapping()
    warnings: list[str] = list(grid.warnings)
    orders: list[WorkOrder] = []

    if not grid.rows:
        warnings.append("表格里没有数据行")
        return orders, warnings

    rows = [r for r in grid.rows if not is_noise_row(r)]
    dropped_noise = len(grid.rows) - len(rows)
    if dropped_noise > 0:
        warnings.append(f"已过滤 {dropped_noise} 行页面噪声（标题/分页/页脚）")

    if not rows:
        warnings.append("过滤噪声后没有剩余数据行")
        return orders, warnings

    n_cols = len(grid.col_centers) or (max(
        (c.col_index for r in rows for c in r.cells), default=-1) + 1)

    # --- 决定用哪套列映射 ---
    col_map: dict[str, int] = {}
    used_header = False
    header_hits: dict[str, int] = {}
    if grid.header_row is not None:
        # 从表头文本重新算一次映射，避免调用方漏传
        from .layout import score_header_row  # 局部导入避免循环依赖
        _score, header_hits = score_header_row(grid.header_row, mapping)
    if header_hits:
        col_map = dict(header_hits)
        used_header = True
    else:
        col_map, guess_warnings = _guess_columns(rows, n_cols)
        warnings.extend(guess_warnings)

    if "order_id" not in col_map:
        warnings.append("无法确定工单号所在列，本次识别结果不可用于核对")
        return orders, warnings

    id_col = col_map["order_id"]
    row_conf = 1.0 if used_header else 0.7

    for idx, r in enumerate(rows):
        id_cell = r.cell_at(id_col)
        if id_cell is None:
            continue
        order_id = _clean(id_cell.text)
        if not looks_like_order_id(order_id):
            # 表头重复行、合计行、或者识别错的行，跳过
            continue

        raw: dict[str, str] = {}
        for c in r.cells:
            key = f"col{c.col_index}"
            raw[key] = _clean(c.text)

        def _get(logical: str) -> str:
            ci = col_map.get(logical)
            if ci is None:
                return ""
            cell = r.cell_at(ci)
            return _clean(cell.text) if cell else ""

        wo = WorkOrder(
            order_id=order_id,
            phone=_get("phone"),
            subject=_get("subject"),
            owner=_get("owner"),
            status=_get("status"),
            raw=raw,
            source=source,
            row_index=idx,
            confidence=row_conf,
        )
        wo.extras["used_header"] = used_header
        wo.extras["col_map"] = dict(col_map)
        orders.append(wo)

    if not orders:
        warnings.append("没有一行能抽出有效工单号，请检查框选区域是否包含工单号列")
    elif len(orders) < len(rows) * 0.6:
        warnings.append(
            f"只从 {len(rows)} 行里抽出 {len(orders)} 条工单，"
            f"可能有列被切错，建议重新框选"
        )
    return orders, warnings


__all__ = [
    "extract_orders", "looks_like_order_id", "looks_like_phone",
    "looks_like_status", "is_noise_row",
]

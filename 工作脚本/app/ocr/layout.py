"""
layout.py —— 版面重建：把 OCR 散落的文字块还原成二维表格

这是整个识别链路最"脏"的一环。OCR 只给「一行文字 + 每个词的包围盒」，
而一条视觉上的表格行，往往被拆成好几个 OcrLine；表格的列关系也完全没有。

所以我们自己重建：
    步骤1  收集全部 Word，按 y 聚类成「视觉行」
    步骤2  在每行内按 x 间隙切「单元格」
    步骤3  全局按 x 聚类出「列」，给每个单元格打上列号
    步骤4  找表头行（命中列别名最多者）
    步骤5  产出 GridTable

设计取舍：
    - 宁可少认一列，也不要把两列粘一起（粘一起会导致工单号错位，后果严重）
    - 任何一步信息不足都不抛异常，而是降低 confidence + 写 warning
    - 所有阈值来自 config.layout，方便调参
"""

from __future__ import annotations

import statistics
from typing import Iterable, Optional, Sequence

from .. import config
from ..contracts import (
    OcrLine, OcrResult, Word, TableCell, TableRow, GridTable, ColumnMapping,
)


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------
def _median(values: Sequence[float], default: float = 0.0) -> float:
    vals = [v for v in values if v > 0]
    return statistics.median(vals) if vals else default


def collect_words(ocr: OcrResult) -> list[Word]:
    """把所有 line 的 word 摊平，过滤掉空的/无效的。"""
    out: list[Word] = []
    for line in ocr.lines:
        for w in line.words:
            t = (w.text or "").strip()
            if not t:
                continue
            if w.w <= 0 or w.h <= 0:
                continue
            out.append(Word(text=t, x=w.x, y=w.y, w=w.w, h=w.h))
    return out


# ---------------------------------------------------------------------------
# 步骤1：y 聚类成视觉行
# ---------------------------------------------------------------------------
def merge_into_rows(words: Sequence[Word], row_ratio: float = 0.6) -> list[list[Word]]:
    """
    把词按垂直位置聚成视觉行。
    使用「中心点落在当前行带内」的贪心策略，行带随行内文字高度自适应。
    """
    if not words:
        return []

    sorted_words = sorted(words, key=lambda w: (w.cy, w.x))
    rows: list[list[Word]] = []
    cur: list[Word] = []
    cur_center = 0.0
    cur_h = 0.0

    for w in sorted_words:
        if not cur:
            cur = [w]
            cur_center = w.cy
            cur_h = w.h
            continue

        tol = max(cur_h, w.h) * row_ratio
        # 用当前行中心（而非均值漂移过大的值）判断
        if abs(w.cy - cur_center) <= tol:
            cur.append(w)
            cur_h = max(cur_h, w.h)
            # 温和更新中心，避免被长行带偏
            cur_center = sum(x.cy for x in cur) / len(cur)
        else:
            rows.append(cur)
            cur = [w]
            cur_center = w.cy
            cur_h = w.h

    if cur:
        rows.append(cur)

    for r in rows:
        r.sort(key=lambda w: w.x)
    return rows


# ---------------------------------------------------------------------------
# 步骤2：行内切单元格
# ---------------------------------------------------------------------------
def split_cells(row_words: Sequence[Word], gap_ratio: float = 1.2) -> list[list[Word]]:
    """
    在一个视觉行内，按水平间隙切成单元格。
    阈值取「字高中位数 × gap_ratio」——因为中文单字宽度通常接近字高。
    """
    if not row_words:
        return []

    h_med = _median([w.h for w in row_words], default=12.0)
    gap_thresh = max(4.0, h_med * gap_ratio)

    cells: list[list[Word]] = []
    cur: list[Word] = [row_words[0]]

    for prev, w in zip(row_words, row_words[1:]):
        gap = w.x - prev.x2
        # 间隙明显，或者垂直位置差异大（跨了上下标）→ 另起一格
        if gap > gap_thresh or abs(w.cy - _row_cy(cur)) > h_med * 0.8:
            cells.append(cur)
            cur = [w]
        else:
            cur.append(w)
    cells.append(cur)
    return cells


def _row_cy(words: Sequence[Word]) -> float:
    return sum(w.cy for w in words) / len(words) if words else 0.0


def _join_cell_text(words: Sequence[Word]) -> str:
    """
    拼接单元格文本。
    OCR 常把中文按字切开，直接 join 会得到正确结果；
    但如果两个词之间有明显空格（英文单词间隔），要补回空格。
    """
    if not words:
        return ""
    parts: list[str] = []
    for i, w in enumerate(words):
        if i > 0:
            prev = words[i - 1]
            gap = w.x - prev.x2
            h = max(prev.h, w.h, 1.0)
            # 词间隙超过 0.45 字高 → 认为原文有空格
            if gap > h * 0.45 and not (
                prev.text[-1:].isascii() and w.text[:1].isascii() is False
            ):
                # 两侧都是 ASCII 时补空格更符合原意
                if prev.text[-1:].isascii() or w.text[:1].isascii():
                    parts.append(" ")
        parts.append(w.text)
    return "".join(parts).strip()


# ---------------------------------------------------------------------------
# 步骤3：全局列聚类
# ---------------------------------------------------------------------------
def _h_overlap_ratio(a: TableCell, b: TableCell) -> float:
    """两个单元格水平方向的重叠比例（相对较窄者）。"""
    ov = min(a.x + a.w, b.x + b.w) - max(a.x, b.x)
    if ov <= 0:
        return 0.0
    return ov / max(1.0, min(a.w, b.w))


def _mode_int(values: Sequence[int]) -> int:
    """出现次数最多的值（并列时取较大者，避免把偶发的合并行当骨架）。"""
    if not values:
        return 0
    freq: dict[int, int] = {}
    for v in values:
        freq[v] = freq.get(v, 0) + 1
    return max(freq.items(), key=lambda kv: (kv[1], kv[0]))[0]


def _anchor_columns(cells: Sequence[TableCell],
                    tol: float,
                    overlap_thresh: float = 0.6) -> list[list[float]]:
    """
    把"对齐良好"的一组单元格聚成列，返回 [[left, right, center], ...]。

    判定同列的条件（满足其一即可）：
      - 左边界相差 <= tol（左对齐，中文表格最常见）
      - 与簇首的水平重叠率 >= overlap_thresh（右对齐的数字列 / 宽度差异大时兜底）

    注意：这里只对**骨架行**的单元格做聚类，因为它们本来就对齐良好；
    绝不能让噪声行（顶部标签栏、页脚）参与，否则会像早先版本那样
    把 x=24~330 的零散单元格通过"传递性重叠"串成一整列。
    """
    ordered = sorted(cells, key=lambda c: (c.x, -c.w))
    clusters: list[list[TableCell]] = []

    for c in ordered:
        target: Optional[list[TableCell]] = None
        for cl in clusters:
            rep = cl[0]
            if abs(c.x - rep.x) <= tol or _h_overlap_ratio(c, rep) >= overlap_thresh:
                target = cl
                break
        if target is None:
            clusters.append([c])
        else:
            target.append(c)

    out: list[list[float]] = []
    for cl in clusters:
        left = statistics.median([c.x for c in cl])
        right = statistics.median([c.x + c.w for c in cl])
        if right - left < 2.0:
            right = left + 2.0
        out.append([left, right, (left + right) / 2.0])
    out.sort(key=lambda t: t[2])
    return out


def _best_column(cell: TableCell, cols: Sequence[Sequence[float]]) -> int:
    """返回与 cell 水平重叠最多的列号；都不重叠返回 -1。只做归属，不做宽度容忍。"""
    best_i, best_ov = -1, 0.0
    for i, col in enumerate(cols):
        ov = min(cell.x + cell.w, col[1]) - max(cell.x, col[0])
        if ov > best_ov:
            best_i, best_ov = i, ov
    if best_ov <= 0:
        return -1
    # 重叠太少的（比如一个宽标题压在列边界上）宁可不归列，交给上层丢弃
    return best_i if best_ov >= min(cell.w, 8.0) * 0.3 else -1


def build_columns(cell_rows: Sequence[tuple[float, list[TableCell]]],
                  support_ratio: float = 0.35) -> list[tuple[float, float, float]]:
    """
    从"行 × 单元格"结构里推断列骨架。这是版面重建最关键的一步。

    算法（骨架法）：
      1. 统计每行的单元格数，取**众数**作为"标准行形态"。
         真实表格里绝大多数数据行是同一形态；标题栏(2格)、状态标签栏(5格)、
         页脚(2~3格) 数量都少于数据行，自然被排除在骨架之外。
      2. 只用这些标准行的单元格聚类 → 初始列。
      3. 迭代 2 轮：按最大重叠重新归属并取中位数修正边界（对齐漂移收敛）。
      4. 支撑度过滤：某列若只在极少数行里出现（< support_ratio），
         说明它是某行被切碎产生的伪列，丢掉。

    这样得到的列对"表头被切碎""某行多切一格"这类 OCR 抖动是稳定的。
    """
    if not cell_rows:
        return []

    counts = [len(cs) for _y, cs in cell_rows if len(cs) >= 2]
    if not counts:
        return []

    mode_n = _mode_int(counts)
    skeleton: list[TableCell] = []
    for _y, cs in cell_rows:
        if len(cs) == mode_n:
            skeleton.extend(cs)
    if not skeleton:                             # 兜底：全部单元格参与
        skeleton = [c for _y, cs in cell_rows for c in cs]

    heights = [c.h for c in skeleton if c.h > 0] or [12.0]
    tol = max(6.0, statistics.median(heights) * 0.8)

    cols = _anchor_columns(skeleton, tol=tol)
    if not cols:
        return []

    # 迭代精化：重新归属 → 中位数修正边界
    for _ in range(2):
        buckets: list[list[TableCell]] = [[] for _ in cols]
        for c in skeleton:
            i = _best_column(c, cols)
            if i >= 0:
                buckets[i].append(c)
        refined: list[list[float]] = []
        for mem in buckets:
            if not mem:
                continue
            left = statistics.median([c.x for c in mem])
            right = statistics.median([c.x + c.w for c in mem])
            if right - left < 2.0:
                right = left + 2.0
            refined.append([left, right, (left + right) / 2.0])
        refined.sort(key=lambda t: t[2])
        if len(refined) != len(cols):
            break                                # 出现合并/裂变，停止迭代，保留上一轮
        cols = refined

    # 支撑度过滤：统计每个列被多少"不同行"命中
    n_rows = max(1, len(cell_rows))
    min_support = 1 if n_rows <= 2 else max(2, int(round(n_rows * support_ratio)))
    hits = [0] * len(cols)
    for _y, cs in cell_rows:
        seen: set[int] = set()
        for c in cs:
            i = _best_column(c, cols)
            if i >= 0:
                seen.add(i)
        for i in seen:
            hits[i] += 1

    kept = [cols[i] for i in range(len(cols)) if hits[i] >= min_support]
    return [(float(l), float(r), float(c)) for l, r, c in kept]


def cluster_columns(cells: Sequence[TableCell],
                    merge_ratio: float = 1.2,
                    overlap_thresh: float = 0.55,
                    support_ratio: float = 0.35) -> list[tuple[float, float, float]]:
    """
    兼容入口：只给一堆单元格时，先按 y 粗略分组成行，再走 build_columns。
    正式流程（build_grid）应直接调 build_columns，那里已经有准确的行划分。
    """
    if not cells:
        return []
    rows: list[tuple[float, list[TableCell]]] = []
    for c in sorted(cells, key=lambda c: c.cy):
        if rows and abs(c.cy - rows[-1][0]) <= max(6.0, c.h * 0.6):
            rows[-1][1].append(c)
        else:
            rows.append((c.cy, [c]))
    for _y, cs in rows:
        cs.sort(key=lambda c: c.x)
    return build_columns(rows, support_ratio=support_ratio)


def _assign_column(cell: TableCell, cols: Sequence[tuple[float, float, float]]) -> int:
    """
    给单元格分配列号。优先用"重叠最多"的列；没有重叠就取最近列中心。
    """
    if not cols:
        return -1

    best_idx, best_overlap = -1, 0.0
    for i, (left, right, _center) in enumerate(cols):
        ov = min(cell.x + cell.w, right) - max(cell.x, left)
        if ov > best_overlap:
            best_idx, best_overlap = i, ov
    if best_overlap > 0:
        return best_idx

    # 无重叠：只有当离最近列中心足够近才认领，否则丢弃（避免把标题字塞进列里）
    dists = [(abs(cell.cx - c), i) for i, (_l, _r, c) in enumerate(cols)]
    d, idx = min(dists)
    span = max(1.0, cols[idx][1] - cols[idx][0])
    return idx if d <= span * 0.9 + _median([cell.w], default=10.0) else -1


# ---------------------------------------------------------------------------
# 步骤4：表头探测
# ---------------------------------------------------------------------------
def _normalize_for_match(text: str) -> str:
    """表头比较用：去空白、去标点、转小写。"""
    return "".join(
        ch for ch in (text or "").lower()
        if not ch.isspace() and ch not in "：:*()（）[]【】<>《》\"'`~!@#$%^&_-+=|\\/,.?;"
    )


def _match_alias(text: str, aliases: Iterable[str]) -> Optional[str]:
    """表头别名匹配。实现已统一到 core.normalize.match_alias，台账侧复用同一份逻辑。"""
    from ..core.normalize import match_alias
    return match_alias(text, aliases)


def score_header_row(row: TableRow, mapping: ColumnMapping) -> tuple[int, dict[str, int]]:
    """
    给一行打"像不像表头"的分。返回 (命中数, {逻辑字段: 列号})。
    命中数越高越像表头。
    """
    hits: dict[str, int] = {}
    if not row.cells:
        return 0, hits
    for cell in row.cells:
        for logical in mapping.logical_fields():
            if logical in hits:
                continue
            alias = _match_alias(cell.text, mapping.aliases(logical))
            if alias is not None:
                hits[logical] = cell.col_index
                break
    return len(hits), hits


def detect_header(rows: Sequence[TableRow],
                  mapping: ColumnMapping,
                  scan_limit: int = 6) -> tuple[Optional[TableRow], dict[str, int], list[str]]:
    """
    在前 scan_limit 行里找表头。
    返回 (表头行或None, {逻辑字段: 列号}, warnings)。
    """
    warnings: list[str] = []
    best_row: Optional[TableRow] = None
    best_hits: dict[str, int] = {}
    best_score = 0

    for row in list(rows)[:scan_limit]:
        score, hits = score_header_row(row, mapping)
        # 至少命中 2 个字段才算候选，单命中容易误判
        if score > best_score and score >= 2:
            best_score, best_row, best_hits = score, row, hits

    if best_row is None:
        warnings.append("没有识别到表头行，将按坐标位置推断各列含义")
        return None, {}, warnings

    missing = [f for f in mapping.logical_fields() if f not in best_hits]
    if missing:
        cn = {"order_id": "工单号", "phone": "电话", "subject": "事项",
              "owner": "负责人", "status": "状态"}
        warnings.append("表头缺少字段：" + "、".join(cn.get(m, m) for m in missing))
    if "order_id" not in best_hits:
        warnings.append("表头里没找到工单号列，核对结果可能不可靠")

    return best_row, best_hits, warnings


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------
def build_grid(ocr: OcrResult,
               mapping: Optional[ColumnMapping] = None,
               layout_cfg: Optional[dict] = None) -> GridTable:
    """
    OcrResult → GridTable。
    不抛异常；质量不足的信息放在 confidence 和 warnings 里。
    """
    cfg = dict(config.DEFAULTS["layout"])
    if layout_cfg:
        cfg.update(layout_cfg)
    mapping = mapping or ColumnMapping()

    warnings: list[str] = list(ocr.warnings)
    grid = GridTable(warnings=warnings)

    words = collect_words(ocr)
    if not words:
        grid.confidence = 0.0
        warnings.append("没有可用的文字块，无法重建表格")
        return grid

    # --- 步骤1 行 ---
    raw_rows = merge_into_rows(words, row_ratio=float(cfg["row_cluster_ratio"]))
    if not raw_rows:
        grid.confidence = 0.0
        return grid

    # --- 步骤2 行内切格 ---
    cell_rows: list[tuple[float, list[TableCell]]] = []
    for rw in raw_rows:
        groups = split_cells(rw, gap_ratio=float(cfg["col_cluster_ratio"]))
        cells = []
        for g in groups:
            text = _join_cell_text(g)
            if not text:
                continue
            x0 = min(w.x for w in g)
            y0 = min(w.y for w in g)
            x1 = max(w.x2 for w in g)
            y1 = max(w.y2 for w in g)
            cells.append(TableCell(text=text, x=x0, y=y0, w=x1 - x0, h=y1 - y0))
        if cells:
            cells.sort(key=lambda c: c.x)
            cell_rows.append((_row_cy(rw), cells))

    if not cell_rows:
        grid.confidence = 0.0
        warnings.append("文字块无法组成有效的表格单元格")
        return grid

    # --- 步骤3 全局列 ---
    # 注意：必须把"行划分"一起传进去。早先只传扁平单元格列表，导致顶部状态
    # 标签栏（全部/待处理/处理中）也被当作表格行参与聚类，把 6 列拆成了 8 列。
    cols = build_columns(cell_rows)
    if not cols:
        grid.confidence = 0.0
        return grid

    grid.col_bounds = [(l, r) for l, r, _c in cols]
    grid.col_centers = [c for _l, _r, c in cols]

    rows: list[TableRow] = []
    for y, cells in cell_rows:
        for c in cells:
            c.col_index = _assign_column(c, cols)
        kept = [c for c in cells if c.col_index >= 0]
        if not kept:
            continue
        kept.sort(key=lambda c: c.col_index)
        # 同一列出现多个单元格 → 文本合并，保留第一个的位置
        merged: list[TableCell] = []
        by_col: dict[int, TableCell] = {}
        for c in kept:
            if c.col_index in by_col:
                base = by_col[c.col_index]
                base.text = (base.text + " " + c.text).strip()
                base.w = max(base.x + base.w, c.x + c.w) - base.x
            else:
                by_col[c.col_index] = c
                merged.append(c)
        merged.sort(key=lambda c: c.col_index)
        rows.append(TableRow(y=y, cells=merged))

    if not rows:
        grid.confidence = 0.0
        warnings.append("所有单元格都无法归入任何列")
        return grid

    # --- 步骤3.5 丢弃空列 ---
    # 分条拼接、切格抖动偶尔会造出一个"只在个别行有内容"的伪列（表现为
    # 表头多一个空串）。这种列没有语义，留着会把后续表头映射挤歪。
    content_rows = [0] * len(cols)
    for r in rows:
        for c in r.cells:
            if c.text.strip():
                content_rows[c.col_index] += 1
    min_content = max(2, int(len(rows) * 0.15))
    keep = [i for i in range(len(cols)) if content_rows[i] >= min_content]
    if 2 <= len(keep) < len(cols):
        remap = {old: new for new, old in enumerate(keep)}
        new_rows: list[TableRow] = []
        for r in rows:
            cs = [c for c in r.cells if c.col_index in remap]
            if not cs:
                continue
            for c in cs:
                c.col_index = remap[c.col_index]
            cs.sort(key=lambda c: c.col_index)
            new_rows.append(TableRow(y=r.y, cells=cs))
        dropped = len(cols) - len(keep)
        if dropped:
            warnings.append(f"已丢弃 {dropped} 个空列（内容过少，疑似切分抖动）")
        rows = new_rows
        cols = [cols[i] for i in keep]
        grid.col_bounds = [(l, r) for l, r, _c in cols]
        grid.col_centers = [c for _l, _r, c in cols]

    # --- 步骤4 表头 ---
    header_row, header_hits, hdr_warnings = detect_header(rows, mapping)
    warnings.extend(hdr_warnings)
    grid.header_row = header_row

    if header_row is not None:
        grid.headers = [
            (header_row.cell_at(i).text if header_row.cell_at(i) else "")
            for i in range(len(cols))
        ]
        data_rows = [r for r in rows if r is not header_row and r.y > header_row.y]
        # 表头上方的行（通常是页面标题/工具栏）直接丢弃
    else:
        grid.headers = []
        data_rows = list(rows)

    grid.rows = data_rows

    # --- 步骤5 置信度 ---
    grid.confidence = _estimate_confidence(grid, header_hits, len(cols))
    if grid.confidence < 0.35:
        warnings.append(
            "表格识别置信度偏低，建议只框选工单列表区域（含表头）重新识别"
        )
    return grid


def _estimate_confidence(grid: GridTable, header_hits: dict[str, int],
                         n_cols: int) -> float:
    """给版面重建结果一个 0~1 的自评。"""
    score = 0.0
    if grid.header_row is not None:
        score += 0.45 * min(1.0, len(header_hits) / 4.0)
        score += 0.10
    if n_cols >= 3:
        score += 0.20
    elif n_cols == 2:
        score += 0.10

    rows = grid.rows
    if rows:
        # 每行平均有几个格子（越接近列数说明切得越干净）
        fill = sum(len(r.cells) for r in rows) / (len(rows) * max(1, n_cols))
        score += 0.25 * min(1.0, fill)
        # 列数一致性：各行格子数的稳定程度
        counts = [len(r.cells) for r in rows]
        if len(counts) > 1:
            stable = 1.0 - min(1.0, statistics.pstdev(counts) / max(1.0, statistics.mean(counts)))
            score += 0.10 * stable
    return round(min(1.0, max(0.0, score)), 3)


__all__ = [
    "collect_words", "merge_into_rows", "split_cells", "cluster_columns",
    "detect_header", "score_header_row", "build_grid",
]

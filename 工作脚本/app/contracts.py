"""
contracts.py —— 全项目唯一数据契约（Data Contract）

本文件是 ocr / core / io / ui 四个模块之间**唯一**允许的通信格式。
任何模块改动字段名或语义，必须同步更新本文件与 ARCHITECTURE.md，
并在 作品集/Eval_Log.md 记录一次变更。

设计原则
--------
1. 只依赖标准库（dataclasses / typing），不引入第三方。
2. 所有坐标为**图片像素坐标**，原点在左上角，x 向右、y 向下。
3. 所有跨模块传递的"原始识别文本"保持原样，归一化只发生在 core.normalize。
   这样排查问题时永远能回看到 OCR 到底看见了什么。
4. 任何"不确定"都用 confidence(0~1) 或 warnings 显式表达，绝不静默猜测。
"""

from __future__ import annotations

from dataclasses import dataclass, field, asdict
from typing import Any, Optional

# ---------------------------------------------------------------------------
# 版本号：契约变更时递增，方便 Eval_Log 追踪
# ---------------------------------------------------------------------------
CONTRACT_VERSION = "1.1.0"   # 1.1.0：ReconcileStats 增加 pending_missing_in_system

# ---------------------------------------------------------------------------
# 差异类型常量（core 产出、ui 展示、报告导出的统一枚举）
# ---------------------------------------------------------------------------
DIFF_MISSING_IN_LEDGER = "missing_in_ledger"      # 系统有、台账没有 —— 漏录
DIFF_MISSING_IN_SYSTEM = "missing_in_system"      # 台账有、系统没有 —— 该删没删
DIFF_FIELD_MISMATCH = "field_mismatch"            # 两边都有，但字段不一致 —— 没标注
DIFF_AMBIGUOUS = "ambiguous"                      # 疑似同一条但无法确证，需人工判断

DIFF_KIND_LABELS = {
    DIFF_MISSING_IN_LEDGER: "漏录（系统有、台账无）",
    DIFF_MISSING_IN_SYSTEM: "忘删（台账有、系统无）",
    DIFF_FIELD_MISMATCH: "忘标注（字段不一致）",
    DIFF_AMBIGUOUS: "存疑（需人工确认）",
}

# 记录来源常量
SRC_SYSTEM = "system"   # 来自屏幕上的业务系统
SRC_LEDGER = "ledger"   # 来自本机 Excel 台账


# ---------------------------------------------------------------------------
# 第一层：OCR 原始输出
# ---------------------------------------------------------------------------
@dataclass
class Word:
    """一个被 OCR 识别出来的词/字块及其包围盒。"""
    text: str
    x: float          # 包围盒左上角 x
    y: float          # 包围盒左上角 y
    w: float          # 宽
    h: float          # 高

    @property
    def x2(self) -> float:
        return self.x + self.w

    @property
    def y2(self) -> float:
        return self.y + self.h

    @property
    def cx(self) -> float:
        return self.x + self.w / 2.0

    @property
    def cy(self) -> float:
        return self.y + self.h / 2.0

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class OcrLine:
    """OCR 引擎输出的一个"行"。注意：它不等于表格的一行，只是同一水平线上的文本块。"""
    text: str
    words: list[Word] = field(default_factory=list)

    @property
    def x0(self) -> float:
        return min((w.x for w in self.words), default=0.0)

    @property
    def x1(self) -> float:
        return max((w.x2 for w in self.words), default=0.0)

    @property
    def y0(self) -> float:
        return min((w.y for w in self.words), default=0.0)

    @property
    def y1(self) -> float:
        return max((w.y2 for w in self.words), default=0.0)

    @property
    def cy(self) -> float:
        """行的垂直中心，用于按 y 聚类。"""
        return (self.y0 + self.y1) / 2.0

    @property
    def h(self) -> float:
        return max((w.h for w in self.words), default=0.0)

    def to_dict(self) -> dict:
        return {"text": self.text, "words": [w.to_dict() for w in self.words]}


@dataclass
class OcrResult:
    """一次屏幕识别任务的完整结果。"""
    lines: list[OcrLine] = field(default_factory=list)
    image_width: int = 0
    image_height: int = 0
    elapsed_ms: float = 0.0
    source: str = ""            # 截图文件路径或 "live"
    engine: str = ""            # 例如 "Windows.Media.Ocr/zh-Hans-CN"
    warnings: list[str] = field(default_factory=list)

    @property
    def is_empty(self) -> bool:
        return not any(line.text.strip() for line in self.lines)

    def flat_text(self) -> str:
        return "\n".join(line.text for line in self.lines)

    def to_dict(self) -> dict:
        return {
            "lines": [l.to_dict() for l in self.lines],
            "image_width": self.image_width,
            "image_height": self.image_height,
            "elapsed_ms": self.elapsed_ms,
            "source": self.source,
            "engine": self.engine,
            "warnings": list(self.warnings),
        }

    @staticmethod
    def from_dict(d: dict) -> "OcrResult":
        lines = []
        for ld in d.get("lines", []):
            words = [Word(**wd) for wd in ld.get("words", [])]
            lines.append(OcrLine(text=ld.get("text", ""), words=words))
        return OcrResult(
            lines=lines,
            image_width=d.get("image_width", 0),
            image_height=d.get("image_height", 0),
            elapsed_ms=d.get("elapsed_ms", 0.0),
            source=d.get("source", ""),
            engine=d.get("engine", ""),
            warnings=list(d.get("warnings", [])),
        )


# ---------------------------------------------------------------------------
# 第二层：版面重建后的表格（把散落的文本块还原成"行 × 列"）
# ---------------------------------------------------------------------------
@dataclass
class TableCell:
    """表格中一个单元格。"""
    text: str
    x: float
    y: float
    w: float
    h: float
    col_index: int = -1     # 归属的列序号，-1 表示未能归属

    @property
    def cx(self) -> float:
        return self.x + self.w / 2.0

    @property
    def cy(self) -> float:
        return self.y + self.h / 2.0

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class TableRow:
    """版面上的一个视觉行（由若干 y 相近的 OcrLine 合并而成）。"""
    y: float                       # 行中心 y
    cells: list[TableCell] = field(default_factory=list)

    @property
    def text(self) -> str:
        return " | ".join(c.text for c in self.cells)

    def cell_at(self, col_index: int) -> Optional[TableCell]:
        for c in self.cells:
            if c.col_index == col_index:
                return c
        return None

    def to_dict(self) -> dict:
        return {"y": self.y, "cells": [c.to_dict() for c in self.cells]}


@dataclass
class GridTable:
    """
    版面重建结果：一个 grid。headers 可能为空（没识别到表头时）。
    rows **不含**表头行。
    """
    headers: list[str] = field(default_factory=list)
    col_centers: list[float] = field(default_factory=list)   # 每列的中心 x
    col_bounds: list[tuple[float, float]] = field(default_factory=list)  # 每列左右边界
    rows: list[TableRow] = field(default_factory=list)
    header_row: Optional[TableRow] = None
    confidence: float = 0.0        # 0~1，版面重建的自评置信度
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "headers": list(self.headers),
            "col_centers": list(self.col_centers),
            "col_bounds": [list(b) for b in self.col_bounds],
            "rows": [r.to_dict() for r in self.rows],
            "header_row": self.header_row.to_dict() if self.header_row else None,
            "confidence": self.confidence,
            "warnings": list(self.warnings),
        }


# ---------------------------------------------------------------------------
# 第三层：归一化后的工单记录
# ---------------------------------------------------------------------------
@dataclass
class WorkOrder:
    """
    一条工单。台账和系统都用这个结构，靠 source 区分。
    order_id 必须是**归一化后**的主键（由 core.normalize.normalize_order_id 生成）。
    """
    order_id: str
    phone: str = ""
    subject: str = ""
    owner: str = ""
    status: str = ""
    raw: dict[str, str] = field(default_factory=dict)   # 原始未归一化的字段名→值
    source: str = SRC_SYSTEM
    row_index: int = -1        # 在来源中的物理行号（Excel 行号 / 屏幕行序）
    extras: dict[str, Any] = field(default_factory=dict)
    confidence: float = 1.0    # 该条记录本身的可靠度（OCR 来的会 <1）

    def to_dict(self) -> dict:
        return asdict(self)

    def field(self, name: str) -> str:
        return getattr(self, name, "") or ""


# ---------------------------------------------------------------------------
# 第四层：核对差异
# ---------------------------------------------------------------------------
@dataclass
class FieldDelta:
    """单个字段的差异明细。"""
    name: str
    system_value: str
    ledger_value: str
    similarity: float = 0.0    # 0~1

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class DiffItem:
    """一条核对差异。这是 UI 列表和报告导出的最小单位。"""
    kind: str                                   # DIFF_* 常量
    order_id: str = ""
    message: str = ""
    fields: list[FieldDelta] = field(default_factory=list)
    system_order: Optional[WorkOrder] = None
    ledger_order: Optional[WorkOrder] = None
    confidence: float = 1.0
    suggestion: str = ""                        # 给用户的可执行建议

    @property
    def kind_label(self) -> str:
        return DIFF_KIND_LABELS.get(self.kind, self.kind)

    def to_dict(self) -> dict:
        return {
            "kind": self.kind,
            "kind_label": self.kind_label,
            "order_id": self.order_id,
            "message": self.message,
            "fields": [f.to_dict() for f in self.fields],
            "system_order": self.system_order.to_dict() if self.system_order else None,
            "ledger_order": self.ledger_order.to_dict() if self.ledger_order else None,
            "confidence": self.confidence,
            "suggestion": self.suggestion,
        }


@dataclass
class ReconcileStats:
    """一次核对的统计摘要。"""
    system_count: int = 0
    ledger_count: int = 0
    matched_count: int = 0
    missing_in_ledger: int = 0
    missing_in_system: int = 0
    pending_missing_in_system: int = 0   # 页没翻完，暂不判定的"忘删"条数
    field_mismatch: int = 0
    ambiguous: int = 0
    elapsed_ms: float = 0.0
    field_coverage: float = 0.0    # 有多少比例的行成功对上关键字段

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class ReconcileResult:
    """核对总结果。UI 和报告都消费这个对象。"""
    diffs: list[DiffItem] = field(default_factory=list)
    stats: ReconcileStats = field(default_factory=ReconcileStats)
    matched: list[tuple[WorkOrder, WorkOrder]] = field(default_factory=list)  # (system, ledger)
    system_orders: list[WorkOrder] = field(default_factory=list)
    ledger_orders: list[WorkOrder] = field(default_factory=list)
    ledger_path: str = ""
    ledger_sheet: str = ""
    generated_at: str = ""
    warnings: list[str] = field(default_factory=list)

    def counts_by_kind(self) -> dict[str, int]:
        out: dict[str, int] = {}
        for d in self.diffs:
            out[d.kind] = out.get(d.kind, 0) + 1
        return out

    def to_dict(self) -> dict:
        return {
            "diffs": [d.to_dict() for d in self.diffs],
            "stats": self.stats.to_dict(),
            "matched": [
                {"system": s.to_dict(), "ledger": l.to_dict()} for s, l in self.matched
            ],
            "system_orders": [o.to_dict() for o in self.system_orders],
            "ledger_orders": [o.to_dict() for o in self.ledger_orders],
            "ledger_path": self.ledger_path,
            "ledger_sheet": self.ledger_sheet,
            "generated_at": self.generated_at,
            "warnings": list(self.warnings),
        }


# ---------------------------------------------------------------------------
# 配置：列名别名映射（真实台账/系统的表头五花八门，必须可配）
# ---------------------------------------------------------------------------
@dataclass
class ColumnMapping:
    """
    逻辑字段 → 可能的表头别名列表。
    按顺序尝试匹配，先精确后包含。
    """
    order_id: list[str] = field(default_factory=lambda: [
        "工单号", "工单编号", "工单号码", "单号", "编号", "任务号", "案件号", "受理编号",
        "order", "id",
    ])
    phone: list[str] = field(default_factory=lambda: [
        "电话", "来电号码", "联系电话", "手机号", "手机号码", "联系方式", "来电人电话",
        "phone", "tel", "mobile",
    ])
    subject: list[str] = field(default_factory=lambda: [
        "事项", "诉求", "内容", "标题", "诉求内容", "反映内容", "问题描述", "工单标题",
        "subject", "title", "content",
    ])
    owner: list[str] = field(default_factory=lambda: [
        "负责人", "承办人", "承办单位", "责任单位", "处理人", "承办部门", "归口单位",
        "owner", "assignee",
    ])
    status: list[str] = field(default_factory=lambda: [
        "状态", "办理状态", "处理状态", "工单状态", "进度", "阶段",
        "status", "state",
    ])

    def logical_fields(self) -> list[str]:
        return ["order_id", "phone", "subject", "owner", "status"]

    def aliases(self, logical: str) -> list[str]:
        return list(getattr(self, logical, []) or [])

    def to_dict(self) -> dict:
        return {f: self.aliases(f) for f in self.logical_fields()}


__all__ = [
    "CONTRACT_VERSION",
    "DIFF_MISSING_IN_LEDGER", "DIFF_MISSING_IN_SYSTEM",
    "DIFF_FIELD_MISMATCH", "DIFF_AMBIGUOUS",
    "DIFF_KIND_LABELS", "SRC_SYSTEM", "SRC_LEDGER",
    "Word", "OcrLine", "OcrResult",
    "TableCell", "TableRow", "GridTable",
    "WorkOrder", "FieldDelta", "DiffItem",
    "ReconcileStats", "ReconcileResult", "ColumnMapping",
]

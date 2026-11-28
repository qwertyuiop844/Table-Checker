"""
session.py —— 多页累积（翻页时把每次识别的工单并进同一个集合）

为什么需要这一层
----------------
业务系统的工单列表分页，一页十几条。如果每次都拿"当前页"去和全量台账比，
后几页的工单在台账里明明有、屏幕上却没有，会被整片判成"忘删"——正好是
用户最怕的假差异（他关心的就是"哪里多了少了"）。

所以每识别一次就往集合里并一批，用归一化后的工单号做主键：
    · 两页有重叠行 → 只算一条
    · 同一页被重复识别 → 只算一条
    · 同一单这页改了状态 → 用新的一次覆盖旧的

纯函数，不碰 IO/UI，方便单测。
"""

from __future__ import annotations

from typing import Iterable

from ..contracts import WorkOrder
from . import normalize as nz


def merge(session: dict[str, WorkOrder],
          orders: Iterable[WorkOrder],
          normalize: bool = True) -> int:
    """
    把新识别的一批工单并进 session，返回**新增条数**（覆盖不算新增）。

    新增条数为 0 说明用户还在看同一页（或这一页全是见过的单），
    上层据此判断"页还没翻完"还是"没有新东西"。
    """
    added = 0
    for o in orders:
        key = nz.normalize_order_id(o.order_id) if normalize else (o.order_id or "")
        if not key:
            continue
        if key not in session:
            added += 1
        session[key] = o
    return added


def snapshot(session: dict[str, WorkOrder]) -> list[WorkOrder]:
    """按工单号排序取出当前累积结果（顺序稳定，便于报告和调试对比）。"""
    return [session[k] for k in sorted(session)]


__all__ = ["merge", "snapshot"]

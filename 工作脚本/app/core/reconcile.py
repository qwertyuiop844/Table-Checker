"""
reconcile.py —— 核对主流程：屏幕工单 × 台账工单 → 差异清单

业务上用户只关心三件事：
    1. 系统里有、台账里没有  → 漏录（该补）
    2. 台账里有、系统里没有  → 忘删（该删）
    3. 两边都有但对不上      → 忘标注/状态没更新（该改）

工程上最难的不是分类，而是**别造假差异**。所以这里有三条硬规则：

规则A 空值不等于差异。
    屏幕某格没认出来（OCR 静默丢格）时，绝不能报"状态不一致"。
    这种情况记成"字段未识别"，单独统计，不进入差异列表。

规则B 状态按语义等价比较。
    "办理中" 与 "处理中"、"已完成" 与 "已办结" 是同一件事，
    按字面比会给用户一堆没意义的红字。

规则C 拿不准就交给人。
    相似度落在 0.6~0.85 之间时不硬判，标成"存疑"，让用户扫一眼确认。
"""

from __future__ import annotations

import time
from datetime import datetime
from typing import Optional, Sequence

from .. import config
from ..contracts import (
    ColumnMapping, DiffItem, FieldDelta, ReconcileResult, ReconcileStats,
    WorkOrder,
    DIFF_AMBIGUOUS, DIFF_FIELD_MISMATCH, DIFF_MISSING_IN_LEDGER,
    DIFF_MISSING_IN_SYSTEM, SRC_LEDGER,
)
from . import normalize as nz

_FIELD_LABELS = {
    "status": "状态",
    "owner": "负责人",
    "subject": "事项",
    "phone": "电话",
}

# 屏幕侧字段为空 → 视为"没认出来"，照这个话术提示，不当差异
_UNREADABLE_HINT = "屏幕未识别到该字段（可能是字号太小或颜色偏浅），本行不影响漏录/忘删判断"


def _cfg_section(cfg: Optional[dict]) -> dict:
    merged = dict(config.DEFAULTS["reconcile"])
    if cfg:
        merged.update({k: v for k, v in cfg.items() if not str(k).startswith("_")})
    return merged


def _status_equivalence(cfg: dict) -> dict:
    return cfg.get("status_equivalence") or nz.DEFAULT_STATUS_EQUIVALENCE


# ---------------------------------------------------------------------------
# 字段比较
# ---------------------------------------------------------------------------
# 交叉提示要求的最低事项相似度。取 0.35 和"明显不是一回事"的判据一致：
# 路灯损坏 vs 上月路灯维修 = 0.4（该提示），路灯损坏 vs 退耕还林 = 0.0（不该提示）。
HINT_SUBJECT_MIN = 0.35


def compare_pair(sys_o: WorkOrder, led_o: WorkOrder,
                 cfg: Optional[dict] = None) -> tuple[list[FieldDelta], list[str]]:
    """
    比较一条匹配上的工单。返回 (差异字段列表, 未能识别的字段名列表)。

    只调"该不该报"，不管"怎么排版"。规则见模块头三条。
    """
    cfg = _cfg_section(cfg)
    eq = _status_equivalence(cfg)
    fields = cfg.get("compare_fields") or ["status", "owner", "subject", "phone"]

    deltas: list[FieldDelta] = []
    unreadable: list[str] = []

    for f in fields:
        sv = (sys_o.field(f) or "").strip()
        lv = (led_o.field(f) or "").strip()

        # 规则A：屏幕侧空 → 没认出来，不算差异
        if not sv:
            if lv:
                unreadable.append(f)
            continue

        if f == "status":
            if not lv:
                deltas.append(FieldDelta("status", sv, "", 0.0))
                continue
            if nz.status_equivalent(sv, lv, eq):
                continue
            deltas.append(FieldDelta("status", sv, lv,
                                     nz.similarity(nz.canonical_status(sv, eq),
                                                   nz.canonical_status(lv, eq))))

        elif f == "owner":
            if not lv:
                deltas.append(FieldDelta("owner", sv, "", 0.0))
                continue
            a, b = nz.normalize_owner(sv), nz.normalize_owner(lv)
            if a == b:
                continue
            sim = nz.similarity(a, b)
            # 人名短，OCR 又常错一字（赵春梅/赵香梅）。低于 0.6 才算真不一致。
            if sim < 0.6:
                deltas.append(FieldDelta("owner", sv, lv, sim))

        elif f == "phone":
            pp, lp = nz.normalize_phone(sv), nz.normalize_phone(lv)
            if len(pp) < 7 or len(lp) < 7:
                unreadable.append(f)          # 位数不全，多半是识别残片
                continue
            if pp != lp:
                deltas.append(FieldDelta("phone", sv, lv,
                                         nz.similarity(pp, lp)))

        elif f == "subject":
            if not lv:
                continue
            sim = nz.similarity(sv, lv)
            # 事项文本最长、OCR 噪声最大，只有"明显不是一回事"才报
            if sim < 0.35:
                deltas.append(FieldDelta("subject", sv, lv, sim))

    return deltas, unreadable


# ---------------------------------------------------------------------------
# 匹配
# ---------------------------------------------------------------------------
def _match_score(sys_o: WorkOrder, led_o: WorkOrder,
                 cfg: dict) -> tuple[float, str]:
    """
    两个工单的匹配得分（0~1）与依据。

    依据分两种质地，这点很关键：
      · 工单号一致/高度相似  → 硬证据，可以直接认
      · 电话相同 + 事项相近  → 较强证据，但**工单号不同就意味着至少有一边录错了**，
        所以只能认成"疑似同一条"，必须提示用户改号
    """
    sid = nz.id_similarity(sys_o.order_id, led_o.order_id)
    if sid >= 0.999:
        return 1.0, "id_exact"

    sp, lp = nz.normalize_phone(sys_o.phone), nz.normalize_phone(led_o.phone)
    same_phone = bool(sp) and sp == lp and len(sp) >= 7
    subj_sim = nz.similarity(sys_o.subject, led_o.subject)

    if same_phone and subj_sim >= float(cfg["fuzzy_subject_threshold"]):
        return max(sid, 0.88), "phone_subject"

    # 工单号只允许「形近字符」层面的模糊（0/O、1/I…）。
    # 只差一位数字的两个号是两张不同的单，不能当匹配消费掉——
    # 否则会拿无关的旧单去比状态，把「漏录」硬说成「忘标注」。
    if sid >= float(cfg["fuzzy_order_id_threshold"]) and nz.id_confusable_only(
        sys_o.order_id, led_o.order_id
    ):
        return sid, "id_fuzzy"

    return sid, "id_weak"


def reconcile(system_orders: Sequence[WorkOrder],
              ledger_orders: Sequence[WorkOrder],
              mapping: Optional[ColumnMapping] = None,
              cfg: Optional[dict] = None,
              ledger_path: str = "",
              ledger_sheet: str = "",
              defer_missing_in_system: bool = False) -> ReconcileResult:
    """
    核对主入口。纯函数，不碰 IO、不碰 UI，方便单测。

    匹配分三档，关键在于**存疑的配对不许"吃掉"记录**：
        1. 归一化后工单号相同        → 直接认
        2. 得分 ≥ 0.85（含电话+事项） → 认，但工单号不同要提示改号
        3. 得分 0.60~0.85           → **不认**，只做交叉提示：
                                     系统这条照常报"漏录"，台账那条照常报"忘删"，
                                     并在两条里都写上"像是同一条，可能工单号录错了"

    为什么第 3 档不能直接认：早先版本把它当匹配处理，结果一条真正漏录的工单
    被错配到台账里一条无关旧单上，"漏录"和"忘删"同时消失——正好把用户
    最关心的两类问题藏了起来。宁可多报两条并说明原因，也不能静默吞掉。

    defer_missing_in_system
        业务系统的列表常常分页。只截了第一页时，后几页的工单在台账里是有的、
        屏幕上却看不到，直接判"忘删"就是一片假差异——而这恰恰是用户最怕的。
        所以翻页过程中把它设成 True：只统计"有几条还没出现"，不下结论；
        用户点「都翻完了」之后再用 False 跑一次，才真正判定忘删。
    """
    t0 = time.time()
    cfg = _cfg_section(cfg)
    eq = _status_equivalence(cfg)
    amb_lo, amb_hi = (cfg.get("ambiguous_zone") or [0.60, 0.85])[:2]

    sys_list = [o for o in system_orders if (o.order_id or "").strip()]
    led_list = [o for o in ledger_orders if (o.order_id or "").strip()]

    warnings: list[str] = []
    used_ledger: set[int] = set()
    matched: list[tuple[WorkOrder, WorkOrder]] = []
    diffs: list[DiffItem] = []
    unreadable_total = 0

    # 台账索引（归一化主键 → 下标列表，容忍台账里重复录入）
    index: dict[str, list[int]] = {}
    for i, o in enumerate(led_list):
        index.setdefault(nz.normalize_order_id(o.order_id), []).append(i)

    unmatched_sys: list[WorkOrder] = []

    # ---- 第一档：归一化后工单号完全相同 ----
    for s in sys_list:
        key = nz.normalize_order_id(s.order_id)
        candidates = [i for i in index.get(key, []) if i not in used_ledger]
        if not candidates:
            unmatched_sys.append(s)
            continue
        i = candidates[0]
        used_ledger.add(i)
        matched.append((s, led_list[i]))

    # ---- 第二档：高置信模糊匹配（按分数降序贪心） ----
    if unmatched_sys:
        pairs: list[tuple[float, int, int, str]] = []
        for si, s in enumerate(unmatched_sys):
            for li, l in enumerate(led_list):
                if li in used_ledger:
                    continue
                score, why = _match_score(s, l, cfg)
                # why == "id_weak" 表示"工单号只是字面接近，但不是形近字符"，
                # 这种不能拿来配对：只差一位数字的两张单会被强行配上。
                if score >= float(amb_hi) and why != "id_weak":
                    pairs.append((score, si, li, why))
        pairs.sort(key=lambda t: -t[0])

        taken_sys: set[int] = set()
        for score, si, li, why in pairs:
            if si in taken_sys or li in used_ledger:
                continue
            taken_sys.add(si)
            used_ledger.add(li)
            s, l = unmatched_sys[si], led_list[li]
            matched.append((s, l))

            # 电话+事项都对上但工单号不同 → 八成是同一条录错了号，必须让用户改
            if why == "phone_subject" and nz.id_similarity(s.order_id, l.order_id) < 0.999:
                diffs.append(DiffItem(
                    kind=DIFF_AMBIGUOUS,
                    order_id=s.order_id,
                    message=(f"系统「{s.order_id}」与台账第{l.row_index}行「{l.order_id}」"
                             f"电话和事项都一致，但工单号不同"),
                    system_order=s, ledger_order=l,
                    confidence=score,
                    suggestion=(f"同一条工单被录成了两个号。请确认哪个是对的，"
                                f"并改正台账第{l.row_index}行的工单号"),
                ))

        unmatched_sys = [s for i, s in enumerate(unmatched_sys) if i not in taken_sys]

    # ---- 第三档：存疑提示（只提示，不消费） ----
    # 给每条没配上的系统工单，找台账里最像的那条；反之亦然。
    # 注意用**下标**做键：屏幕上工单号重复时（同一单被刷出两行、OCR 把两条
    # 读成同一个号），用 order_id 做键会让后一条的提示覆盖前一条，
    # 用户就只能看到一半的线索。
    sys_hint: dict[int, tuple[float, WorkOrder]] = {}
    led_hint: dict[int, tuple[float, WorkOrder]] = {}
    for si, s in enumerate(unmatched_sys):
        best: Optional[tuple[float, int]] = None
        for li, l in enumerate(led_list):
            if li in used_ledger:
                continue
            score, _why = _match_score(s, l, cfg)
            if float(amb_lo) <= score < float(amb_hi):
                # 光"工单号看着像"不足以提示：GD20241126004 和 GD20241126014 只差一位
                # 数字，提示成"可能就是它"会把用户往改错号的方向带。
                # 要有第二个证据（电话相同，或事项相近）才算值得让人看一眼。
                sp2, lp2 = nz.normalize_phone(s.phone), nz.normalize_phone(l.phone)
                same_phone2 = bool(sp2) and sp2 == lp2 and len(sp2) >= 7
                subj_ok = nz.similarity(s.subject, l.subject) >= HINT_SUBJECT_MIN
                if not same_phone2 and not subj_ok:
                    continue
                if best is None or score > best[0]:
                    best = (score, li)
        if best is not None:
            score, li = best
            sys_hint[si] = (score, led_list[li])
            prev = led_hint.get(li)
            if prev is None or score > prev[0]:
                led_hint[li] = (score, s)

    # ---- 已匹配的做字段比较 ----
    clean_pairs = 0
    for s, l in matched:
        deltas, unreadable = compare_pair(s, l, cfg)
        if unreadable:
            unreadable_total += 1
        if not deltas:
            clean_pairs += 1
            continue

        for d in deltas:
            label = _FIELD_LABELS.get(d.name, d.name)
            led_row = f"第{l.row_index}行" if l.row_index > 0 else "台账中"
            if d.name == "status":
                msg = f"状态没同步：系统为「{d.system_value}」，台账「{d.ledger_value or '空'}」"
                sug = f"请把台账{led_row}的状态更新为「{d.system_value}」"
            elif d.name == "owner":
                msg = f"负责人不一致：系统为「{d.system_value}」，台账「{d.ledger_value or '空'}」"
                sug = f"请核对台账{led_row}的负责人"
            elif d.name == "phone":
                msg = f"电话号码不一致：系统为「{d.system_value}」，台账「{d.ledger_value}」"
                sug = f"请核对台账{led_row}的电话是否录错"
            else:
                msg = f"事项内容差异较大：系统为「{d.system_value[:24]}」，台账「{d.ledger_value[:24]}」"
                sug = f"请核对台账{led_row}的事项是否录错"

            # 置信度 = "这条差异有多可能是真的"。
            # 结构化字段（状态、电话）一旦读出就基本可信；文本字段（人名、事项）
            # 受 OCR 影响大，"冯玉兰"被认成"冯干迁"这种也算不一致，所以压低，
            # 让界面把它放进"疑似"区，避免污染主列表。
            if d.name == "status":
                conf = 0.95
            elif d.name == "phone":
                conf = 0.9
            elif d.name == "owner":
                conf = 0.55 if d.similarity < 0.45 else 0.78
            else:
                conf = 0.5

            diffs.append(DiffItem(
                kind=DIFF_FIELD_MISMATCH,
                order_id=s.order_id,
                message=msg,
                fields=[d],
                system_order=s,
                ledger_order=l,
                confidence=conf,
                suggestion=sug,
            ))

    # ---- 剩余：漏录 / 忘删 ----
    for si, s in enumerate(unmatched_sys):
        hint = sys_hint.get(si)
        sug = f"台账补录「{s.order_id}」"
        if hint:
            score, l = hint
            sug += f"；第{l.row_index}行「{l.order_id}」可能就是它（{score:.0%}），先看是否录错号"
        diffs.append(DiffItem(
            kind=DIFF_MISSING_IN_LEDGER,
            order_id=s.order_id,
            message=f"系统里有、台账里没有：{s.subject[:22] or '（无事项文本）'}",
            system_order=s,
            confidence=s.confidence,
            suggestion=sug,
        ))

    leftover = [(i, l) for i, l in enumerate(led_list) if i not in used_ledger]
    pending = 0
    if defer_missing_in_system and leftover:
        # 页还没翻完，先不下结论：只报数，不报"忘删"
        pending = len(leftover)
        warnings.append(
            f"台账里还有 {pending} 条没在已看过的页面里出现。"
            f"如果系统还有下一页，请先翻页再识别一次；翻完所有页后点「都翻完了」出最终结论。"
        )
    else:
        for i, l in leftover:
            hint = led_hint.get(i)
            done = nz.canonical_status(l.status, eq) == "已办结"
            if done:
                msg = (f"台账第{l.row_index}行已经标了「{l.status}」，"
                       f"但这行还留在台账里：{l.subject[:16] or '（无事项文本）'}")
                sug = f"已经办结，直接从台账删掉第{l.row_index}行"
            else:
                msg = (f"台账第{l.row_index}行、系统里没有："
                       f"{l.subject[:18] or '（无事项文本）'}")
                sug = "已办结就从台账删掉这行；系统有多页就先翻页再核对"
            if hint:
                score, s = hint
                sug += f"；系统里的「{s.order_id}」可能就是它（{score:.0%}），先看这行的工单号"
            diffs.append(DiffItem(
                kind=DIFF_MISSING_IN_SYSTEM,
                order_id=l.order_id,
                message=msg,
                ledger_order=l,
                confidence=l.confidence,
                suggestion=sug,
            ))

    # ---- 汇总 ----
    stats = ReconcileStats(
        system_count=len(sys_list),
        ledger_count=len(led_list),
        matched_count=len(matched),
        missing_in_ledger=sum(1 for d in diffs if d.kind == DIFF_MISSING_IN_LEDGER),
        missing_in_system=sum(1 for d in diffs if d.kind == DIFF_MISSING_IN_SYSTEM),
        pending_missing_in_system=pending,
        field_mismatch=sum(1 for d in diffs if d.kind == DIFF_FIELD_MISMATCH),
        ambiguous=sum(1 for d in diffs if d.kind == DIFF_AMBIGUOUS),
        elapsed_ms=(time.time() - t0) * 1000.0,
        field_coverage=(clean_pairs / len(matched)) if matched else 0.0,
    )

    # ---- 贴心提示：帮用户识破"只截了一页"这类常见误判 ----
    if led_list and stats.missing_in_system > max(3, len(led_list) * 0.4):
        warnings.append(
            f"有 {stats.missing_in_system} 条台账工单在系统里找不到，数量偏多。"
            f"如果系统列表还有下一页，请先翻页并重新识别——否则这些会被当成「忘删」。"
        )
    if unreadable_total:
        warnings.append(
            f"{unreadable_total} 条工单有字段没能识别（不影响漏录/忘删判断）。"
            f"若需比对状态，建议把截图范围框得更小、更贴近表格。"
        )
    if not sys_list:
        warnings.append("屏幕上没有识别到任何工单——请确认截图区域包含了工单列表")

    # 差异排序：漏录 > 忘删 > 忘标注 > 存疑，同类里按工单号
    order = {DIFF_MISSING_IN_LEDGER: 0, DIFF_MISSING_IN_SYSTEM: 1,
             DIFF_FIELD_MISMATCH: 2, DIFF_AMBIGUOUS: 3}
    diffs.sort(key=lambda d: (order.get(d.kind, 9), d.order_id))

    return ReconcileResult(
        diffs=diffs,
        stats=stats,
        matched=matched,
        system_orders=list(sys_list),
        ledger_orders=list(led_list),
        ledger_path=ledger_path,
        ledger_sheet=ledger_sheet,
        generated_at=datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        warnings=warnings,
    )


__all__ = ["reconcile", "compare_pair"]

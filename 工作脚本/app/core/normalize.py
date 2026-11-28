"""
normalize.py —— 字段归一化与相似度

为什么这一层必须存在
--------------------
屏幕识别出来的文字永远带噪声，而台账是人工录的。直接字符串比较会得到
满屏假差异——这对核对工具是致命的：用户看两条假的，就再也不用了。

真实的噪声形态（本项目实测）：
    工单号  GD20241126005 → GD2024112600S   （末尾 5 被读成 S）
    电话    13655558888   → 136SSSS8888    （连续 5 被读成 S）
    负责人  孙德海        → 了刂德海        （汉字被拆成部首）
    状态    已提交        → 已堤交          （形近字）
    事项    邻里宅基地界址纠纷 → 邻里宅基地界±.纠纷

对应策略：
    · 工单号 / 电话：**数字段**做形近字收敛（S↔5、O↔0、B↔8…），字母前缀保留
    · 文本字段：只做全半角、空白、标点归一，再用相似度而不是相等来判断
    · 状态：映射到"语义等价组"（处理中 = 办理中 = 在办）
"""

from __future__ import annotations

import re
import unicodedata
from difflib import SequenceMatcher
from typing import Iterable, Optional

# ---------------------------------------------------------------------------
# 字符收敛表
# ---------------------------------------------------------------------------
# 字母 → 数字：用于"本身应该是数字"的位置（工单号数字段、电话）
_LETTER_TO_DIGIT = str.maketrans({
    "O": "0", "o": "0", "D": "0", "Q": "0", "q": "0",
    "I": "1", "l": "1", "i": "1", "|": "1", "L": "1", "!": "1",
    "Z": "2", "z": "2",
    "A": "4",
    "S": "5", "s": "5",
    "G": "6", "b": "6",
    "T": "7",
    "B": "8",
    "g": "9",
    "C": "0", "c": "0",
})

# 数字 → 字母：用于"本身应该是字母"的位置（工单号前缀，如 GD 被读成 6D）
_DIGIT_TO_LETTER = str.maketrans({
    "0": "O", "1": "I", "2": "Z", "4": "A", "5": "S",
    "6": "G", "7": "T", "8": "B", "9": "G",
})

# 全角 → 半角
_FULLWIDTH = str.maketrans(
    "０１２３４５６７８９（）－＋　：，．；／＃＠＊",
    "0123456789()-+ :,.;/#@*",
)

_ORDER_SPLIT = re.compile(r"^(?P<prefix>[A-Za-z0-9]{0,6}?)(?P<body>\d{6,}[A-Za-z]?)$")
_ORDER_SPLIT_LOOSE = re.compile(r"^(?P<prefix>[A-Za-z]{0,6})(?P<body>.*)$")
_NON_DIGIT = re.compile(r"\D")


def to_halfwidth(text: str) -> str:
    """全角转半角，并统一各种连字符/破折号。"""
    t = unicodedata.normalize("NFKC", text or "")   # 全角字母/数字/标点一并处理
    t = t.translate(_FULLWIDTH)
    for dash in "—–−‐‑":
        t = t.replace(dash, "-")
    for dot in "·•":
        t = t.replace(dot, ".")
    return t


def normalize_order_id(s: str) -> str:
    """
    工单号归一化：字母前缀保留并纠形近，数字主体统一成纯数字。

    GD2024112600S → GD20241126005   （末尾数字 5 被读成 S）
    6D20241126005 → GD20241126005   （前缀字母 G 被读成数字 6）
    gd 2024 1126 005 → GD20241126005
    """
    t = to_halfwidth(s).strip()
    if not t:
        return ""
    t = re.sub(r"[\s\-_/\\|.]+", "", t).upper()
    if not t:
        return ""

    # 优先按"短前缀 + 长数字体"切分。这个形状来自 12345 工单号的实际格式
    # （GD/GD2024.../纯数字），比"前缀必须是纯字母"更稳——因为 OCR 会把
    # 前缀首字母认成数字（G→6），纯字母规则会直接失效。
    m = _ORDER_SPLIT.match(t) or _ORDER_SPLIT_LOOSE.match(t)
    if not m:
        return t.translate(_LETTER_TO_DIGIT)

    prefix, body = m.group("prefix"), m.group("body")
    # 前缀里的数字纠回字母（6D → GD）
    if any(ch.isdigit() for ch in prefix):
        prefix = prefix.translate(_DIGIT_TO_LETTER)
    # 主体里的字母纠回数字（005S → 0055）；整体是字母的正文不动
    if body and not body.isalpha():
        body = body.translate(_LETTER_TO_DIGIT)
    return prefix + body


def normalize_phone(s: str) -> str:
    """
    电话归一化：只留数字，去掉 +86 / 0086 前缀。
    138-1234-5678 / +8613812345678 / 138 1234 5678 → 13812345678
    136SSSS8888 → 13655558888（数字位的字母纠形近）
    """
    t = to_halfwidth(s).strip()
    if not t:
        return ""
    t = t.translate(_LETTER_TO_DIGIT)          # 先把形近字母纠成数字
    digits = _NON_DIGIT.sub("", t)
    if digits.startswith("0086"):
        digits = digits[4:]
    elif digits.startswith("86") and len(digits) > 11:
        digits = digits[2:]
    return digits


def normalize_text(s: str) -> str:
    """文本归一化：全半角、去空白、去标点、小写。用于比较，不用于展示。"""
    t = to_halfwidth(s or "")
    t = unicodedata.normalize("NFKC", t)
    out = []
    for ch in t.lower():
        if ch.isspace():
            continue
        if ch.isalnum() or "\u4e00" <= ch <= "\u9fff":
            out.append(ch)
    return "".join(out)


def normalize_owner(s: str) -> str:
    """
    负责人归一化。人名通常 2~4 字，去掉"单位/科室"后缀让"张建国"与
    "张建国（村委会）"能对上。
    """
    t = normalize_text(s)
    for suffix in ("村委会", "居委会", "镇政府", "县政府", "办公室", "中心", "部门"):
        if t.endswith(suffix) and len(t) > len(suffix) + 1:
            t = t[: -len(suffix)]
    return t


def similarity(a: str, b: str) -> float:
    """0~1 相似度。空串参与时返回 0（空不等于相同）。"""
    na, nb = normalize_text(a), normalize_text(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    # 长度差太大直接判低，避免 "1" 命中 "12345"
    if min(len(na), len(nb)) / max(len(na), len(nb)) < 0.5:
        return 0.0
    return SequenceMatcher(None, na, nb).ratio()


def id_similarity(a: str, b: str) -> float:
    """工单号专用相似度：先归一化再比，允许零星错字。"""
    na, nb = normalize_order_id(a), normalize_order_id(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    if len(na) != len(nb):
        # 长度不同但前缀一致时给一点分（可能是漏认了一位）
        common = 0
        for x, y in zip(na, nb):
            if x != y:
                break
            common += 1
        return min(0.6, common / max(len(na), len(nb)))
    return SequenceMatcher(None, na, nb).ratio()


# OCR 形近字符组：同一组内可以互认，跨组不行。
CONFUSABLE_GROUPS = ("0OQDC", "1ILT7", "2Z", "5S", "6Gb", "8B", "9Gq", "4A")


def _group_of(ch: str) -> int:
    for i, g in enumerate(CONFUSABLE_GROUPS):
        if ch in g:
            return i
    return -1


def id_confusable_only(a: str, b: str) -> bool:
    """工单号是否只是「形近字符」不同。

    工单号是唯一标识，真实工单本来就可能只差一位数字
    （GD20241126004 和 GD20241126014 是两张不同的单）。按字面相似度算这两个号
    有 0.92，会被当成同一单，接着把状态/负责人/电话/事项全报成「忘标注」，
    而真正的问题是「漏录」——这类假差异比漏报更伤用户信任。
    所以放宽只给到 OCR 层面：长度一致，且每一位差异都在同一组形近字符里。
    """
    na, nb = normalize_order_id(a), normalize_order_id(b)
    if not na or not nb or na == nb or len(na) != len(nb):
        return False
    for x, y in zip(na, nb):
        if x == y:
            continue
        gx = _group_of(x)
        if gx < 0 or gx != _group_of(y):
            return False
    return True


# ---------------------------------------------------------------------------
# 状态语义等价
# ---------------------------------------------------------------------------
DEFAULT_STATUS_EQUIVALENCE: dict[str, list[str]] = {
    "处理中": ["处理中", "办理中", "进行中", "在办", "处理"],
    "已办结": ["已办结", "办结", "已完成", "完成", "已归档", "归档", "已结案", "结案"],
    "待处理": ["待处理", "未处理", "待受理", "待办", "待分派"],
    "已提交": ["已提交", "已上报", "已报送", "提交", "上报"],
}


def canonical_status(s: str, equivalence: Optional[dict] = None) -> str:
    """
    把状态措辞映射到等价组的规范名。不在表里就返回归一化文本本身。
    "办理中" → "处理中"；"已完成" → "已办结"

    必须**先全表精确匹配，再做模糊纠错**。踩过的坑：如果边遍历边模糊，
    "待处理"会先撞上"处理中"那一组（两者只差一个字，相似度 0.67），
    于是"还没办"被当成"正在办"，台账里的状态就被判成已同步。
    """
    t = normalize_text(s)
    if not t:
        return ""
    table = equivalence or DEFAULT_STATUS_EQUIVALENCE

    # 第一轮：精确
    for canon, variants in table.items():
        for v in variants:
            if t == normalize_text(v):
                return canon

    # 第二轮：容错（OCR 错一个字）。
    # 两个约束缺一不可：
    #   ① 首字必须相同 —— 中文状态词的语义几乎全在首字上（已/待/在/办/处）
    #   ② 相似度 >= 0.66 —— 三字词错一个字正好是 0.667
    # 只用②的话，"待处理"会撞上"处理中"（也是 0.667），把"还没办"判成"正在办"。
    for canon, variants in table.items():
        for v in variants:
            nv = normalize_text(v)
            if not nv or len(t) != len(nv) or t[0] != nv[0]:
                continue
            if SequenceMatcher(None, t, nv).ratio() >= 0.66:
                return canon
    return t


def status_equivalent(a: str, b: str, equivalence: Optional[dict] = None) -> bool:
    """两个状态措辞是否语义等价。任一为空时返回 False（无法判断）。"""
    ca, cb = canonical_status(a, equivalence), canonical_status(b, equivalence)
    if not ca or not cb:
        return False
    if ca == cb:
        return True
    return similarity(ca, cb) >= 0.7


# ---------------------------------------------------------------------------
# 表头别名匹配（台账与屏幕共用）
# ---------------------------------------------------------------------------
def _compact(text: str) -> str:
    """表头比较用：去空白与标点、转小写。"""
    return "".join(
        ch for ch in (text or "").lower()
        if not ch.isspace() and ch not in "：:*()（）[]【】<>《》\"'`~!@#$%^&_-+=|\\/,.?;"
    )


def match_alias(text: str, aliases: Iterable[str]) -> Optional[str]:
    """
    判断一个表头文本命中哪个别名。三档匹配：
        1. 归一化后完全相等
        2. 互相包含
        3. 模糊相似（≥0.6）

    第 3 档是为 OCR 错字准备的：实测表头会被读成
        "工单编号"→"工弟编号"、"承办单位"→"承办弟位"、"来电号码"→"宋电号码"
    只做前两档的话整张表会被判成"没有表头"。
    """
    t = _compact(text)
    if not t:
        return None

    for a in aliases:
        if t == _compact(a):
            return a
    for a in aliases:
        na = _compact(a)
        if na and (na in t or t in na):
            return a

    best, best_score = None, 0.0
    for a in aliases:
        na = _compact(a)
        if len(na) < 3:                       # 太短的别名模糊匹配会满屏误命中
            continue
        if abs(len(na) - len(t)) > max(2, len(na) // 2):
            continue
        score = SequenceMatcher(None, t, na).ratio()
        if score > best_score:
            best, best_score = a, score
    return best if best_score >= 0.6 else None


__all__ = [
    "to_halfwidth", "normalize_order_id", "normalize_phone", "normalize_text",
    "normalize_owner", "similarity", "id_similarity",
    "canonical_status", "status_equivalent", "DEFAULT_STATUS_EQUIVALENCE",
    "match_alias",
]

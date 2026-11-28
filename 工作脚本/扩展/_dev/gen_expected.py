"""
gen_expected.py —— 用 Python 版产出归一化结果，供 JS 版对照

浏览器扩展里的 normalize.js 是 Python 版的手工移植。手工移植最容易出的
问题不是报错，而是"看起来都对、边界差一点"，最后同一份台账在两个版本上
得出不同的差异清单。所以这里把 Python 的输出固化成 JSON，让 Node 逐条比。

用法：
    D:\\python.exe 工作脚本\\扩展\\_dev\\gen_expected.py
输出：
    工作脚本\\扩展\\_dev\\expected.json
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))          # → 工作脚本/

from app.core import normalize as nz              # noqa: E402

ORDER_IDS = [
    "GD20241126005",
    "GD2024112600S",
    "6D20241126005",
    "gd 2024 1126 005",
    "GD-2024-1126-005",
    "GD／2024／1126／005",
    "  0D2024112600I  ",
    "GD2024112600l",
    "12345",
    "",
    "无",
    "GD２０２４１１２６００５",
]

PHONES = [
    "138-1234-5678",
    "+8613812345678",
    "008613800000000",
    "136SSSS8888",
    "138 1234 5678",
    "13812345678",
    "１３８１２３４５６７８",
    "",
]

STATUSES = [
    "待处理", "处理中", "办理中", "进行中", "在办",
    "已办结", "已完成", "办结", "已归档",
    "已提交", "已上报",
    "待受理", "未处理",
    "已堤交", "待处埋", "办理中中",
    "已完成（村委）", "", "随便写的",
]

TEXTS = [
    ("村道排水沟堵塞影响出行", "村道排水沟堵塞影响出行"),
    ("村道排水沟堵塞影响出行", "村道排水沟堵塞影响通行"),
    ("邻里宅基地界址纠纷", "邻里宅基地界±纠纷"),
    ("自来水停水三天未恢复", "路灯损坏需要维修"),
    ("低保申请进度查询", ""),
    ("农村合作医疗报销咨询", "农村合作医疗报销咨询。"),
]

OWNERS = ["张建国", "张建国（村委会）", "李秀英村委会", "镇政府办公室", "", "王志强"]

ALIAS_CASES = [
    ("工单编号", ["工单号", "工单编号", "编号", "单号"]),
    ("工单号", ["工单号", "工单编号", "编号", "单号"]),
    ("来电号码", ["电话", "手机", "联系电话", "来电号码"]),
    ("联系电话", ["电话", "手机", "联系电话", "来电号码"]),
    ("承办单位", ["负责人", "承办人", "处理人", "承办单位"]),
    ("办理状态", ["状态", "办理状态", "处理状态", "进度"]),
    ("事项内容", ["事项", "内容", "诉求", "事项内容"]),
    ("某某无关列", ["工单号", "电话", "事项"]),
    ("状态", ["状态", "办理状态", "处理状态", "进度"]),
]


def main() -> int:
    data = {
        "order_ids": {s: nz.normalize_order_id(s) for s in ORDER_IDS},
        "phones": {s: nz.normalize_phone(s) for s in PHONES},
        "statuses": {s: nz.canonical_status(s) for s in STATUSES},
        "texts": {a: nz.normalize_text(a) for a, _ in TEXTS},
        "owners": {s: nz.normalize_owner(s) for s in OWNERS},
        "similarity": [
            {"a": a, "b": b, "score": round(nz.similarity(a, b), 6)} for a, b in TEXTS
        ],
        "id_similarity": [
            {"a": a, "b": b, "score": round(nz.id_similarity(a, b), 6)}
            for a, b in [
                ("GD20241126005", "GD20241126005"),
                ("GD20241126005", "GD2024112600S"),
                ("GD20241126005", "GD20241126006"),
                ("GD20241126005", "GD2024112600"),
                ("6D20241126005", "GD20241126005"),
                ("", "GD20241126005"),
            ]
        ],
        "status_equiv": [
            {"a": a, "b": b, "same": nz.status_equivalent(a, b)}
            for a, b in [
                ("处理中", "办理中"),
                ("待处理", "处理中"),
                ("已办结", "已完成"),
                ("已提交", "待处理"),
                ("", "处理中"),
            ]
        ],
        "alias": [
            {"text": t, "aliases": aliases, "hit": nz.match_alias(t, aliases)}
            for t, aliases in ALIAS_CASES
        ],
    }

    out = HERE / "expected.json"
    out.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"已写出 {out}")
    print(f"  工单号 {len(ORDER_IDS)} · 电话 {len(PHONES)} · 状态 {len(STATUSES)} "
          f"· 文本 {len(TEXTS)} · 负责人 {len(OWNERS)} · 别名 {len(ALIAS_CASES)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

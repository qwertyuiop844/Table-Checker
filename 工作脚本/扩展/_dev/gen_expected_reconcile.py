"""
gen_expected_reconcile.py —— 用 Python 版跑一遍完整核对，把结果固化成 JSON

为什么需要这个：
    扩展版把核对引擎重写成了 JS。如果只看"能跑出结果"，两边可能各自
    得出不同的差异清单却不报错——这比崩溃更难发现。所以这里把 Python 版
    在示例数据上的输出全部固化，让 JS 版逐条对齐。

用法：
    D:\\python.exe 工作脚本\\扩展\\_dev\\gen_expected_reconcile.py
输出：
    工作脚本\\扩展\\_dev\\expected_reconcile.json
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))          # → 工作脚本/

from app import config                            # noqa: E402
from app.contracts import ColumnMapping           # noqa: E402
from app.core.reconcile import reconcile          # noqa: E402
from app.io.ledger import read_ledger             # noqa: E402
from app.ocr import ensemble, extract, layout, winrt_bridge   # noqa: E402


def order_dict(o) -> dict:
    return {
        "orderId": o.order_id,
        "phone": o.phone,
        "subject": o.subject,
        "owner": o.owner,
        "status": o.status,
        "confidence": round(o.confidence, 4),
    }


def main() -> int:
    mapping = ColumnMapping()

    # 系统侧：走真实的 OCR 链路，和桌面版完全一样
    br = winrt_bridge.OcrBridge()
    br.warmup()
    ocr = ensemble.recognize_smart(br, str(config.EXAMPLE_DIR / "系统页面_模拟.png"))
    grid = layout.build_grid(ocr, mapping)
    sys_orders, _warns = extract.extract_orders(grid, mapping)
    br.close()

    info = read_ledger(str(config.EXAMPLE_DIR / "台账_模拟.xlsx"), mapping=mapping)

    result = reconcile(
        sys_orders, info.rows, mapping=mapping,
        ledger_path=str(config.EXAMPLE_DIR / "台账_模拟.xlsx"),
        ledger_sheet=info.sheet,
        defer_missing_in_system=False,
    )

    data = {
        "system_orders": [order_dict(o) for o in sys_orders],
        "ledger_note": "JS 侧直接读同一份 台账_模拟.xlsx，不在这里固化",
        "diffs": [
            {
                "kind": d.kind,
                "orderId": d.order_id,
                "message": d.message,
                "suggestion": d.suggestion,
                "confidence": round(d.confidence, 4),
            }
            for d in result.diffs
        ],
        "stats": {
            "systemCount": result.stats.system_count,
            "ledgerCount": result.stats.ledger_count,
            "matchedCount": result.stats.matched_count,
            "missingInLedger": result.stats.missing_in_ledger,
            "missingInSystem": result.stats.missing_in_system,
            "pendingMissingInSystem": result.stats.pending_missing_in_system,
            "fieldMismatch": result.stats.field_mismatch,
            "ambiguous": result.stats.ambiguous,
        },
    }

    out = HERE / "expected_reconcile.json"
    out.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"已写出 {out}")
    print(f"  系统 {data['stats']['systemCount']} 条 · 台账 {data['stats']['ledgerCount']} 条 "
          f"· 差异 {len(data['diffs'])} 条")
    for d in data["diffs"]:
        print(f"    [{d['kind']}] {d['orderId']}: {d['message'][:54]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""
gen_expected_ledger.py —— 用 openpyxl 把示例台账读成 JSON，供 JS 版逐格比对

用法：
    D:\\python.exe 工作脚本\\扩展\\_dev\\gen_expected_ledger.py
"""

from __future__ import annotations

import json
import sys
from datetime import date, datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]                     # → excel核对助手/
sys.path.insert(0, str(HERE.parents[1]))   # → 工作脚本/

from app import config                     # noqa: E402
import openpyxl                            # noqa: E402


def to_text(v) -> str:
    """与 JS 侧对齐：日期取 Excel 序列号，其余转字符串。"""
    if v is None:
        return ""
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, datetime):
        epoch = datetime(1899, 12, 30)
        delta = v - epoch
        return str(delta.days + delta.seconds / 86400)
    if isinstance(v, date):
        return str((datetime(v.year, v.month, v.day) - datetime(1899, 12, 30)).days)
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v)


def main() -> int:
    path = config.EXAMPLE_DIR / "台账_模拟.xlsx"
    wb = openpyxl.load_workbook(str(path), data_only=True)
    ws = wb[wb.sheetnames[0]]

    rows = [[to_text(c) for c in row] for row in ws.iter_rows(values_only=True)]
    cols = max((len(r) for r in rows), default=0)

    data = {"sheet": wb.sheetnames[0], "cols": cols, "rows": rows}
    out = HERE / "expected_ledger.json"
    out.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"已写出 {out}  （{len(rows)} 行 × {cols} 列）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

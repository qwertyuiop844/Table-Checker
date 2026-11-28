"""
run.py —— 唯一推荐的程序入口

为什么需要它：`app/main.py` 用的是包内相对导入（from . import config），
直接 `python app/main.py` 会报 "attempted relative import with no known
parent package"。放一个薄薄的入口在这里，用绝对导入把包接起来就干净了。

用法：
    python run.py          # 从 工作脚本/ 目录
    或双击 启动助手.bat
"""

from __future__ import annotations

import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def main() -> int:
    try:
        import tkinter  # noqa: F401
    except ImportError:
        print("当前 Python 没有 tkinter，无法显示界面。")
        print("请改用带 tkinter 的 Python 运行，例如：D:\\python.exe run.py")
        return 2

    from app.main import main as app_main
    return app_main()


if __name__ == "__main__":
    raise SystemExit(main())

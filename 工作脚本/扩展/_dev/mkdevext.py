"""生成一个仅用于自动化测试的扩展副本。

为什么需要它：
    正式包的注入方式是「用户点工具栏图标」——这是有意的，为了最小权限。
    但自动化测试没法点浏览器工具栏，所以这里生成一份副本，只改注入方式：
    给本地测试页加 host_permissions，并用 content_scripts 自动注入同一批 js。
    其余文件逐字节复制，测的就是正式代码。

注入文件清单直接从 src/background.js 里读，不再在这里抄一份
（抄一份的后果：加了新模块忘了同步，测试跑的是旧代码，通过得很开心）。

产物：_dev/devext/（可随时删除，不参与打包）
"""

import json
import re
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent      # 扩展/
DEV = ROOT / "_dev" / "devext"


def read_files():
    """从 background.js 的 const FILES = [...] 里读出注入顺序"""
    src = (ROOT / "src" / "background.js").read_text(encoding="utf-8")
    m = re.search(r"const FILES\s*=\s*\[(.*?)\];", src, re.S)
    if not m:
        raise SystemExit("在 background.js 里没找到 FILES 列表")
    files = re.findall(r'"([^"]+)"', m.group(1))
    missing = [f for f in files if not (ROOT / f).exists()]
    if missing:
        raise SystemExit("这些注入文件不存在：" + ", ".join(missing))
    return files


def main():
    FILES = read_files()
    if DEV.exists():
        shutil.rmtree(DEV)
    DEV.mkdir(parents=True)

    for item in ("src", "icons"):
        shutil.copytree(ROOT / item, DEV / item)

    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    manifest["host_permissions"] = ["http://127.0.0.1:8765/*"]
    manifest["content_scripts"] = [
        {
            "matches": ["http://127.0.0.1:8765/*"],
            "js": FILES + ["autostart.js"],
            "run_at": "document_idle",
        }
    ]
    (DEV / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    # 替代「点图标」：脚本加载完直接开面板
    (DEV / "autostart.js").write_text(
        "window.__GONGDAN_ASSIST && window.__GONGDAN_ASSIST.start();\n", encoding="utf-8"
    )

    print(f"已生成测试副本：{DEV}")
    print(f"注入 {len(FILES)} 个文件")


if __name__ == "__main__":
    main()


if __name__ == "__main__":
    main()

"""生成一个仅用于自动化测试的扩展副本。

为什么需要它：
    正式包的注入方式是「用户点工具栏图标」——这是有意的，为了最小权限。
    但自动化测试没法点浏览器工具栏，所以这里生成一份副本，只改注入方式：
    给本地测试页加 host_permissions，并用 content_scripts 自动注入同一批 js。
    其余文件逐字节复制，测的就是正式代码。

产物：_dev/devext/（可随时删除，不参与打包）
"""

import json
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent      # 扩展/
DEV = ROOT / "_dev" / "devext"

FILES = [
    "src/core/normalize.js",
    "src/core/xlsx.js",
    "src/core/ledger.js",
    "src/core/columns.js",
    "src/core/session.js",
    "src/core/reconcile.js",
    "src/core/diagnose.js",
    "src/core/report.js",
    "src/page/scan.js",
    "src/page/ui.js",
    "src/page/main.js",
]


def main():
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


if __name__ == "__main__":
    main()

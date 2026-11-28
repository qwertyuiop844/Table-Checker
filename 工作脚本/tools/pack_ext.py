"""把浏览器扩展打成一个可以直接发给别人的 zip。

只装必需文件：manifest、src、icons、加载说明。测试用的 _dev 一律不进包
（那里有模拟页面、CDP 脚本和一堆浏览器 profile）。

产物：生成产物/打包/工单核对助手_扩展_v<版本>.zip
解压后是一个同名文件夹，直接「加载解压缩的扩展」选它即可。
"""

import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent          # 工作脚本/
EXT = ROOT / "扩展"
OUT_DIR = ROOT.parent / "生成产物" / "打包"

INCLUDE_FILES = ["manifest.json", "加载说明.md"]
INCLUDE_DIRS = ["src", "icons"]


def main():
    manifest = json.loads((EXT / "manifest.json").read_text(encoding="utf-8"))
    name = manifest["name"]
    version = manifest["version"]
    folder = f"{name}"                      # zip 内的顶层文件夹名

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out = OUT_DIR / f"{name}_扩展_v{version}.zip"

    files = []
    for f in INCLUDE_FILES:
        p = EXT / f
        if not p.exists():
            raise SystemExit(f"缺文件：{p}")
        files.append(p)
    for d in INCLUDE_DIRS:
        base = EXT / d
        if not base.exists():
            raise SystemExit(f"缺目录：{base}")
        files.extend(sorted(p for p in base.rglob("*") if p.is_file()))

    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for p in files:
            arc = f"{folder}/{p.relative_to(EXT).as_posix()}"
            z.write(p, arc)

    size = out.stat().st_size
    print(f"已打包：{out}")
    print(f"  文件数：{len(files)}  大小：{size / 1024:.1f} KB")
    for p in files:
        print("   +", p.relative_to(EXT).as_posix())


if __name__ == "__main__":
    main()

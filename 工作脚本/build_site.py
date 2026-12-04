#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
build_site.py —— 把扩展的真实源码与素材同步进作品集站点（docs/）

为什么要这个脚本：
  demo 页面跑的是「和发布包完全一致」的 src/*.js，不是另写的一套演示界面。
  但站点目录需要能独立部署（GitHub Pages 只发布 docs/），所以必须有一份副本。
  手工复制两份代码，用不了多久就会漂移；这里每次从源目录重新生成。

用法：
  python 工作脚本/build_site.py
"""

import base64
import io
import json
import os
import re
import shutil

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXT = os.path.join(ROOT, "工作脚本", "扩展")
DOCS = os.path.join(ROOT, "docs")
DEMO = os.path.join(DOCS, "demo")


def read(p):
    return io.open(p, encoding="utf-8").read()


def write(p, s):
    d = os.path.dirname(p)
    if d and not os.path.isdir(d):
        os.makedirs(d)
    io.open(p, "w", encoding="utf-8", newline="\n").write(s)


def script_files():
    """从 background.js 里读注入顺序 —— 单一事实来源，避免手工维护两份清单"""
    s = read(os.path.join(EXT, "src", "background.js"))
    m = re.search(r"const FILES\s*=\s*\[(.*?)\];", s, re.S)
    if not m:
        raise SystemExit("没找到 FILES 清单")
    return re.findall(r'"([^"]+\.js)"', m.group(1))


def sync_src():
    dst = os.path.join(DEMO, "ext", "src")
    if os.path.isdir(dst):
        shutil.rmtree(dst)
    n = 0
    for name in script_files():
        src = os.path.join(EXT, name)
        if not os.path.isfile(src):
            raise SystemExit("脚本清单里的文件不存在: " + name)
        out = os.path.join(DEMO, "ext", name)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        shutil.copyfile(src, out)
        n += 1
    return n


def sync_manifest():
    shutil.copyfile(
        os.path.join(EXT, "manifest.json"),
        os.path.join(DEMO, "ext", "manifest.json"),
    )


def sync_system_page():
    """模拟业务系统页面：demo 的 iframe 直接加载它"""
    shutil.copyfile(
        os.path.join(EXT, "_dev", "mock-gongdan.html"),
        os.path.join(DEMO, "system.html"),
    )


def build_ledger():
    """把示例台账内联成 base64 —— 让 demo 零网络请求，file:// 打开也能跑"""
    p = os.path.join(ROOT, "生成产物", "示例数据", "台账_模拟.xlsx")
    b = open(p, "rb").read()
    js = (
        "/* 自动生成，勿改。源文件：生成产物/示例数据/台账_模拟.xlsx */\n"
        "window.DEMO_LEDGER = {\n"
        '  name: "台账_模拟.xlsx",\n'
        '  b64: "%s"\n'
        "};\n" % base64.b64encode(b).decode("ascii")
    )
    write(os.path.join(DEMO, "ledger.data.js"), js)
    return len(b)


def main():
    n = sync_src()
    sync_manifest()
    sync_system_page()
    size = build_ledger()
    print("同步脚本 %d 个" % n)
    print("示例台账 %d 字节（已内联）" % size)
    print("模拟系统页已就位")
    # 脚本清单也落一份，demo 页据此动态加载
    files = script_files()
    write(
        os.path.join(DEMO, "ext", "scripts.json"),
        json.dumps(files, ensure_ascii=False, indent=1) + "\n",
    )
    # 再落一份 .js 版：demo 页用 <script src> 读它，这样 file:// 直接打开也能跑
    write(
        os.path.join(DEMO, "ext", "scripts.js"),
        "/* 自动生成，勿改。来源：background.js 的 FILES 清单 */\n"
        "window.GD_FILES = %s;\n" % json.dumps(files, ensure_ascii=False, indent=1),
    )
    print("完成")


if __name__ == "__main__":
    main()

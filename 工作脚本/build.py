#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
build.py —— 一键重建作品集站点（docs/）

改完扩展代码或文档后跑这一条就行：
  python 工作脚本/build.py

它会依次做三件事：
  1. build_site.py  把 src/*.js 同步进 docs/demo/ext/，重生成示例台账与脚本清单
  2. build_site.py  拷贝模拟业务系统页面
  3. build_pages.py 把 PRD / 评测报告的 Markdown 转成网页

为什么站点里要放一份源码副本：
  GitHub Pages 只发布 docs/ 目录，demo 页面必须能从同目录加载到脚本。
  副本由这个脚本生成，不要手改 docs/demo/ext/ 下的文件 —— 下次构建会被覆盖。
"""

import os
import runpy
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HERE = os.path.dirname(os.path.abspath(__file__))


def run(name):
    print("=" * 56)
    print("→", name)
    runpy.run_path(os.path.join(HERE, name), run_name="__main__")


def main():
    os.chdir(ROOT)
    sys.path.insert(0, HERE)
    run("build_site.py")
    run("build_pages.py")
    print("=" * 56)
    print("站点已重建：docs/")
    print("本地预览：cd docs && python -m http.server 8770")


if __name__ == "__main__":
    main()

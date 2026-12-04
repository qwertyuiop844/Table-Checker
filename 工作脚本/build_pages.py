#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
build_pages.py —— 把 PRD 与评测报告（Markdown）转成作品集里的网页

为什么不用现成的 md2html：
  那份是给 Word 导入用的（A4 页面、print 样式）；
  网页需要的是另一套东西：左侧常驻目录、宽表格可横滑、代码块不折行、移动端收折。

用法：
  python 工作脚本/build_pages.py
"""

import html as H
import io
import os
import re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GEN = os.path.join(ROOT, "生成产物")
DOCS = os.path.join(ROOT, "docs")

NAV = """<nav class="nav">
  <div class="nav-in">
    <a class="brand" href="{root}index.html"><i></i>表格核对助手</a>
    <div class="nav-links">
      <a href="{root}demo/index.html">在线演示</a>
      <a href="{root}prd.html"{on_prd}>需求文档</a>
      <a href="{root}eval.html"{on_eval}>评测报告</a>
      <a href="{root}product.html">安装使用</a>
      <a href="{root}index.html">项目首页</a>
    </div>
  </div>
</nav>"""

CSS = """
  :root {
    --bg:#f5f6f8; --card:#fff; --line:#e4e7ec; --ink:#1a1d21; --ink2:#5a6169;
    --ink3:#8b929b; --brand:#1a5fb4; --brand-bg:#eef5ff;
  }
  * { box-sizing:border-box; }
  body {
    margin:0; background:var(--bg); color:var(--ink);
    font:15px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Segoe UI",system-ui,sans-serif;
    -webkit-font-smoothing:antialiased;
  }
  a { color:var(--brand); text-decoration:none; }
  a:hover { text-decoration:underline; }

  .nav { position:sticky; top:0; z-index:50; background:rgba(255,255,255,.94);
         backdrop-filter:blur(8px); border-bottom:1px solid var(--line); }
  .nav-in { max-width:1240px; margin:0 auto; padding:0 28px; height:58px;
            display:flex; align-items:center; gap:26px; }
  .brand { display:flex; align-items:center; gap:10px; font-weight:600; font-size:15px; color:var(--ink); }
  .brand:hover { text-decoration:none; }
  .brand i { width:26px; height:26px; border-radius:7px; display:block; flex:none;
             background:linear-gradient(145deg,#2b74cf,#1a5fb4); position:relative; }
  .brand i::after { content:""; position:absolute; left:7px; top:8px; width:11px; height:6px;
                    border-left:2px solid #fff; border-bottom:2px solid #fff; transform:rotate(-45deg); }
  .nav-links { display:flex; gap:22px; margin-left:auto; font-size:14px; }
  .nav-links a { color:var(--ink2); }
  .nav-links a:hover { color:var(--brand); text-decoration:none; }
  .nav-links a.on { color:var(--brand); font-weight:500; }

  .layout { max-width:1240px; margin:0 auto; padding:0 28px;
            display:grid; grid-template-columns:236px minmax(0,1fr); gap:44px; }
  .toc { position:sticky; top:76px; align-self:start; max-height:calc(100vh - 104px);
         overflow-y:auto; padding:26px 0 40px; font-size:13px; }
  .toc-t { font-size:11.5px; letter-spacing:.1em; color:var(--ink3); margin:0 0 10px; }
  .toc a { display:block; padding:3.5px 0; color:var(--ink2); line-height:1.55; }
  .toc a:hover { color:var(--brand); text-decoration:none; }
  .toc a.lv1 { font-weight:600; color:var(--ink); margin-top:12px; }
  .toc a.lv2 { padding-left:13px; font-size:12.5px; color:#6b737d; }

  .doc { background:var(--card); border:1px solid var(--line); border-radius:12px;
         padding:38px 46px 56px; margin:26px 0 70px; min-width:0; }
  .doc h1 { font-size:23px; line-height:1.4; margin:44px 0 16px; padding-top:26px;
            border-top:1px solid var(--line); letter-spacing:-.01em; }
  .doc h1:first-child { margin-top:0; padding-top:0; border-top:0; }
  .doc h2 { font-size:17px; margin:30px 0 10px; line-height:1.5; }
  .doc h3 { font-size:15px; margin:22px 0 8px; color:#33404f; }
  .doc p { margin:11px 0; font-size:14.5px; line-height:1.85; color:#2b3038; }
  .doc ul, .doc ol { margin:11px 0; padding-left:23px; font-size:14.5px; line-height:1.85; color:#2b3038; }
  .doc li { margin:5px 0; }
  .doc li::marker { color:#b9c0ca; }
  .doc b { font-weight:600; }
  .doc code { background:#f1f4f8; padding:1.5px 5px; border-radius:3px;
              font-family:ui-monospace,Consolas,"Courier New",monospace; font-size:12.6px; color:#1f3a5f; }
  .doc pre { background:#f7f8fa; border:1px solid var(--line); border-left:3px solid #b9c9de;
             border-radius:0 6px 6px 0; padding:14px 16px; overflow-x:auto; margin:14px 0; }
  .doc pre code { background:none; padding:0; font-size:12.4px; line-height:1.65; color:#2b3038; }
  .doc blockquote { margin:14px 0; padding:12px 18px; background:#fdf8ee;
                    border-left:3px solid #d0a24c; border-radius:0 6px 6px 0; }
  .doc blockquote p { margin:5px 0; font-size:14px; color:#4a3f2a; }
  .tw { overflow-x:auto; margin:14px 0; border:1px solid var(--line); border-radius:7px; }
  .tw table { border-collapse:collapse; width:100%; font-size:13.3px; min-width:520px; }
  .tw th, .tw td { border-bottom:1px solid var(--line); border-right:1px solid var(--line);
                   padding:8px 12px; text-align:left; vertical-align:top; line-height:1.65; }
  .tw th { background:#f8f9fb; font-weight:600; color:#33404f; white-space:nowrap; }
  .tw tr:last-child td { border-bottom:0; }
  .tw th:last-child, .tw td:last-child { border-right:0; }
  .tw td code { font-size:12.2px; }
  .doc hr { border:0; border-top:1px solid var(--line); margin:26px 0; }

  .pager { display:flex; justify-content:space-between; gap:14px; margin:-40px 0 70px;
           font-size:13.5px; }
  .pager a { color:var(--ink2); }
  .pager a:hover { color:var(--brand); }

  @media (max-width:1000px) {
    .layout { grid-template-columns:1fr; gap:0; padding:0 16px; }
    .toc { position:static; max-height:none; padding:18px 0 0; border-bottom:1px solid var(--line);
           margin-bottom:14px; }
    .toc a.lv2 { display:none; }
    .doc { padding:24px 18px 40px; }
    .nav-in { padding:0 16px; gap:14px; }
    .nav-links { gap:14px; font-size:13px; }
  }

  @media (max-width:760px) {
    .nav-in { gap:10px; padding:0 12px; }
    .brand { flex:none; white-space:nowrap; font-size:14px; }
    .nav-links { gap:12px; overflow-x:auto; white-space:nowrap; font-size:12.5px; }
    .nav-links a { white-space:nowrap; flex:none; }
    .nav-links::-webkit-scrollbar { height:0; }
  }
"""


def inline(s):
    s = H.escape(s)
    s = re.sub(r"`([^`]+)`", r"<code>\1</code>", s)
    s = re.sub(r"\*\*([^*]+)\*\*", r"<b>\1</b>", s)
    s = re.sub(r"(?<!\*)\*([^*]+)\*(?!\*)", r"<i>\1</i>", s)
    s = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r'<a href="\2">\1</a>', s)
    return s


def split_row(line):
    line = line.strip()
    if line.startswith("|"):
        line = line[1:]
    if line.endswith("|"):
        line = line[:-1]
    return [c.strip() for c in line.split("|")]


def is_sep(line):
    t = line.strip()
    return bool(re.match(r"^\|?[\s:\-|]+\|?$", t)) and "-" in t and "|" in t


def slug(text, used):
    """给标题生成稳定锚点：保留中文，去掉标点，重复的加序号"""
    base = re.sub(r"<[^>]+>", "", text)
    base = re.sub(r"[^\w\u4e00-\u9fa5]+", "-", base, flags=re.UNICODE).strip("-").lower()
    base = base or "sec"
    if base in used:
        used[base] += 1
        base = "%s-%d" % (base, used[base])
    else:
        used[base] = 1
    return base


def convert(md):
    """返回 (正文 HTML, 目录条目列表[(级别, 文本, 锚点)])"""
    lines = md.split("\n")
    out, toc, used = [], [], {}
    i, n = 0, len(lines)

    while i < n:
        line = lines[i]
        s = line.strip()

        if not s:
            i += 1
            continue

        # 代码块（优先判断，避免把代码里的 # 当标题）
        if s.startswith("```"):
            i += 1
            buf = []
            while i < n and not lines[i].strip().startswith("```"):
                buf.append(H.escape(lines[i]))
                i += 1
            i += 1
            out.append("<pre><code>" + "\n".join(buf) + "</code></pre>")
            continue

        # 标题
        m = re.match(r"^(#{1,4})\s+(.*)$", s)
        if m:
            lv = len(m.group(1))
            text = m.group(2).strip()
            anchor = slug(text, used)
            if lv <= 2:
                toc.append((lv, re.sub(r"<[^>]+>", "", inline(text)), anchor))
            out.append('<h%d id="%s">%s</h%d>' % (lv, anchor, inline(text), lv))
            i += 1
            continue

        # 分隔线
        if re.match(r"^---+$", s):
            out.append("<hr>")
            i += 1
            continue

        # 表格
        if s.startswith("|") and i + 1 < n and is_sep(lines[i + 1]):
            head = split_row(s)
            i += 2
            rows = []
            while i < n and lines[i].strip().startswith("|"):
                rows.append(split_row(lines[i]))
                i += 1
            html = ['<div class="tw"><table><thead><tr>']
            html += ["<th>%s</th>" % inline(c) for c in head]
            html.append("</tr></thead><tbody>")
            for r in rows:
                html.append("<tr>" + "".join("<td>%s</td>" % inline(c) for c in r) + "</tr>")
            html.append("</tbody></table></div>")
            out.append("".join(html))
            continue

        # 引用
        if s.startswith(">"):
            buf = []
            while i < n and lines[i].strip().startswith(">"):
                buf.append(lines[i].strip()[1:].strip())
                i += 1
            out.append("<blockquote><p>" + "<br>".join(inline(x) for x in buf) + "</p></blockquote>")
            continue

        # 列表（连续同类项合成一个列表）
        if re.match(r"^[-*+]\s+", s) or re.match(r"^\d+\.\s+", s):
            ordered = bool(re.match(r"^\d+\.\s+", s))
            items = []
            while i < n:
                t = lines[i].strip()
                if ordered and re.match(r"^\d+\.\s+", t):
                    items.append(re.sub(r"^\d+\.\s+", "", t))
                elif not ordered and re.match(r"^[-*+]\s+", t):
                    items.append(re.sub(r"^[-*+]\s+", "", t))
                elif not t:
                    # 空行后面还是同类列表就继续
                    j = i + 1
                    while j < n and not lines[j].strip():
                        j += 1
                    if j < n and (re.match(r"^\d+\.\s+", lines[j].strip()) if ordered
                                  else re.match(r"^[-*+]\s+", lines[j].strip())):
                        i = j
                        continue
                    break
                else:
                    break
                i += 1
            tag = "ol" if ordered else "ul"
            out.append("<%s>" % tag + "".join("<li>%s</li>" % inline(x) for x in items) + "</%s>" % tag)
            continue

        # 普通段落（合并到空行为止）
        buf = [s]
        i += 1
        while i < n and lines[i].strip() and not re.match(r"^(#{1,4}\s|```|\||>|[-*+]\s|\d+\.\s|-{3,}$)", lines[i].strip()):
            buf.append(lines[i].strip())
            i += 1
        out.append("<p>" + inline(" ".join(buf)) + "</p>")

    return "\n".join(out), toc


def page(title, md_path, out_name, on_key):
    md = io.open(md_path, encoding="utf-8").read()
    body, toc = convert(md)

    nav = NAV.format(root="", on_prd="", on_eval="")
    if on_key == "prd":
        nav = NAV.format(root="", on_prd=' class="on"', on_eval="")
    else:
        nav = NAV.format(root="", on_prd="", on_eval=' class="on"')

    toc_html = ['<div class="toc"><p class="toc-t">目录</p>']
    for lv, text, anchor in toc:
        # text 已经过 inline() 转义，这里不能再 escape，否则 &quot; 会变成 &amp;quot;
        toc_html.append('<a class="lv%d" href="#%s">%s</a>' % (lv, anchor, text))
    toc_html.append("</div>")

    other = ("eval.html", "评测报告") if on_key == "prd" else ("prd.html", "需求文档")
    pager = (
        '<div class="pager"><a href="index.html">← 项目首页</a>'
        '<a href="%s">%s →</a></div>' % other
    )

    html = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>%s · 表格核对助手</title>
<style>%s</style>
</head>
<body>
%s
<div class="layout">
  %s
  <article class="doc">%s</article>
</div>
%s
</body>
</html>
""" % (H.escape(title), CSS, nav, "".join(toc_html), body, pager)

    io.open(os.path.join(DOCS, out_name), "w", encoding="utf-8", newline="\n").write(html)
    return len(toc)


def main():
    a = page("需求文档", os.path.join(GEN, "PRD_九要素_表格核对助手_v0.22.0.md"), "prd.html", "prd")
    b = page("评测报告", os.path.join(GEN, "评测报告_卡片抽取_50条.md"), "eval.html", "eval")
    print("prd.html 目录项 %d 个" % a)
    print("eval.html 目录项 %d 个" % b)


if __name__ == "__main__":
    main()

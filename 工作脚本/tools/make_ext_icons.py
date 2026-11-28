"""
make_ext_icons.py —— 生成浏览器扩展图标

用 4 倍超采样再缩小，保证 16px 的小图标边缘不糊。
图形：蓝底圆角方块 + 白色对勾（16px 下也认得出，不用中文字）。

用法：
    D:\\python.exe 工作脚本\\tools\\make_ext_icons.py
输出：
    工作脚本\\扩展\\icons\\{16,32,48,128}.png
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parents[1] / "扩展" / "icons"

BG = (24, 95, 165)          # #185FA5，和桌面版主色一致
FG = (255, 255, 255)
SS = 4                      # 超采样倍数


def draw(size: int) -> Image.Image:
    canvas = size * SS
    img = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # 圆角方块（留 1px 边距，避免被裁）
    pad = max(1, round(canvas * 0.035))
    radius = round(canvas * 0.24)
    d.rounded_rectangle(
        [pad, pad, canvas - pad - 1, canvas - pad - 1],
        radius=radius, fill=BG,
    )

    # 对勾：短边在左下，长边甩到右上
    w = max(2, round(canvas * 0.085))          # 线宽
    p1 = (canvas * 0.27, canvas * 0.52)
    p2 = (canvas * 0.44, canvas * 0.69)
    p3 = (canvas * 0.75, canvas * 0.34)
    d.line([p1, p2], fill=FG, width=w, joint="curve")
    d.line([p2, p3], fill=FG, width=w, joint="curve")
    # 补圆头（ImageDraw 的 line 没有 round cap）
    for (x, y) in (p1, p2, p3):
        r = w / 2
        d.ellipse([x - r, y - r, x + r, y + r], fill=FG)

    return img.resize((size, size), Image.LANCZOS)


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    for s in (16, 32, 48, 128):
        p = OUT / f"{s}.png"
        draw(s).save(p)
        print(f"  {p.name}  {p.stat().st_size} bytes")
    print(f"图标已生成到 {OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

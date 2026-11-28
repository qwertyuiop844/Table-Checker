"""
make_fixture.py —— 生成"模拟系统页面"截图，用于离线验证识别链路

真实场景里用户截的是 12345 业务系统页面，为了在没有系统的机器上也能验证，
这里用 Pillow 画一个高度仿真的页面：含标题栏、状态标签栏、表头、多行数据、
底部分页条——**故意留有噪声**，用来检验版面重建能不能正确过滤。

用法：
    D:\\python.exe 工作脚本\\tools\\make_fixture.py
输出：
    生成产物\\示例数据\\系统页面_模拟.png
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from PIL import Image, ImageDraw, ImageFont   # noqa: E402

FONT_DIR = Path("C:/Windows/Fonts")


def _font(name: str, size: int) -> ImageFont.FreeTypeFont:
    for cand in (name, "msyh.ttc", "msyhbd.ttc", "simhei.ttf"):
        p = FONT_DIR / cand
        if p.exists():
            try:
                return ImageFont.truetype(str(p), size)
            except Exception:                 # noqa: BLE001
                continue
    return ImageFont.load_default()


# 模拟系统里的工单（故意让状态措辞、负责人写法有差异，供核对算法检验）
ROWS = [
    ("GD20241126001", "13812345678", "村道排水沟堵塞影响出行", "张建国", "处理中"),
    ("GD20241126002", "13900001111", "自来水停水三天未恢复", "李秀英", "已办结"),
    ("GD20241126003", "13655558888", "低保申请进度查询", "王志强", "待处理"),
    ("GD20241126004", "13711112222", "路灯损坏需要维修", "赵春梅", "已提交"),
    ("GD20241126005", "13522223333", "邻里宅基地界址纠纷", "孙德海", "处理中"),
    ("GD20241126006", "13633334444", "村口垃圾清运不及时", "周长青", "待处理"),
    ("GD20241126007", "13844445555", "农村合作医疗报销咨询", "吴丽娟", "已办结"),
    ("GD20241126008", "13955556666", "灌溉渠年久失修漏水", "郑国平", "处理中"),
    ("GD20241126009", "13066667777", "五保户冬季取暖困难", "冯玉兰", "已提交"),
    ("GD20241126010", "13177778888", "村内道路硬化进度咨询", "陈志远", "处理中"),
    ("GD20241126011", "13288889999", "退耕还林补贴发放查询", "褚明辉", "待处理"),
    ("GD20241126012", "13399990000", "养殖场粪污处理投诉", "卫红梅", "办理中"),
    ("GD20241126013", "13411112222", "小学门口交通拥堵", "蒋文斌", "已办结"),
    ("GD20241126014", "13522223333", "危房改造申请材料咨询", "沈秀珍", "处理中"),
    ("GD20241126015", "13633330000", "水库泄洪预警通知咨询", "韩立新", "已提交"),
    ("GD20241126016", "13744441111", "田间机井损坏无法灌溉", "杨振华", "待处理"),
    ("GD20241126017", "13855552222", "村卫生室药品短缺", "朱桂芳", "处理中"),
    ("GD20241126018", "13966663333", "土地流转合同纠纷调解", "秦建军", "办理中"),
]

COL_X = [40, 260, 440, 800, 990, 1120]
HEADERS = ["工单编号", "来电号码", "诉求内容", "承办单位", "办理状态", "受理时间"]
DATES = ["2024-11-26 09:12", "2024-11-26 09:35", "2024-11-26 10:02", "2024-11-26 10:41"]
COLORS = {
    "处理中": "#B26B00", "办理中": "#B26B00", "待处理": "#1F6FB2",
    "已提交": "#5B7C99", "已办结": "#2E7D32",
}


def build(out_path: str | Path, rows=None, scale: int = 1) -> Path:
    rows = rows or ROWS
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    W = 1280
    header_h, row_h = 34, 34
    top_h = 132                      # 标题 + 工具栏 + 表头
    foot_h = 44
    H = top_h + row_h * len(rows) + foot_h

    img = Image.new("RGB", (W, H), "#ffffff")
    d = ImageDraw.Draw(img)

    f_title = _font("msyhbd.ttc", 20)
    f_tool = _font("msyh.ttc", 14)
    f_head = _font("msyhbd.ttc", 15)
    f_cell = _font("msyh.ttc", 14)
    f_foot = _font("msyh.ttc", 13)

    # 顶部标题条
    d.rectangle([0, 0, W, 46], fill="#1F4E79")
    d.text((24, 12), "12345 便民服务热线工单管理系统", font=f_title, fill="#ffffff")
    d.text((W - 210, 16), "当前用户：志愿者", font=f_tool, fill="#D6E4F0")

    # 状态标签栏（干扰项：不是表格数据）
    d.rectangle([0, 46, W, 86], fill="#F2F6FA")
    labels = ["全部 (18)", "待处理 (4)", "处理中 (8)", "已办结 (3)", "已提交 (3)"]
    x = 24
    for i, lab in enumerate(labels):
        tw = d.textlength(lab, font=f_tool)
        if i == 0:
            d.rectangle([x - 8, 56, x + tw + 8, 78], fill="#1F4E79")
            d.text((x, 59), lab, font=f_tool, fill="#ffffff")
        else:
            d.text((x, 59), lab, font=f_tool, fill="#333333")
        x += tw + 34

    # 表头
    d.rectangle([0, 86, W, 86 + 40], fill="#E4EBF3")
    for h, cx in zip(HEADERS, COL_X):
        d.text((cx, 98), h, font=f_head, fill="#1F2937")
    d.line([0, 126, W, 126], fill="#C7D2DE", width=1)

    # 数据行
    y = top_h
    for i, r in enumerate(rows):
        if i % 2 == 1:
            d.rectangle([0, y, W, y + row_h], fill="#FAFBFD")
        vals = [r[0], r[1], r[2], r[3], r[4], DATES[i % len(DATES)]]
        for j, (v, cx) in enumerate(zip(vals, COL_X)):
            color = "#222222"
            if j == 4:
                color = COLORS.get(v, "#222222")
            fnt = f_cell
            # 诉求内容太长就截断加省略号（更接近真实系统）
            text = v
            if j == 2 and len(text) > 14:
                text = text[:14] + "…"
            d.text((cx, y + 9), text, font=fnt, fill=color)
        d.line([0, y + row_h, W, y + row_h], fill="#ECEFF3", width=1)
        y += row_h

    # 底部分页条（干扰项）
    d.line([0, H - foot_h, W, H - foot_h], fill="#D9E1EA", width=1)
    d.text((24, H - foot_h + 14), f"共 {len(rows)} 条记录    第 1/1 页", font=f_foot, fill="#555555")
    d.text((W - 300, H - foot_h + 14), "上一页  1  下一页   每页 20 条", font=f_foot, fill="#555555")

    if scale != 1:
        img = img.resize((int(W * scale), int(H * scale)), Image.LANCZOS)

    img.save(out_path, "PNG")
    return out_path


if __name__ == "__main__":
    here = Path(__file__).resolve().parents[2]       # 项目根
    out = here / "生成产物" / "示例数据" / "系统页面_模拟.png"
    p = build(out)
    print(f"已生成模拟系统页面：{p}")
    print(f"尺寸：{Image.open(p).size}，数据行：{len(ROWS)}")

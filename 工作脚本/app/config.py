"""
config.py —— 全局配置与路径推导（Lead 独占）

原则：
1. 路径一律从本文件位置推导，不硬编码盘符，换电脑也能跑。
2. 所有"可调参数"集中在这里，UI 设置面板改的就是这份。
3. 用户自定义配置放 `config/user_config.json`，覆盖这里的默认值。
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

# ---------------------------------------------------------------------------
# 路径
# ---------------------------------------------------------------------------
APP_DIR = Path(__file__).resolve().parent          # .../工作脚本/app
SCRIPTS_DIR = APP_DIR.parent                       # .../工作脚本
PROJECT_ROOT = SCRIPTS_DIR.parent                  # .../excel核对助手
VENDOR_DIR = SCRIPTS_DIR / "vendor"
ASSETS_DIR = SCRIPTS_DIR / "assets"
CONFIG_DIR = SCRIPTS_DIR / "config"
TESTS_DIR = SCRIPTS_DIR / "tests"
TOOLS_DIR = SCRIPTS_DIR / "tools"

OUTPUT_DIR = PROJECT_ROOT / "生成产物"
EXAMPLE_DIR = OUTPUT_DIR / "示例数据"
REPORT_DIR = OUTPUT_DIR / "核对报告"
CAPTURE_DIR = OUTPUT_DIR / "截图"
PACKAGE_DIR = OUTPUT_DIR / "打包"
LOG_DIR = OUTPUT_DIR / "logs"
PORTFOLIO_DIR = PROJECT_ROOT / "作品集"

USER_CONFIG_PATH = CONFIG_DIR / "user_config.json"

# 依赖 vendor 目录里的 openpyxl
if str(VENDOR_DIR) not in sys.path:
    sys.path.insert(0, str(VENDOR_DIR))


def ensure_dirs() -> None:
    """确保所有输出目录存在。程序启动时调一次。"""
    for d in (OUTPUT_DIR, EXAMPLE_DIR, REPORT_DIR, CAPTURE_DIR, PACKAGE_DIR,
              LOG_DIR, CONFIG_DIR, ASSETS_DIR):
        d.mkdir(parents=True, exist_ok=True)


# ---------------------------------------------------------------------------
# 默认配置
# ---------------------------------------------------------------------------
DEFAULTS: dict = {
    # ---- UI ----
    # 注意：面板实际尺寸以 app/ui/panel.py 的 PANEL_W / PANEL_H 为准，
    # 这里只是镜像一份方便查看，改尺寸请改那两个常量。
    "ui": {
        "ball_size": 52,              # 悬浮球直径(px)
        "ball_alpha": 0.97,           # 悬浮球不透明度
        "panel_width": 432,
        "panel_height": 682,
        "snap_distance": 28,          # 距离屏幕边缘多少 px 内自动吸附
        "always_on_top": True,
        "start_corner": "right",      # right / left
        "theme": "light",             # light / dark
        "font_family": "Microsoft YaHei UI",
    },

    # ---- OCR ----
    "ocr": {
        "language": "zh-Hans-CN",
        "timeout_sec": 25.0,
        "warmup_on_start": True,
        "max_side": 4000,             # 放大后的像素上限（WinRT 上限 10000）
        # 自适应放大：先 1x 探出实际字高，再按目标字高反推倍数。
        # 写死倍数是踩过的坑：14px 字放大 2 倍后仅 28px，OCR 恰好在这个
        # 尺寸上不稳定，「待处理」5 处只认出 1 处（详见 Eval_Log E04）。
        "auto_upscale": True,
        "target_text_px": 34.0,       # 目标字高：34px 左右汉字最稳
        "max_upscale": 4.0,
        # 分条识别：整页太高时引擎会把整行拼成一条长文本，中间的短词被吞。
        "band_trigger_px": 700,       # 超过这个高度才分条
        "band_height_px": 420,        # 每条高度（原图像素）
        "band_overlap": 0.18,         # 相邻条的重叠比例
        # 以下两个是 1x 路径的历史参数，保留兼容，正常流程不再使用
        "upscale_small_width": 1800,
        "upscale_factor": 2.0,
        "upscale_mid_width": 2800,
        "upscale_mid_factor": 1.5,
    },

    # ---- 版面重建 ----
    "layout": {
        "row_cluster_ratio": 0.6,     # y 聚类阈值 = 行高 × 该值
        "col_cluster_ratio": 1.2,     # x 聚类阈值 = 字宽 × 该值
        "min_row_confidence": 0.35,   # 低于此置信度的行丢弃
    },

    # ---- 核对 ----
    "reconcile": {
        "fuzzy_order_id_threshold": 0.85,   # 工单号模糊匹配阈值
        "fuzzy_subject_threshold": 0.62,    # 事项文本模糊阈值
        "ambiguous_zone": [0.60, 0.85],     # 此区间判为"存疑"而非硬判
        "compare_fields": ["status", "owner", "subject", "phone"],
        "ignore_status_whitespace": True,
        "status_equivalence": {
            # 系统与台账对同一状态的措辞可能不同，视作等价
            "处理中": ["办理中", "处理中", "进行中", "在办"],
            "已办结": ["已办结", "办结", "已完成", "完成", "已归档", "归档"],
            "待处理": ["待处理", "未处理", "待受理", "待办"],
            "已提交": ["已提交", "已上报", "已报送", "提交"],
        },
    },

    # ---- 台账 ----
    "ledger": {
        "default_sheet": None,        # None = 用活动表
        "header_scan_rows": 12,       # 表头探测扫描行数
        "max_rows": 5000,
    },

    # ---- 日志 ----
    "log": {
        "level": "INFO",
        "max_bytes": 1_048_576,
        "backup_count": 5,
    },
}


def _deep_merge(base: dict, override: dict) -> dict:
    """递归合并：override 覆盖 base，dict 类型递归。"""
    out = dict(base)
    for k, v in (override or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def load_config(path: str | Path | None = None) -> dict:
    """
    读配置。优先顺序：显式 path > config/user_config.json > 内置默认。
    配置文件缺失或损坏都不抛异常（只记 warning），保证程序永远能启动。
    """
    cfg = json.loads(json.dumps(DEFAULTS))   # 深拷贝
    p = Path(path) if path else USER_CONFIG_PATH
    if p.exists():
        try:
            user = json.loads(p.read_text(encoding="utf-8"))
            cfg = _deep_merge(cfg, user)
        except Exception as exc:      # noqa: BLE001 - 配置坏了也要能跑
            cfg["_config_warning"] = f"配置文件解析失败，已使用默认值：{exc}"
    return cfg


def save_config(cfg: dict, path: str | Path | None = None) -> Path:
    """保存配置（自动去掉以 _ 开头的运行时字段）。"""
    p = Path(path) if path else USER_CONFIG_PATH
    p.parent.mkdir(parents=True, exist_ok=True)
    clean = {k: v for k, v in cfg.items() if not str(k).startswith("_")}
    p.write_text(json.dumps(clean, ensure_ascii=False, indent=2), encoding="utf-8")
    return p


def find_python() -> str:
    """当前解释器路径（用于生成启动快捷方式）。"""
    return sys.executable


def find_powershell() -> str:
    """
    WinRT OCR 必须用 Windows PowerShell 5.1，不能用 pwsh 7。
    返回 powershell.exe 绝对路径。
    """
    cand = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    if cand.exists():
        return str(cand)
    return "powershell.exe"


if __name__ == "__main__":   # 自检：python -m app.config
    ensure_dirs()
    print("PROJECT_ROOT :", PROJECT_ROOT)
    print("SCRIPTS_DIR  :", SCRIPTS_DIR)
    print("VENDOR_DIR   :", VENDOR_DIR, VENDOR_DIR.exists())
    print("OUTPUT_DIR   :", OUTPUT_DIR, OUTPUT_DIR.exists())
    print("powershell   :", find_powershell())
    try:
        import openpyxl
        print("openpyxl     :", openpyxl.__version__)
    except Exception as exc:      # noqa: BLE001
        print("openpyxl     : 缺失 ->", exc)

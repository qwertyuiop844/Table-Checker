"""
ocr —— 屏幕识别子模块

对外只暴露这几件事：
    capture       截图（全屏/框选）
    winrt_bridge  Windows 内置 OCR 调用
    layout        把散落的文字块还原成表格
    extract       从表格抽出工单记录
"""

from .capture import (
    Box,
    set_dpi_aware,
    get_screen_size,
    get_virtual_screen_rect,
    save_capture,
    grab_fullscreen,
    grab_region,
    grab_for_ocr,
)
from .winrt_bridge import OcrBridge, OcrError, recognize_once
from .layout import build_grid, detect_header, merge_into_rows
from .extract import extract_orders

__all__ = [
    "Box", "set_dpi_aware", "get_screen_size", "get_virtual_screen_rect",
    "save_capture", "grab_fullscreen", "grab_region", "grab_for_ocr",
    "OcrBridge", "OcrError", "recognize_once",
    "build_grid", "detect_header", "merge_into_rows",
    "extract_orders",
]

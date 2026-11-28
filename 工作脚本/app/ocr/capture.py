"""
capture.py —— 屏幕捕获

职责：把屏幕（全屏或用户框选区域）抓成 PNG，供 OCR 使用。

要点：
1. 必须做 DPI 感知，否则在缩放屏上 tkinter 给的坐标和 ImageGrab 的像素对不上。
2. 截图只落在本地 生成产物/截图/，不往任何地方上传。
3. 大图按 config.ocr.max_side 等比缩小（WinRT 上限 10000，但太大也慢）。
"""

from __future__ import annotations

import ctypes
import os
import time
from pathlib import Path
from typing import Optional, Tuple

from PIL import Image, ImageGrab

from .. import config

Box = Tuple[int, int, int, int]   # (left, top, right, bottom)，物理像素

_dpi_done = False


def set_dpi_aware() -> bool:
    """
    让本进程成为 DPI 感知进程。返回是否成功。
    必须在创建任何窗口、任何截图之前调用，且只需调一次。
    """
    global _dpi_done
    if _dpi_done:
        return True
    if os.name != "nt":
        _dpi_done = True
        return False

    ok = False
    # 优先 per-monitor v2（Win10 1703+），再退 per-monitor，再退 system
    try:
        # SetProcessDpiAwarenessContext(-4) = PER_MONITOR_AWARE_V2
        ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        ok = True
    except Exception:                        # noqa: BLE001
        pass
    if not ok:
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(2)   # PER_MONITOR
            ok = True
        except Exception:                    # noqa: BLE001
            pass
    if not ok:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
            ok = True
        except Exception:                    # noqa: BLE001
            pass
    _dpi_done = True
    return ok


def get_screen_size() -> Tuple[int, int]:
    """返回主屏物理像素宽高。"""
    set_dpi_aware()
    if os.name == "nt":
        try:
            user32 = ctypes.windll.user32
            return int(user32.GetSystemMetrics(0)), int(user32.GetSystemMetrics(1))
        except Exception:                    # noqa: BLE001
            pass
    img = ImageGrab.grab()
    return img.size


def get_virtual_screen_rect() -> Box:
    """返回整个虚拟桌面（含多显示器）的边界。"""
    set_dpi_aware()
    if os.name == "nt":
        try:
            user32 = ctypes.windll.user32
            x = user32.GetSystemMetrics(76)      # SM_XVIRTUALSCREEN
            y = user32.GetSystemMetrics(77)      # SM_YVIRTUALSCREEN
            w = user32.GetSystemMetrics(78)      # SM_CXVIRTUALSCREEN
            h = user32.GetSystemMetrics(79)      # SM_CYVIRTUALSCREEN
            if w and h:
                return (int(x), int(y), int(x + w), int(y + h))
        except Exception:                    # noqa: BLE001
            pass
    w, h = get_screen_size()
    return (0, 0, w, h)


def _shrink(img: Image.Image, max_side: int) -> Tuple[Image.Image, list[str]]:
    """等比缩小到最长边 <= max_side。返回 (图, warnings)。"""
    warnings: list[str] = []
    w, h = img.size
    longest = max(w, h)
    if longest <= max_side:
        return img, warnings
    scale = max_side / float(longest)
    nw, nh = max(1, int(w * scale)), max(1, int(h * scale))
    warnings.append(f"图片过大({w}×{h})，已等比缩小到 {nw}×{nh} 再识别")
    return img.resize((nw, nh), Image.LANCZOS), warnings


def save_capture(img: Image.Image, out_dir: str | Path | None = None,
                 tag: str = "") -> str:
    """把截图存到 生成产物/截图/，返回绝对路径。"""
    d = Path(out_dir) if out_dir else config.CAPTURE_DIR
    d.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d_%H%M%S")
    ms = int((time.time() % 1) * 1000)
    name = f"cap_{stamp}_{ms:03d}"
    if tag:
        safe = "".join(ch for ch in tag if ch.isalnum() or ch in "-_")[:24]
        if safe:
            name += f"_{safe}"
    path = d / f"{name}.png"
    img.save(path, "PNG")
    return str(path.resolve())


def grab_fullscreen(max_side: Optional[int] = None,
                    out_dir: str | Path | None = None,
                    tag: str = "full") -> Tuple[Image.Image, str, list[str]]:
    """
    抓整个虚拟桌面。
    返回 (图片, 保存路径, warnings)。图片可能是缩小后的。
    """
    set_dpi_aware()
    box = get_virtual_screen_rect()
    img = ImageGrab.grab(bbox=box, all_screens=True)
    if img.mode != "RGB":
        img = img.convert("RGB")
    limit = max_side or 4000
    img_out, warnings = _shrink(img, limit)
    path = save_capture(img_out, out_dir, tag)
    if img_out is not img:
        warnings.append("注意：缩放后坐标以缩放图为基准，框选时请用同一比例")
    return img_out, path, warnings


def grab_region(box: Box, max_side: Optional[int] = None,
                out_dir: str | Path | None = None,
                tag: str = "region") -> Tuple[Image.Image, str, list[str]]:
    """
    抓指定区域。box=(left, top, right, bottom)，物理像素。
    box 会与虚拟桌面取交集，避免越界报错。
    """
    set_dpi_aware()
    vx, vy, vx2, vy2 = get_virtual_screen_rect()
    left, top, right, bottom = box
    left, right = max(left, vx), min(right, vx2)
    top, bottom = max(top, vy), min(bottom, vy2)
    if right - left < 4 or bottom - top < 4:
        raise ValueError(f"选区太小或超出屏幕范围：{box}")

    img = ImageGrab.grab(bbox=(left, top, right, bottom), all_screens=True)
    if img.mode != "RGB":
        img = img.convert("RGB")
    limit = max_side or 4000
    img_out, warnings = _shrink(img, limit)
    path = save_capture(img_out, out_dir, tag)
    return img_out, path, warnings


def grab_for_ocr(box: Optional[Box] = None,
                 out_dir: str | Path | None = None,
                 tag: str = "") -> Tuple[str, Tuple[int, int], list[str]]:
    """
    一步到位：截图并落盘，返回 (文件路径, 原图尺寸, warnings)。
    box=None 表示全屏。
    """
    if box is None:
        img, path, warns = grab_fullscreen(out_dir=out_dir, tag=tag or "full")
    else:
        img, path, warns = grab_region(box, out_dir=out_dir, tag=tag or "region")
    return path, img.size, warns


__all__ = [
    "Box", "set_dpi_aware", "get_screen_size", "get_virtual_screen_rect",
    "save_capture", "grab_fullscreen", "grab_region", "grab_for_ocr",
]

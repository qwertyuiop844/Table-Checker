"""
ui.py —— 给端到端测试用的最小 UI 自动化

之前用 SendInput 直接打字踩过坑：文字打进了别的窗口。
原因是没确认前台窗口是谁。所以这里的 type 命令会先校验前台窗口标题，
对不上就拒绝输入，宁可不做也不乱打字。

用法（所有坐标都是物理像素）：
    python ui.py list                      列出可见窗口
    python ui.py activate <标题片段>        激活并校验
    python ui.py foreground                打印当前前台窗口标题
    python ui.py click <x> <y>             左键点击
    python ui.py type <b64> [标题片段]      输入文字（b64 避免命令行编码问题）
    python ui.py key <name>                按特殊键：enter / tab / esc / pagedown
    python ui.py shot <输出路径> [x1 y1 x2 y2]  截图
"""

from __future__ import annotations

import base64
import ctypes
import sys
import time
from ctypes import wintypes

user32 = ctypes.windll.user32
user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))

ULONG_PTR = ctypes.c_size_t


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD), ("dwExtraInfo", ULONG_PTR),
    ]


class INPUT(ctypes.Structure):
    class _I(ctypes.Union):
        _fields_ = [("ki", KEYBDINPUT), ("pad", ctypes.c_byte * 32)]

    _anonymous_ = ("_i",)
    _fields_ = [("type", wintypes.DWORD), ("_i", _I)]


ENUM_CB = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)


def visible_windows() -> list[tuple[int, str]]:
    out: list[tuple[int, str]] = []

    def cb(hwnd, _lp):
        if not user32.IsWindowVisible(hwnd):
            return True
        n = user32.GetWindowTextLengthW(hwnd)
        if n:
            buf = ctypes.create_unicode_buffer(n + 1)
            user32.GetWindowTextW(hwnd, buf, n + 1)
            if buf.value.strip():
                out.append((hwnd, buf.value))
        return True

    user32.EnumWindows(ENUM_CB(cb), 0)
    return out


def foreground_title() -> str:
    h = user32.GetForegroundWindow()
    n = user32.GetWindowTextLengthW(h)
    if not n:
        return ""
    buf = ctypes.create_unicode_buffer(n + 1)
    user32.GetWindowTextW(h, buf, n + 1)
    return buf.value


def find(part: str) -> list[tuple[int, str]]:
    return [(h, t) for h, t in visible_windows() if part in t]


def activate(hwnd: int) -> bool:
    user32.ShowWindow(hwnd, 9)          # SW_RESTORE
    user32.SetForegroundWindow(hwnd)
    time.sleep(0.45)
    return user32.GetForegroundWindow() == hwnd


def click(x: int, y: int) -> None:
    user32.SetCursorPos(x, y)
    time.sleep(0.18)
    user32.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.06)
    user32.mouse_event(0x0004, 0, 0, 0, 0)


def _send_char(ch: str, flags: int) -> None:
    inp = INPUT()
    inp.type = 1
    inp.ki.wVk = 0
    inp.ki.wScan = ord(ch)
    inp.ki.dwFlags = flags
    user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))


def type_text(text: str) -> None:
    for ch in text:
        _send_char(ch, 4)       # KEYEVENTF_UNICODE
        _send_char(ch, 6)       # + KEYUP
        time.sleep(0.006)


SPECIAL = {"enter": 0x0D, "tab": 0x09, "esc": 0x1B, "space": 0x20,
           "pagedown": 0x22, "pageup": 0x21, "backspace": 0x08}


def press(name: str) -> None:
    vk = SPECIAL.get(name.lower())
    if vk is None:
        raise SystemExit(f"未知键：{name}")
    user32.keybd_event(vk, 0, 0, 0)
    time.sleep(0.04)
    user32.keybd_event(vk, 0, 2, 0)


def shot(path: str, box: tuple[int, int, int, int] | None = None) -> None:
    from PIL import ImageGrab

    img = ImageGrab.grab(all_screens=True)
    if box:
        img = img.crop(box)
    img.save(path)
    print(f"截图 {path}  {img.size}")


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__)
        return 1
    cmd = argv[1]

    if cmd == "list":
        for h, t in visible_windows():
            print(f"{h}\t{t}")
        return 0

    if cmd == "foreground":
        print(foreground_title())
        return 0

    if cmd == "activate":
        targets = find(argv[2])
        if not targets:
            print(f"没找到标题含「{argv[2]}」的窗口")
            return 2
        hwnd, title = targets[0]
        ok = activate(hwnd)
        print(f"{'✓' if ok else '✗'} 已激活 {hwnd} {title}")
        return 0 if ok else 3

    if cmd == "click":
        click(int(argv[2]), int(argv[3]))
        print(f"点击 ({argv[2]}, {argv[3]})")
        return 0

    if cmd == "type":
        text = base64.b64decode(argv[2]).decode("utf-8")
        expect = argv[3] if len(argv) > 3 else None
        if expect:
            fg = foreground_title()
            if expect not in fg:
                print(f"拒绝输入：当前前台是「{fg}」，不是含「{expect}」的窗口")
                return 4
        type_text(text)
        print(f"已输入 {len(text)} 个字符")
        return 0

    if cmd == "key":
        press(argv[2])
        print(f"按键 {argv[2]}")
        return 0

    if cmd == "shot":
        box = None
        if len(argv) >= 6:
            box = (int(argv[3]), int(argv[4]), int(argv[5]), int(argv[6]))
        shot(argv[2], box)
        return 0

    print(f"未知命令：{cmd}")
    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

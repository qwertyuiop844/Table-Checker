"""
winrt_bridge.py —— Windows 内置 OCR（Windows.Media.Ocr）调用桥

为什么要绕一圈 PowerShell：
    本机 Python 环境没有 winsdk/winrt 包，且网络不通装不了。而 Windows 10/11
    自带的 OCR 引擎质量很好（简中准确率实测可用），只能通过 WinRT 投影调用。
    PowerShell 5.1 原生支持 WinRT 投影，pwsh 7 **不支持**，所以必须用
    C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe。

进程模型：
    一个常驻 powershell 子进程当 worker。Python 通过 stdin/stdout 发请求收结果。
    这样做是因为单次 OCR 只要 ~76ms，但进程启动要 1~2 秒——常驻能把冷启动
    摊到整个会话。

编码：
    中文路径和中文识别结果**全部走 base64**，彻底避开 Windows 控制台编码坑。

协议（每行一条，行内字段用空格分隔）：
    P -> W   READY                      （worker 启动完成）
    P -> W   OCR <base64(utf8 图片路径)>
    P -> W   PING
    P -> W   QUIT
    W -> P   READY
    W -> P   OK <base64(utf8 json)>     （OCR 结果 / PONG）
    W -> P   ERR <base64(utf8 错误信息)>
"""

from __future__ import annotations

import atexit
import base64
import json
import os
import queue
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Optional

from .. import config
from ..contracts import OcrLine, OcrResult, Word


class OcrError(RuntimeError):
    """OCR 相关失败，message 是给人看的中文提示。"""


# ---------------------------------------------------------------------------
# worker 脚本（首次使用时以 UTF-8 BOM 落盘，PowerShell 5.1 才能正确读中文）
# ---------------------------------------------------------------------------
_WORKER_PS1 = r'''
$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch { }

function Send-B64($prefix, $text) {
  $b = [System.Text.Encoding]::UTF8.GetBytes([string]$text)
  $s = [Convert]::ToBase64String($b)
  [Console]::Out.WriteLine("$prefix $s")
  [Console]::Out.Flush()
}

function B64-ToUtf8($s) {
  return [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s))
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null
  [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
  [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null

  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]

  function Await($op, $type) {
    $t = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
    $t.Wait(-1) | Out-Null
    return $t.Result
  }

  $langTag = $env:DSH_OCR_LANG
  if ([string]::IsNullOrWhiteSpace($langTag)) { $langTag = 'zh-Hans-CN' }
  $engine = $null
  try {
    $lang = [Windows.Globalization.Language]::new($langTag)
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
  } catch { $engine = $null }
  if ($null -eq $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  }
  if ($null -eq $engine) {
    Send-B64 'ERR' '无法创建 OCR 引擎：系统可能没有安装中文OCR语言包'
    exit 1
  }

  # 预热：识别一张 1x1 白图，把首次加载的开销吃掉
  try {
    $tiny = Join-Path $env:TEMP 'dsh_ocr_warmup.png'
    Add-Type -AssemblyName System.Drawing
    $bmp = New-Object System.Drawing.Bitmap 8, 8
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.Clear([System.Drawing.Color]::White)
    $g.Dispose()
    $bmp.Save($tiny, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    $fs0 = [System.IO.File]::OpenRead($tiny)
    $ras0 = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($fs0)
    $dec0 = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras0)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $sb0 = Await ($dec0.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $null = Await ($engine.RecognizeAsync($sb0)) ([Windows.Media.Ocr.OcrResult])
    $fs0.Dispose()
  } catch { }

  [Console]::Out.WriteLine('READY')
  [Console]::Out.Flush()
} catch {
  Send-B64 'ERR' ("OCR worker 初始化失败: " + $_.Exception.Message)
  exit 1
}

$maxDim = [int][Windows.Media.Ocr.OcrEngine]::MaxImageDimension

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line.Length -eq 0) { continue }

  if ($line -eq 'QUIT') { break }
  if ($line -eq 'PING') { Send-B64 'OK' '{"pong":true}'; continue }

  if (-not $line.StartsWith('OCR ')) {
    Send-B64 'ERR' "未知指令: $line"
    continue
  }

  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    $path = B64-ToUtf8 $line.Substring(4)
    if (-not [System.IO.File]::Exists($path)) { throw "图片不存在: $path" }

    $fs = $null; $ras = $null
    try {
      $fs = [System.IO.File]::OpenRead($path)
      $ras = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($fs)
      $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $iw = $decoder.PixelWidth
      $ih = $decoder.PixelHeight
      $bmp = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      $result = Await ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
    } finally {
      if ($ras) { $ras.Dispose() }
      if ($fs) { $fs.Dispose() }
    }

    $lines = @()
    foreach ($ln in $result.Lines) {
      $ws = @()
      foreach ($wd in $ln.Words) {
        $r = $wd.BoundingRect
        $ws += [ordered]@{
          text = [string]$wd.Text
          x = [math]::Round([double]$r.X, 2)
          y = [math]::Round([double]$r.Y, 2)
          w = [math]::Round([double]$r.Width, 2)
          h = [math]::Round([double]$r.Height, 2)
        }
      }
      $lines += [ordered]@{ text = [string]$ln.Text; words = $ws }
    }

    $sw.Stop()
    $payload = [ordered]@{
      ok = $true
      image_width = [int]$iw
      image_height = [int]$ih
      elapsed_ms = [double]$sw.ElapsedMilliseconds
      engine = "Windows.Media.Ocr/$langTag"
      max_dimension = $maxDim
      lines = $lines
    }
    Send-B64 'OK' ($payload | ConvertTo-Json -Depth 8 -Compress)
  } catch {
    Send-B64 'ERR' ("识别失败: " + $_.Exception.Message)
  }
}
'''


def _write_worker_script(path: Path) -> Path:
    """以 UTF-8 with BOM 写 worker 脚本（PowerShell 5.1 需要 BOM 才认中文）。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8-sig", newline="\r\n") as f:
        f.write(_WORKER_PS1)
    return path


def _b64(text: str) -> str:
    return base64.b64encode(text.encode("utf-8")).decode("ascii")


def _unb64(text: str) -> str:
    return base64.b64decode(text.encode("ascii")).decode("utf-8", errors="replace")


def _image_size(path: str) -> tuple[int, int]:
    try:
        from PIL import Image
        with Image.open(path) as im:
            return int(im.width), int(im.height)
    except Exception:                         # noqa: BLE001
        return (0, 0)


def auto_scale_for(path: str) -> float:
    """
    根据图片宽度决定放大倍数。

    为什么必须放大：业务系统表格字号只有 12~14px，OCR 引擎在这个尺寸上
    对形近字判断很差。实测 1280 宽的模拟系统页，1x 时表头"工单编号"根本
    认不出；2x 后能认出"工弟编号"，再配合模糊别名匹配就能落到正确字段。
    """
    cfg = config.DEFAULTS["ocr"]
    if not cfg.get("auto_upscale", True):
        return 1.0
    w, _h = _image_size(path)
    if w <= 0:
        return 1.0
    if w < int(cfg["upscale_small_width"]):
        s = float(cfg["upscale_factor"])
    elif w < int(cfg["upscale_mid_width"]):
        s = float(cfg["upscale_mid_factor"])
    else:
        s = 1.0
    # 不超过引擎上限（留一点余量）
    limit = float(cfg.get("max_side", 4000))
    s = min(s, limit / float(w))
    return round(s, 3) if s > 1.0 else 1.0


def _upscale_to_temp(path: str, scale: float) -> tuple[str, str]:
    """把图片放大到临时文件。返回 (临时路径, 实际使用的路径)。"""
    from PIL import Image
    with Image.open(path) as im:
        nw = max(1, int(im.width * scale))
        nh = max(1, int(im.height * scale))
        resample = Image.LANCZOS
        big = im.resize((nw, nh), resample)
        fd, tmp = tempfile.mkstemp(prefix="dsh_ocr_up_", suffix=".png")
        os.close(fd)
        big.save(tmp, "PNG")
    return tmp, tmp


class OcrBridge:
    """
    常驻 OCR worker 的 Python 客户端。

        bridge = OcrBridge()
        bridge.warmup()                 # 拉起进程（约 1~2s）
        result = bridge.recognize(png)  # 约 80~200ms
        bridge.close()
    """

    def __init__(self, ps1_path: str | Path | None = None,
                 timeout: float = 25.0,
                 language: str | None = None):
        self.timeout = float(timeout)
        self.language = language or config.DEFAULTS["ocr"]["language"]
        self._ps1_path = Path(ps1_path) if ps1_path else (
            config.SCRIPTS_DIR / "tools" / "winrt_ocr_worker.ps1"
        )
        self._proc: Optional[subprocess.Popen] = None
        self._q: "queue.Queue[Optional[str]]" = queue.Queue()
        self._reader: Optional[threading.Thread] = None
        self._lock = threading.Lock()
        self._ready = False
        self._last_error = ""
        self._closed = False
        atexit.register(self.close)

    # -- 进程管理 ----------------------------------------------------------
    @property
    def is_ready(self) -> bool:
        return self._ready and self._proc is not None and self._proc.poll() is None

    def _spawn(self) -> None:
        if self.is_ready:
            return
        self._kill()
        _write_worker_script(self._ps1_path)

        ps = config.find_powershell()
        if not Path(ps).exists() and ps == "powershell.exe":
            raise OcrError("找不到 powershell.exe，无法调用 Windows 内置 OCR")

        env = dict(os.environ)
        env["DSH_OCR_LANG"] = self.language
        env["PYTHONIOENCODING"] = "utf-8"

        creationflags = 0
        if os.name == "nt":
            creationflags = 0x08000000   # CREATE_NO_WINDOW，避免弹黑框

        try:
            self._proc = subprocess.Popen(
                [ps, "-NoProfile", "-NoLogo", "-ExecutionPolicy", "Bypass",
                 "-File", str(self._ps1_path)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                env=env,
                creationflags=creationflags,
            )
        except Exception as exc:              # noqa: BLE001
            raise OcrError(f"无法启动 OCR worker 进程：{exc}") from exc

        self._q = queue.Queue()

        def _pump():
            proc = self._proc
            try:
                assert proc is not None and proc.stdout is not None
                for raw in proc.stdout:
                    self._q.put(raw.rstrip("\r\n"))
            except Exception:                 # noqa: BLE001
                pass
            finally:
                self._q.put(None)             # 结束哨兵

        self._reader = threading.Thread(target=_pump, name="ocr-reader", daemon=True)
        self._reader.start()

        line = self._read_line(timeout=min(20.0, self.timeout + 10))
        if line is None:
            err = self._drain_stderr()
            self._kill()
            raise OcrError(f"OCR worker 启动超时或异常退出。{err}".strip())
        if line.startswith("ERR "):
            msg = _unb64(line[4:])
            self._kill()
            raise OcrError(msg)
        if line.strip() != "READY":
            # 兼容：可能有杂项输出，继续找 READY
            deadline = time.time() + 10
            while time.time() < deadline:
                nxt = self._read_line(timeout=3)
                if nxt is None:
                    break
                if nxt.strip() == "READY":
                    break
        self._ready = True

    def _read_line(self, timeout: float) -> Optional[str]:
        try:
            return self._q.get(timeout=timeout)
        except queue.Empty:
            return None

    def _drain_stderr(self) -> str:
        if self._proc is None or self._proc.stderr is None:
            return ""
        try:
            if self._proc.poll() is not None:
                data = self._proc.stderr.read() or ""
                return data.strip()[:800]
        except Exception:                     # noqa: BLE001
            pass
        return ""

    def _send(self, line: str) -> None:
        if self._proc is None or self._proc.stdin is None:
            raise OcrError("OCR worker 未启动")
        try:
            self._proc.stdin.write(line + "\n")
            self._proc.stdin.flush()
        except Exception as exc:              # noqa: BLE001
            raise OcrError(f"向 OCR worker 发送指令失败：{exc}") from exc

    def _kill(self) -> None:
        self._ready = False
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            if proc.stdin:
                try:
                    proc.stdin.write("QUIT\n")
                    proc.stdin.flush()
                except Exception:             # noqa: BLE001
                    pass
            proc.wait(timeout=2.0)
        except Exception:                     # noqa: BLE001
            try:
                proc.kill()
            except Exception:                 # noqa: BLE001
                pass

    # -- 公共 API ----------------------------------------------------------
    def warmup(self) -> bool:
        """拉起 worker 并预热引擎。成功返回 True，失败抛 OcrError。"""
        with self._lock:
            self._spawn()
        return True

    def ping(self) -> bool:
        with self._lock:
            if not self.is_ready:
                return False
            try:
                self._send("PING")
                line = self._read_line(timeout=3)
                return bool(line and line.startswith("OK "))
            except OcrError:
                return False

    def recognize(self, image_path: str | Path,
                  scale: float | None = None) -> OcrResult:
        """
        识别一张图片。失败抛 OcrError（中文 message）。
        会自动重启一次已死的 worker。

        scale=None 表示按图片宽度自动决定放大倍数（见 auto_scale_for）。
        返回值里的坐标**永远是原图像素坐标**（放大造成的偏移已还原）。
        """
        if self._closed:
            raise OcrError("OCR 桥已关闭")
        p = str(Path(image_path).resolve())
        if not Path(p).exists():
            raise OcrError(f"找不到待识别图片：{p}")

        applied = float(scale) if scale else auto_scale_for(p)
        work_path, tmp_path = p, None
        if applied > 1.0:
            try:
                tmp_path, work_path = _upscale_to_temp(p, applied)
            except Exception:                 # noqa: BLE001
                applied, work_path, tmp_path = 1.0, p, None

        try:
            with self._lock:
                if not self.is_ready:
                    self._spawn()
                try:
                    return self._recognize_locked(work_path, p, applied)
                except OcrError:
                    # worker 可能崩了 —— 重启再试一次
                    if not self.is_ready:
                        self._spawn()
                        return self._recognize_locked(work_path, p, applied)
                    raise
        finally:
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except Exception:             # noqa: BLE001
                    pass

    def _recognize_locked(self, path: str, original_path: str,
                          scale: float = 1.0) -> OcrResult:
        self._send("OCR " + _b64(path))
        line = self._read_line(timeout=self.timeout)
        if line is None:
            self._last_error = "OCR 超时"
            self._kill()
            raise OcrError(
                f"识别超时（>{self.timeout:.0f}秒）。可能是图片太大，"
                f"尝试只框选表格区域重新识别。"
            )
        if line.startswith("ERR "):
            msg = _unb64(line[4:])
            self._last_error = msg
            raise OcrError(msg)
        if not line.startswith("OK "):
            self._last_error = f"异常输出: {line[:200]}"
            raise OcrError(f"OCR 返回了无法解析的内容：{line[:200]}")

        try:
            payload = json.loads(_unb64(line[3:]))
        except Exception as exc:              # noqa: BLE001
            raise OcrError(f"OCR 结果解析失败：{exc}") from exc

        inv = (1.0 / scale) if scale > 1.0 else 1.0
        lines: list[OcrLine] = []
        for ld in payload.get("lines", []) or []:
            words = []
            for wd in ld.get("words", []) or []:
                try:
                    words.append(Word(
                        text=str(wd.get("text", "")),
                        x=float(wd.get("x", 0)) * inv,
                        y=float(wd.get("y", 0)) * inv,
                        w=float(wd.get("w", 0)) * inv,
                        h=float(wd.get("h", 0)) * inv,
                    ))
                except (TypeError, ValueError):
                    continue
            words = [w for w in words if w.w > 0 and w.h > 0]
            if words:
                lines.append(OcrLine(text=str(ld.get("text", "")), words=words))

        warnings: list[str] = []
        if scale > 1.0:
            warnings.append(f"小字号增强：已放大 {scale:g} 倍识别，坐标已还原")
        if not lines:
            warnings.append("OCR 没有识别到任何文字，请检查截图区域是否包含表格")
        if payload.get("max_dimension"):
            mw = int(payload["max_dimension"])
            if int(payload.get("image_width", 0)) > mw:
                warnings.append(f"图片宽度超过引擎上限 {mw}px")

        ow, oh = _image_size(original_path)
        return OcrResult(
            lines=lines,
            image_width=ow or int(payload.get("image_width", 0) * inv),
            image_height=oh or int(payload.get("image_height", 0) * inv),
            elapsed_ms=float(payload.get("elapsed_ms", 0.0)),
            source=original_path,
            engine=str(payload.get("engine", "Windows.Media.Ocr")),
            warnings=warnings,
        )

    @staticmethod
    def available_languages() -> list[str]:
        """探测系统已装的 OCR 语言（同步调一次 PowerShell，约 1s）。"""
        ps = config.find_powershell()
        script = (
            "Add-Type -AssemblyName System.Runtime.WindowsRuntime;"
            "[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]|Out-Null;"
            "([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages|"
            "ForEach-Object{$_.LanguageTag}) -join ','"
        )
        try:
            out = subprocess.run(
                [ps, "-NoProfile", "-NoLogo", "-ExecutionPolicy", "Bypass", "-Command", script],
                capture_output=True, text=True, timeout=20,
                encoding="utf-8", errors="replace",
                creationflags=0x08000000 if os.name == "nt" else 0,
            )
            raw = (out.stdout or "").strip()
            return [x for x in raw.split(",") if x.strip()]
        except Exception:                     # noqa: BLE001
            return []

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._kill()
        except Exception:                     # noqa: BLE001
            pass

    def __enter__(self) -> "OcrBridge":
        self.warmup()
        return self

    def __exit__(self, *exc_info) -> None:
        self.close()


# ---------------------------------------------------------------------------
# 便利函数：一次性识别（不常驻，适合命令行自检）
# ---------------------------------------------------------------------------
def recognize_once(image_path: str | Path, timeout: float = 30.0) -> OcrResult:
    bridge = OcrBridge(timeout=timeout)
    try:
        bridge.warmup()
        return bridge.recognize(image_path)
    finally:
        bridge.close()


__all__ = ["OcrBridge", "OcrError", "recognize_once"]

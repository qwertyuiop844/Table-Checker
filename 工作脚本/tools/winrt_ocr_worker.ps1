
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

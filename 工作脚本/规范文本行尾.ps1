# 把本次改动涉及的文本文件统一为 CRLF + 单个文件末尾换行，避免 git diff --check 噪声。
$ErrorActionPreference = "Stop"
$root = "D:\AI学习\excel核对助手"
Push-Location $root
try {
  $paths = @()
  $paths += & git -c core.quotepath=false diff --name-only
  $paths += & git -c core.quotepath=false ls-files --others --exclude-standard
  $textExt = @('.md','.js','.json','.py','.ps1','.gitignore','.txt','.html')
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  foreach ($rel in ($paths | Sort-Object -Unique)) {
    if (-not $rel) { continue }
    $ext = [IO.Path]::GetExtension($rel).ToLowerInvariant()
    if ($ext -notin $textExt -and [IO.Path]::GetFileName($rel) -ne '.gitignore') { continue }
    $full = Join-Path $root $rel
    if (-not (Test-Path -LiteralPath $full)) { continue }
    $lines = @(Get-Content -LiteralPath $full)
    while ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -eq '') {
      $lines = @($lines[0..($lines.Count - 2)])
    }
    [IO.File]::WriteAllText($full, (($lines -join "`r`n") + "`r`n"), $utf8)
  }
} finally {
  Pop-Location
}

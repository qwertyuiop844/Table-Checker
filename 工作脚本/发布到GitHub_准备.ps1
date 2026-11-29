$ErrorActionPreference = "Stop"
$root = "D:\AI学习\excel核对助手"
$stamp = Get-Date -Format "yyyyMMdd_HHmmss"
$temp = Join-Path $root ("工作脚本\.publish_" + $stamp)
& git clone --no-hardlinks --quiet $root $temp
if ($LASTEXITCODE -ne 0) { throw "git clone 失败" }
Push-Location $temp
try { & git remote set-url origin "https://github.com/qwertyuiop844/Table-Checker.git" } finally { Pop-Location }
Push-Location $root
try {
  $changed = @(& git -c core.quotepath=false diff --name-only HEAD)
  $untracked = @(& git -c core.quotepath=false ls-files --others --exclude-standard)
} finally { Pop-Location }
$files = @($changed + $untracked | Where-Object { $_ } | Sort-Object -Unique)
foreach ($rel in $files) {
  $src = Join-Path $root $rel
  if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { continue }
  $dst = Join-Path $temp $rel
  $parent = Split-Path -Parent $dst
  if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
  Copy-Item -LiteralPath $src -Destination $dst -Force
}
Push-Location $temp
try {
  & git rm -r --cached --quiet -- '生成产物/打包/表格核对助手'
  & git add -A
  if ($LASTEXITCODE -ne 0) { throw "git add 失败" }
  Write-Output ("PUBLISH_CLONE=" + $temp)
  & git status --short
  Write-Output "--- staged forbidden check ---"
  $forbidden = & git -c core.quotepath=false diff --cached --name-only | Where-Object { $_ -match '(^|/)(HANDOFF\.md|profile[^/]*/|toolbar API|表头冻结\+左右滑动翻页\+全部)' }
  if ($forbidden) { Write-Output "FORBIDDEN="; $forbidden } else { Write-Output "none" }
} finally { Pop-Location }

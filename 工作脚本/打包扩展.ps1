# 打包 Edge 扩展：只复制运行所需文件，不带测试、profile、真实业务数据。
$ErrorActionPreference = "Stop"
$ext = "D:\AI学习\excel核对助手\工作脚本\扩展"
$outRoot = "D:\AI学习\excel核对助手\生成产物\打包"
$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $ext "manifest.json") | ConvertFrom-Json
$version = $manifest.version
$stage = Join-Path $outRoot ("表格核对助手_" + $version)
$zip = Join-Path $outRoot ("表格核对助手_扩展_v" + $version + ".zip")

New-Item -ItemType Directory -Force -Path $stage | Out-Null
Copy-Item -LiteralPath (Join-Path $ext "manifest.json") -Destination $stage -Force
Copy-Item -LiteralPath (Join-Path $ext "加载说明.md") -Destination $stage -Force
# 设置页（视觉识别的 API Key 在这里填，不打包就点「设置」会打不开）
Copy-Item -LiteralPath (Join-Path $ext "options.html") -Destination $stage -Force
Copy-Item -LiteralPath (Join-Path $ext "options.js") -Destination $stage -Force
Copy-Item -LiteralPath (Join-Path $ext "src") -Destination $stage -Recurse -Force
Copy-Item -LiteralPath (Join-Path $ext "icons") -Destination $stage -Recurse -Force

Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $zip -Force

# 同步到 Edge 实际加载的那个文件夹。
# Edge 里「加载解压缩的扩展」指向的是不带版本号的「表格核对助手」，
# 而每次打包只写带版本号的 stage。少了这一步，用户去扩展页点「重新加载」，
# Edge 重读的还是上一版，表现就是"点了没反应"。
$loadDir = Join-Path $outRoot "表格核对助手"
$syncNote = "syncedTo=(没有加载目录，跳过)"
if (Test-Path -LiteralPath (Join-Path $loadDir "manifest.json")) {
  $synced = 0
  $locked = @()
  Get-ChildItem -LiteralPath $stage -Recurse -File | ForEach-Object {
    $rel = $_.FullName.Substring($stage.Length + 1)
    $dst = Join-Path $loadDir $rel
    $dir = Split-Path $dst -Parent
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    try {
      Copy-Item -LiteralPath $_.FullName -Destination $dst -Force -ErrorAction Stop
      $synced++
    } catch {
      # 浏览器开着可能短暂占用个别文件，记下来别静默吞掉
      $locked += $rel
    }
  }
  $syncNote = "syncedTo=" + $loadDir + "  个文件=" + $synced
  if ($locked.Count -gt 0) {
    Write-Output ("注意：以下文件被占用没覆盖，先关掉 Edge 再打包一次 -> " + ($locked -join ", "))
  }
}
Write-Output $syncNote

$files = Get-ChildItem -LiteralPath $stage -Recurse -File
$size = (Get-Item -LiteralPath $zip).Length
Write-Output ("version=" + $version)
Write-Output ("stage=" + $stage)
Write-Output ("zip=" + $zip)
Write-Output ("files=" + $files.Count)
Write-Output ("zipBytes=" + $size)
$files | ForEach-Object { $_.FullName.Substring($stage.Length + 1) }

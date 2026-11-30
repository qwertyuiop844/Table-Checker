# 打包 Edge 扩展：只复制运行所需文件，不带测试、profile、真实业务数据。
$ErrorActionPreference = "Stop"
$ext = "D:\AI学习\excel核对助手\工作脚本\扩展"
$outRoot = "D:\AI学习\excel核对助手\生成产物\打包"
$manifest = Get-Content -Raw -LiteralPath (Join-Path $ext "manifest.json") | ConvertFrom-Json
$version = $manifest.version
$stage = Join-Path $outRoot ("表格核对助手_" + $version)
$zip = Join-Path $outRoot ("表格核对助手_扩展_v" + $version + ".zip")

New-Item -ItemType Directory -Force -Path $stage | Out-Null
Copy-Item -LiteralPath (Join-Path $ext "manifest.json") -Destination $stage -Force
Copy-Item -LiteralPath (Join-Path $ext "加载说明.md") -Destination $stage -Force
Copy-Item -LiteralPath (Join-Path $ext "src") -Destination $stage -Recurse -Force
Copy-Item -LiteralPath (Join-Path $ext "icons") -Destination $stage -Recurse -Force

Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $zip -Force
$files = Get-ChildItem -LiteralPath $stage -Recurse -File
$size = (Get-Item -LiteralPath $zip).Length
Write-Output ("version=" + $version)
Write-Output ("stage=" + $stage)
Write-Output ("zip=" + $zip)
Write-Output ("files=" + $files.Count)
Write-Output ("zipBytes=" + $size)
$files | ForEach-Object { $_.FullName.Substring($stage.Length + 1) }

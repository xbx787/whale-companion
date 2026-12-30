param([switch]$NoShortcutSwitch, [string]$ReleaseRoot)

$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
Set-Location -LiteralPath $projectRoot
# esbuild 在系统 Temp 里删自己的临时文件会被拒（杀软/索引锁），
# 表现为 [vite:define] remove ...: Access is denied，构建随机失败、打包反复重试。
# 把临时目录指到项目内，构建就稳定了。
$buildTemp = Join-Path $projectRoot '.tmp\esbuild-temp'
New-Item -ItemType Directory -Force -Path $buildTemp | Out-Null
$env:TEMP = $buildTemp
$env:TMP = $buildTemp
$version = (& node -p "require('./package.json').version").Trim()
if ($LASTEXITCODE -ne 0 -or $version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid package version.' }

$releaseName = "whale-companion-v$version$($env:WHALE_RELEASE_SUFFIX)"
# 从 worktree 打包时，构建仍然读当前源码，但发布目录必须落在主项目下，
# 这样快捷方式和 findSourceProjectRoot 都会指向主数据目录。
$releaseBase = if ($ReleaseRoot) {
  [IO.Path]::GetFullPath($ReleaseRoot)
} else {
  [IO.Path]::GetFullPath((Join-Path $projectRoot 'release'))
}
$releaseDir = [IO.Path]::GetFullPath((Join-Path $releaseBase $releaseName))
if (-not $releaseDir.StartsWith($releaseBase.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Release target is outside the release root.'
}
if (Test-Path -LiteralPath $releaseDir) { throw "Release directory already exists: $releaseDir" }

& npm run check
if ($LASTEXITCODE -ne 0) { throw 'Type check failed.' }
& npm test
if ($LASTEXITCODE -ne 0) { throw 'Tests failed.' }
# DSH 运行时补丁（ACP session/steer）：vendor 副本被重装覆盖时靠这一步恢复。
& node scripts/patch-dsh-runtime-030.cjs
if ($LASTEXITCODE -ne 0) { throw 'DSH runtime patch failed.' }
& node scripts/audit-active-avatar-assets.cjs
if ($LASTEXITCODE -ne 0) { throw 'Active avatar assets failed quality audit.' }
& npm run pack:dir -- "-c.directories.output=$releaseDir"
if ($LASTEXITCODE -ne 0) { throw 'Packaging failed.' }
# electron-builder 会原样保留 pnpm junction，目标仍是开发机 reference；这里改指
# 包内镜像，并移除被过滤器排除、没有包内镜像的可选链接。随后再跑一次 -Check 兜底。
# worktree 里的 reference 可能是指向主仓库的 junction；修复脚本必须认识真实
# 目标，否则会把所有包内链接误判成“逃出发布目录”。
function Resolve-ReferenceRoot([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
  $target = @($item.Target)[0]
  if ($target) {
    if (-not [IO.Path]::IsPathRooted($target)) { $target = Join-Path (Split-Path -LiteralPath $Path) $target }
    return [IO.Path]::GetFullPath($target)
  }
  return [IO.Path]::GetFullPath($Path)
}
$dshRuntime = Join-Path $releaseDir 'win-unpacked\resources\dsh'
$dshReference = Resolve-ReferenceRoot (Join-Path $projectRoot 'reference\dsh-runtime')
& (Join-Path $PSScriptRoot 'fix-dsh-links.ps1') -Root $dshRuntime -ReferenceRoot $dshReference
if ($LASTEXITCODE -ne 0) { throw 'DSH runtime link repair failed.' }
& (Join-Path $PSScriptRoot 'fix-dsh-links.ps1') -Root $dshRuntime -ReferenceRoot $dshReference -Check
if ($LASTEXITCODE -ne 0) { throw 'DSH runtime is not self-contained after link repair.' }
$env:ASAR_ARCHIVE = Join-Path $releaseDir 'win-unpacked\resources\app.asar'
& npm run verify:asar
if ($LASTEXITCODE -ne 0) { throw 'Packaged app verification failed.' }

$unpacked = Join-Path $releaseDir 'win-unpacked'
# 浏览器 MCP 不再随包分发：由用户在设置里复制安装提示词自行安装到数据目录
# browser-mcp（或全局 npm）；应用升级不会覆盖数据目录。
# electronDist 里如果混进测试用的 exe 副本，electron-builder 会原样复制进安装目录，
# 每个副本约 235MB。安装目录顶层只保留主程序。
foreach ($extraExe in Get-ChildItem -LiteralPath $unpacked -Filter '*.exe' -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -ne 'Whale Companion Preview.exe' }) {
  Write-Warning "移除安装目录里的多余可执行文件：$($extraExe.Name)"
  Remove-Item -LiteralPath $extraExe.FullName -Force
}
$exe = Join-Path $unpacked 'Whale Companion Preview.exe'
$icon = Join-Path $unpacked 'resources\whale-tray-icon-pixel.ico'
if (-not (Test-Path -LiteralPath $exe) -or -not (Test-Path -LiteralPath $icon)) {
  throw 'Packaged executable or icon is missing.'
}

# 用已验证的 win-unpacked 生成安装包：不重新打包，避免把修复前的链接带进去。
# 安装器先输出到 .tmp：部分机器上 7za 直接写 release 目录会被拦（拒绝访问）。
$nsisOut = Join-Path $projectRoot '.tmp\nsis-out'
Remove-Item -LiteralPath $nsisOut -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $nsisOut | Out-Null
$env:TEMP = $nsisOut
$env:TMP = $nsisOut
$env:ELECTRON_BUILDER_CACHE = Join-Path $projectRoot '.cache\electron-builder'
& npx electron-builder --win nsis "--prepackaged=$unpacked" "--config.directories.output=$nsisOut"
if ($LASTEXITCODE -ne 0) { throw 'Installer build failed.' }
$setup = Get-ChildItem -LiteralPath $nsisOut -Filter '*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $setup) { throw 'Installer output is missing.' }
Copy-Item -LiteralPath $setup.FullName -Destination $releaseDir -Force

# 绿色版：安装器逐个写 9 万多个文件会卡十几分钟，portable 用 7-Zip 一次解压，
# 免安装、免 UAC，给不想走安装流程的人用。
$sevenZip = @(
  (Join-Path $projectRoot 'node_modules\7zip-bin\win\x64\7za.exe'),
  (Join-Path $env:ProgramFiles '7-Zip\7z.exe'),
  (Join-Path ${env:ProgramFiles(x86)} '7-Zip\7z.exe'),
  'D:\Program Files\7-Zip\7z.exe',
  'C:\Program Files\7-Zip\7z.exe'
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
if (-not $sevenZip) { throw '7-Zip not found for portable build.' }
$portable = Join-Path $releaseDir "whale-companion-v$version-portable.7z"
if (Test-Path -LiteralPath $portable) { Remove-Item -LiteralPath $portable -Force }
& $sevenZip a -t7z -mx=5 -mmt=on $portable (Join-Path $unpacked '*') -r
if ($LASTEXITCODE -ne 0) { throw 'Portable archive build failed.' }

if (-not $NoShortcutSwitch) {
  if ((Split-Path -Leaf $releaseBase) -ne 'release') { throw 'Shortcut switch needs a release root named release.' }
  & (Join-Path $PSScriptRoot 'switch-shortcuts.ps1') -ProjectRoot (Split-Path -Parent $releaseBase) -ReleaseDir $releaseDir
  if ($LASTEXITCODE -ne 0) { throw 'Shortcut switch failed.' }
}

# 可复现构建信息：版本、DSH 版本、打补丁后的 ACP 桥哈希，写进发布目录。
try {
  $dshPnpm = Join-Path $unpacked 'resources\dsh\node_modules\.pnpm'
  $dshAcpDir = Get-ChildItem -LiteralPath $dshPnpm -Directory -ErrorAction Ignore |
    Where-Object { $_.Name -like '@deepseek-ai+dsh-acp@*' } | Select-Object -First 1
  $dshPkg = Join-Path $unpacked 'resources\dsh\node_modules\@deepseek-ai\dsh\package.json'
  $dshVersion = 'unknown'
  if (Test-Path -LiteralPath $dshPkg) {
    try { $dshVersion = (Get-Content -Raw -LiteralPath $dshPkg | ConvertFrom-Json).version } catch { $dshVersion = 'unknown' }
  }
  $acpHash = 'missing'
  if ($dshAcpDir) {
    $acpIndex = Join-Path $dshAcpDir.FullName 'node_modules\@deepseek-ai\dsh-acp\lib\index.js'
    if (Test-Path -LiteralPath $acpIndex) {
      # Get-FileHash 不在精简 PowerShell 模块里；用 node 算，和补丁脚本同一环境。
      $acpHash = (& node -e "const c=require('crypto'),f=require('fs');process.stdout.write(c.createHash('sha256').update(f.readFileSync(process.argv[1])).digest('hex').toUpperCase())" $acpIndex).Trim()
    }
  }
  $buildInfo = [ordered]@{
    version = $version
    dshVersion = $dshVersion
    patchedAcpSha256 = $acpHash
    builtAt = (Get-Date).ToUniversalTime().ToString('o')
  }
  $buildInfo | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $releaseDir 'BUILD-INFO.json') -Encoding utf8
} catch {
  Write-Warning "BUILD-INFO 未写入：$($_.Exception.Message)"
}

# 包内 DSH 依赖不允许指向开发目录：junction 目标必须在发布目录内，
# 否则运行中的包会被 reference 里的改动带崩（0.93 救援的根因）。
$dshRoot = Join-Path $unpacked 'resources\dsh'
if (Test-Path -LiteralPath $dshRoot) {
  $badLinks = Get-ChildItem -LiteralPath $dshRoot -Recurse -Force -ErrorAction Ignore |
    Where-Object { $_.LinkType -eq 'Junction' -and $_.Target -and ($_.Target -notlike "$unpacked*") }
  $badLink = $badLinks | Select-Object -First 1
  if ($badLink) {
    throw "包内依赖指向开发目录：$($badLink.FullName) -> $($badLink.Target)"
  }
}

Write-Output "Release ready: $releaseDir"

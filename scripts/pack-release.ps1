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

# 提前读取 DSH 版本与 ACP 哈希：压缩后 resources/dsh 目录会被删除。
$dshDir = Join-Path $unpacked 'resources\dsh'
$dshPnpm = Join-Path $dshDir 'node_modules\.pnpm'
$dshAcpDir = Get-ChildItem -LiteralPath $dshPnpm -Directory -ErrorAction Ignore |
  Where-Object { $_.Name -like '@deepseek-ai+dsh-acp@*' } | Select-Object -First 1
$dshPkg = Join-Path $dshDir 'node_modules\@deepseek-ai\dsh\package.json'
$dshVersion = 'unknown'
if (Test-Path -LiteralPath $dshPkg) {
  try { $dshVersion = (Get-Content -Raw -LiteralPath $dshPkg | ConvertFrom-Json).version } catch { $dshVersion = 'unknown' }
}
$acpHash = 'missing'
if ($dshAcpDir) {
  $acpIndex = Join-Path $dshAcpDir.FullName 'node_modules\@deepseek-ai\dsh-acp\lib\index.js'
  if (Test-Path -LiteralPath $acpIndex) {
    $acpHash = (& node -e "const c=require('crypto'),f=require('fs');process.stdout.write(c.createHash('sha256').update(f.readFileSync(process.argv[1])).digest('hex').toUpperCase())" $acpIndex).Trim()
  }
}

# DSH 运行时压成单个 dsh.7z：安装器不用逐个写一万多个小文件（安装慢的主因）。
# 压缩时保留 junction 链接（-snl），随包记录链接清单，首次启动解压后重建。
$dshSevenZip = @(
  (Join-Path $projectRoot 'node_modules\7zip-bin\win\x64\7za.exe'),
  (Join-Path $env:ProgramFiles '7-Zip\7z.exe'),
  (Join-Path ${env:ProgramFiles(x86)} '7-Zip\7z.exe'),
  'D:\Program Files\7-Zip\7z.exe',
  'C:\Program Files\7-Zip\7z.exe'
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
if (-not $dshSevenZip) { throw '7-Zip not found for DSH runtime archive.' }
$sevenDir = Split-Path -Parent $dshSevenZip
foreach ($name in '7z.exe', '7z.dll', 'License.txt') {
  $srcFile = Join-Path $sevenDir $name
  if (Test-Path -LiteralPath $srcFile) {
    Copy-Item -LiteralPath $srcFile -Destination (Join-Path $unpacked "resources\$name") -Force
  }
}
if (-not (Test-Path -LiteralPath (Join-Path $unpacked 'resources\7z.exe')) -or
    -not (Test-Path -LiteralPath (Join-Path $unpacked 'resources\7z.dll'))) {
  throw '7z.exe / 7z.dll missing for runtime extraction.'
}
$dshRootFull = [IO.Path]::GetFullPath($dshDir)
$dshPrefix = $dshRootFull.TrimEnd('\') + '\'
$linkList = @()
foreach ($link in @(Get-ChildItem -LiteralPath $dshDir -Recurse -Force -Directory -Attributes ReparsePoint -ErrorAction SilentlyContinue)) {
  $linkTarget = @($link.Target)[0]
  if (-not $linkTarget) { continue }
  if (-not [IO.Path]::IsPathRooted($linkTarget)) { $linkTarget = Join-Path $link.Parent.FullName $linkTarget }
  $linkTarget = [IO.Path]::GetFullPath($linkTarget)
  if (-not $linkTarget.StartsWith($dshPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw "包内 DSH 链接指向外部：$($link.FullName) -> $linkTarget"
  }
  $linkList += [pscustomobject]@{
    path = $link.FullName.Substring($dshPrefix.Length).Replace('\', '/')
    target = $linkTarget.Substring($dshPrefix.Length).Replace('\', '/')
  }
}
$linksFile = Join-Path $unpacked 'resources\dsh-links.json'
$linksJson = if ($linkList.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $linkList -Depth 3 }
[IO.File]::WriteAllText($linksFile, $linksJson, (New-Object System.Text.UTF8Encoding $false))
$dshArchive = Join-Path $unpacked 'resources\dsh.7z'
if (Test-Path -LiteralPath $dshArchive) { Remove-Item -LiteralPath $dshArchive -Force }
Push-Location $dshDir
try {
  & $dshSevenZip a -snl -t7z -mx=5 -mmt=on $dshArchive '*' -r | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'DSH runtime archive build failed.' }
} finally {
  Pop-Location
}
if (-not (Test-Path -LiteralPath $dshArchive)) { throw 'DSH runtime archive is missing.' }
& cmd.exe /c rd /s /q "$dshDir"
if (Test-Path -LiteralPath $dshDir) { throw 'Failed to remove expanded DSH runtime after archiving.' }
Write-Output "DSH runtime archived: $([math]::Round((Get-Item -LiteralPath $dshArchive).Length/1MB,1))MB, links=$($linkList.Count)"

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

# 独立卸载旧版工具：随 release 目录分发，删除旧版程序、缓存、快捷方式与注册表，
# 保留个人文档（记忆、人格、会话、附件、头像、设置）。
try {
  $csc = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
  $uninstallCs = Join-Path $projectRoot 'scripts\uninstall-old-version.cs'
  $uninstallExe = Join-Path $releaseDir '卸载旧版小鲸.exe'
  if ($csc -and (Test-Path -LiteralPath $uninstallCs)) {
    & $csc /nologo /target:winexe /codepage:65001 "/out:$uninstallExe" /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.dll $uninstallCs | Out-Null
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $uninstallExe)) { throw '卸载工具编译失败。' }
    Write-Output "Uninstall helper ready: $uninstallExe"
  } else {
    Write-Warning '未找到 csc.exe 或卸载工具源码，未生成 卸载旧版小鲸.exe。'
  }
  $uninstallNote = Join-Path $releaseDir '卸载旧版小鲸说明.txt'
  $note = @'
卸载旧版小鲸（重新安装新版前使用）

什么时候用：
- 只是正常升级：不用卸载，退出小鲸后直接运行新版安装包覆盖安装即可，数据会保留。
- 安装失败、想彻底重装、换安装位置或清理旧版残留：用本目录的「卸载旧版小鲸.exe」。

怎么用：
1. 先在托盘退出正在运行的小鲸，保存好正在编辑的内容。
2. 双击「卸载旧版小鲸.exe」，确认提示后等待完成。
3. 如果是便携版（绿色版），自动探测可能找不到解压目录：在弹窗里选择旧版程序目录，或用命令行：
   卸载旧版小鲸.exe --install-dir "D:\旧版小鲸目录"
4. 完成后运行新版安装包（或解压新版 portable.7z），个人文档会自动沿用。

会删除：
- 旧版安装目录（程序文件、旧版 resources、旧版 dsh 运行时）；
- 数据目录里的缓存、运行时解压目录（dsh-runtime）、下载的安装包（updates）、自检记录、临时文件、日志、cua-helper、模型缓存等；
- 桌面和开始菜单里的小鲸快捷方式；
- 注册表里的 AppUserModelId 和卸载项。

会保留（都在 %APPDATA%\小鲸\data）：
- memory（长期记忆、事实）、persona（自定义人格）、conversations（会话记录）、attachments（附件）、avatars（头像）、libraries（库）、inbox、scheduled、archive、claude、growth、evolve；
- dsh-home 里的用户配置、技能、会话与记忆（只清理其中的 cua-helper、cache、logs 缓存）；
- library.json、workspace.json、update.json 等设置文件，以及数据目录根下的 .md/.txt 文档。

注意：
- 旧版数据如果还在安装目录 data 里，工具会先把个人文档合并到 %APPDATA%\小鲸\data，再删除安装目录。
- 升级安装器留下的 %APPDATA%\WhaleCompanionDataBackup 备份目录不会被删除，确认新版正常后可自行删除。
- 命令行支持 --dry-run 只打印计划不删除，--report <文件> 输出日志。
'@
  [IO.File]::WriteAllText($uninstallNote, $note, (New-Object System.Text.UTF8Encoding $false))
} catch {
  Write-Warning "卸载工具生成失败：$($_.Exception.Message)"
}

Write-Output "Release ready: $releaseDir"

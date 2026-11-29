param(
  [string]$Version = '',
  [string]$Notes = '',
  [switch]$Draft,
  [switch]$AllowDirty
)

# 把 release 目录里的安装包和免安装绿色版一起发到 GitHub Releases。
# 用法：pwsh scripts/publish-release.ps1 -Version 0.0.179
# 前置：gh 已登录（gh auth status），release 目录里已有 Setup exe 和 portable.7z。
$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
Set-Location -LiteralPath $projectRoot

if (-not $Version) {
  $Version = (& node -p "require('./package.json').version").Trim()
}
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "版本号不合法：$Version" }

$releaseDir = Join-Path 'D:\DesktopPetProject\release' "whale-companion-v$Version"
if (-not (Test-Path -LiteralPath $releaseDir)) { throw "发布目录不存在：$releaseDir" }

$installer = Get-ChildItem -LiteralPath $releaseDir -Filter '*Setup*.exe' -File -ErrorAction SilentlyContinue | Select-Object -First 1
$portable = Get-ChildItem -LiteralPath $releaseDir -Filter '*-portable.7z' -File -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $installer) { throw '缺少安装包（*Setup*.exe）。' }
if (-not $portable) { throw '缺少绿色版（*-portable.7z）。先跑 scripts/release.ps1。' }

if (-not $AllowDirty) {
  $dirty = & git status --porcelain
  if ($LASTEXITCODE -ne 0 -or $dirty) { throw '工作区不干净，先提交或加 -AllowDirty。' }
}

# 两个资产各算一份 sha256，一起上传，下载方可以校验。
$shaPath = Join-Path $releaseDir "whale-companion-v$Version.sha256.txt"
$lines = foreach ($file in @($installer, $portable)) {
  $stream = [IO.File]::OpenRead($file.FullName)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
  } finally {
    $stream.Dispose()
    $sha.Dispose()
  }
  "$hash  $($file.Name)"
}
$lines | Set-Content -LiteralPath $shaPath -Encoding ASCII

function Assert-RemoteReleaseRefs {
  param(
    [Parameter(Mandatory=$true)][string[]]$Refs,
    [Parameter(Mandatory=$true)][string]$ExpectedCommit,
    [Parameter(Mandatory=$true)][string]$TagName
  )

  $masterRef = 'refs/heads/master'
  $tagRef = "refs/tags/$TagName"
  $peeledTagRef = "${tagRef}^{}"
  $found = @{}
  foreach ($line in $Refs) {
    $parts = $line -split "`t", 2
    if ($parts.Count -ne 2 -or $parts[0] -notmatch '^[0-9a-f]{40}$' -or $parts[1] -notmatch '^refs/') {
      throw 'Remote refs readback returned an invalid line.'
    }
    if ($found.ContainsKey($parts[1])) { throw 'Remote refs readback returned a duplicate ref.' }
    $found.Add($parts[1], $parts[0])
  }

  if (-not $found.ContainsKey($masterRef) -or -not $found.ContainsKey($tagRef)) {
    throw 'Remote branch or tag is missing.'
  }
  $tagCommit = if ($found.ContainsKey($peeledTagRef)) { $found[$peeledTagRef] } else { $found[$tagRef] }
  if ($found[$masterRef] -ne $ExpectedCommit -or $tagCommit -ne $ExpectedCommit) {
    throw 'Remote branch or tag does not point to the release commit.'
  }
}

$tag = "v$Version"
$title = "小鲸 $Version"
if (-not $Notes) { $Notes = "小鲸 $Version`n`n包含安装版和免安装绿色版。绿色版解压即用，不写注册表、不需要管理员权限。" }

& gh auth status 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'gh 未登录，先跑 gh auth login。' }

$assets = @($installer.FullName, $portable.FullName, $shaPath)
$previousErrorActionPreference = $ErrorActionPreference
try {
  # Windows PowerShell 会把 gh 的 "release not found" stderr 当成终止错误。
  $ErrorActionPreference = 'Continue'
  & gh release view $tag 2>&1 | Out-Null
  $exists = ($LASTEXITCODE -eq 0)
} finally {
  $ErrorActionPreference = $previousErrorActionPreference
}
if (-not $exists) {
  $ghArgs = @('release', 'create', $tag) + $assets + @('--title', $title, '--notes', $Notes)
  if ($Draft) { $ghArgs += '--draft' }
  & gh @ghArgs
  if ($LASTEXITCODE -ne 0) { throw '创建 GitHub Release 失败。' }
} else {
  & gh release upload $tag $assets --clobber
  if ($LASTEXITCODE -ne 0) { throw '上传 GitHub Release 资产失败。' }
  & gh release edit $tag --title $title --notes $Notes
  if ($LASTEXITCODE -ne 0) { throw '更新 GitHub Release 说明失败。' }
}

Write-Output "PUBLISHED $tag"
Write-Output "installer=$($installer.Name) $([math]::Round($installer.Length/1MB))MB"
Write-Output "portable=$($portable.Name) $([math]::Round($portable.Length/1MB))MB"
Write-Output "sha256=$($shaPath)"

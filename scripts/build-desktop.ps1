[CmdletBinding()]
param(
    [switch]$SkipBundle
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$tools = Join-Path $root '_tools'
if (-not (Test-Path -LiteralPath $tools)) {
    $tools = Join-Path (Split-Path $root -Parent) '_tools'
}

# Resolve portable toolchain from .\_tools (preferred) or ..\_tools, falling back
# to system Node.js when no portable node archive is present.
$nodeDir = Get-ChildItem -LiteralPath $tools -Directory -Filter 'node-*-win-x64' -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending | Select-Object -First 1
if ($nodeDir) {
    $node = Join-Path $nodeDir.FullName 'node.exe'
} else {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    $node = if ($nodeCmd) { $nodeCmd.Source } else { $null }
}

$mingwCandidates = @()
$directMingw = Join-Path $tools 'mingw64\bin'
if (Test-Path -LiteralPath (Join-Path $directMingw 'gcc.exe')) {
    $mingwCandidates += $directMingw
}
$mingwCandidates += Get-ChildItem -LiteralPath $tools -Directory -Filter 'winlibs*' -ErrorAction SilentlyContinue |
    ForEach-Object { Join-Path $_.FullName 'mingw64\bin' } |
    Where-Object { Test-Path -LiteralPath (Join-Path $_ 'gcc.exe') }
$mingwDir = $mingwCandidates | Select-Object -First 1

$rustupCargoBin = Join-Path $tools 'cargo\bin'
$standaloneRustBin = Join-Path $tools 'rust\bin'
if (Test-Path -LiteralPath (Join-Path $rustupCargoBin 'cargo.exe')) {
    $cargoBin = $rustupCargoBin
} elseif (Test-Path -LiteralPath (Join-Path $standaloneRustBin 'cargo.exe')) {
    $cargoBin = $standaloneRustBin
} else {
    $cargoBin = $null
}

if (-not $node -or -not (Test-Path -LiteralPath $node) -or -not $cargoBin -or -not $mingwDir) {
    throw "Toolchain not found: expected Node (portable or system), Rust/Cargo and WinLibs under $tools."
}

$env:RUSTUP_HOME = Join-Path $tools 'rustup'
$env:CARGO_HOME = Join-Path $tools 'cargo'
$env:CC_x86_64_pc_windows_gnu = Join-Path $mingwDir 'x86_64-w64-mingw32-gcc.exe'
$env:AR_x86_64_pc_windows_gnu = Join-Path $mingwDir 'ar.exe'
$pathParts = @()
if ($nodeDir) { $pathParts += $nodeDir.FullName }
$pathParts += @($mingwDir, $cargoBin, $env:Path)
$env:Path = $pathParts -join ';'

$tauriCli = Join-Path $root 'node_modules\@tauri-apps\cli\tauri.js'
$arguments = @($tauriCli, 'build', '--target', 'x86_64-pc-windows-gnu')
if ($SkipBundle) {
    $arguments += '--no-bundle'
}

Push-Location $root
try {
    & $node @arguments
    if ($LASTEXITCODE -ne 0) {
        throw "Tauri build failed with exit code $LASTEXITCODE."
    }
} finally {
    Pop-Location
}

if ($SkipBundle) {
    Write-Host 'Compiled only; no installer or portable package was generated.'
    exit 0
}

$version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
$recognizerDir = Join-Path $root 'src-tauri\recognizer'
if (-not (Test-Path -LiteralPath (Join-Path $recognizerDir 'runtime\python\python.exe'))) {
    throw 'Missing recognizer runtime (src-tauri\recognizer\runtime\python\python.exe).'
}
$releaseBase = Join-Path $root 'src-tauri\target\x86_64-pc-windows-gnu\release'
$builtExe = Join-Path $releaseBase 'peitflower.exe'
$loader = Join-Path $releaseBase 'WebView2Loader.dll'
$setupName = "Peitflower_$($version)_x64-setup.exe"
$setup = Join-Path $releaseBase "bundle\nsis\$setupName"

foreach ($required in @($builtExe, $loader, $setup)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "Missing build output: $required"
    }
}

$releaseDir = Join-Path $root "release\v$version"
$stagingRoot = Join-Path $root 'release\_staging'
$portableDir = Join-Path $stagingRoot 'Peitflower'
$unpackedDir = Join-Path $releaseDir "Peitflower_$($version)_x64"
if (Test-Path -LiteralPath $stagingRoot) {
    Remove-Item -LiteralPath $stagingRoot -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $releaseDir, $portableDir | Out-Null
Copy-Item -LiteralPath $setup -Destination (Join-Path $releaseDir $setupName) -Force
Copy-Item -LiteralPath $builtExe -Destination (Join-Path $portableDir 'Peitflower.exe') -Force
Copy-Item -LiteralPath $loader -Destination (Join-Path $portableDir 'WebView2Loader.dll') -Force
Copy-Item -LiteralPath (Join-Path $root 'src-tauri\portable-readme.txt') -Destination (Join-Path $portableDir 'README.txt') -Force
Copy-Item -LiteralPath (Join-Path $root 'LICENSE') -Destination (Join-Path $portableDir 'LICENSE') -Force
Copy-Item -LiteralPath (Join-Path $root 'THIRD_PARTY_NOTICES.md') -Destination (Join-Path $portableDir 'THIRD_PARTY_NOTICES.md') -Force
Copy-Item -LiteralPath $recognizerDir -Destination (Join-Path $portableDir 'recognizer') -Recurse -Force

$portableZip = Join-Path $releaseDir "Peitflower_$($version)_x64-portable.zip"
if (Test-Path -LiteralPath $portableZip) {
    Remove-Item -LiteralPath $portableZip -Force
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
    $portableDir,
    $portableZip,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $true
)

if (Test-Path -LiteralPath $unpackedDir) {
    Remove-Item -LiteralPath $unpackedDir -Recurse -Force
}
Copy-Item -LiteralPath $portableDir -Destination $unpackedDir -Recurse -Force
Remove-Item -LiteralPath $stagingRoot -Recurse -Force

$sums = @(
    (Join-Path $releaseDir $setupName),
    $portableZip
) | ForEach-Object {
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $_).Hash.ToLowerInvariant()
    "$hash  $(Split-Path $_ -Leaf)"
}
$sums | Set-Content -LiteralPath (Join-Path $releaseDir 'SHA256SUMS.txt') -Encoding ASCII

Write-Host "Installer: $(Join-Path $releaseDir $setupName)"
Write-Host "Portable zip: $portableZip"
Write-Host "Unpacked dir: $unpackedDir"

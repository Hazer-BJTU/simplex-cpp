[CmdletBinding()]
param(
    # The parent of the tool checkout, caches and installed libraries for this project.
    [string]$DependencyRoot = $env:SIMPLEX_DEPS,
    [ValidateSet('Debug', 'Release')]
    [string[]]$Configuration = @('Debug')
)

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
if (-not $DependencyRoot) {
    $DependencyRoot = Join-Path $projectRoot '.local-deps/windows'
}
$env:SIMPLEX_DEPS = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DependencyRoot)
$toolRoot = Join-Path $env:SIMPLEX_DEPS 'vcpkg'
$manifest = Get-Content -Raw (Join-Path $PSScriptRoot 'vcpkg.json') | ConvertFrom-Json
$baseline = $manifest.'builtin-baseline'

function Invoke-Checked([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program exited with code $LASTEXITCODE." }
}

# Ninja and the dependency compiler must target the same x64 MSVC environment.
if ($env:VSCMD_ARG_TGT_ARCH -ne 'x64') {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    $vsPath = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (-not $vsPath) { throw 'Install Visual Studio Build Tools with x64 C++ tools and the Windows SDK.' }
    Import-Module (Join-Path $vsPath 'Common7/Tools/Microsoft.VisualStudio.DevShell.dll')
    Enter-VsDevShell -VsInstallPath $vsPath -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64'
}

New-Item -ItemType Directory -Force (Join-Path $env:SIMPLEX_DEPS 'binary-cache') | Out-Null
if (-not (Test-Path -LiteralPath $toolRoot)) {
    Invoke-Checked git @('init', $toolRoot)
}
$head = & git -C $toolRoot rev-parse --verify --quiet HEAD
if (-not $head) {
    Invoke-Checked git @('-C', $toolRoot, 'fetch', '--depth=1', 'https://github.com/microsoft/vcpkg.git', $baseline)
    Invoke-Checked git @('-C', $toolRoot, 'checkout', '--detach', $baseline)
} elseif ($head -ne $baseline) {
    throw "The vcpkg checkout at $toolRoot is at $head. Select a fresh dependency root for baseline $baseline."
}
if (-not (Test-Path -LiteralPath (Join-Path $toolRoot 'vcpkg.exe'))) {
    Invoke-Checked (Join-Path $toolRoot 'bootstrap-vcpkg.bat') @('-disableMetrics')
}

Push-Location -LiteralPath $projectRoot
$originalCodePage = (chcp.com) -replace '\D', ''
try {
    # CMake probes cl /showIncludes using the console code page. Match Ninja's
    # UTF-8 output so localized compiler messages produce header dependencies.
    Invoke-Checked chcp.com @('65001')
    foreach ($buildType in $Configuration) {
        $suffix = if ($buildType -eq 'Release') { '-release' } else { '' }
        Invoke-Checked cmake @('--preset', "windows-msvc$suffix")
        Invoke-Checked cmake @('--build', '--preset', "windows-dependencies$suffix")
        Invoke-Checked ctest @('--preset', "windows-dependencies$suffix")
    }
} finally {
    if ($originalCodePage) { chcp.com $originalCodePage | Out-Null }
    Pop-Location
}

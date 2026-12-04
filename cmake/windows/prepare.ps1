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
$previousDownloads = $env:VCPKG_DOWNLOADS
$previousBinaryCache = $env:VCPKG_DEFAULT_BINARY_CACHE
try {
    # CMake probes cl /showIncludes using the console code page. Match Ninja's
    # UTF-8 output so localized compiler messages produce header dependencies.
    Invoke-Checked chcp.com @('65001')
    $deps = $env:SIMPLEX_DEPS.Replace('\', '/')
    $env:VCPKG_DOWNLOADS = Join-Path $deps 'downloads'
    $env:VCPKG_DEFAULT_BINARY_CACHE = Join-Path $deps 'binary-cache'
    $configureArgs = @(
        '-S', $projectRoot, '-G', 'Ninja'
        '-DCMAKE_C_COMPILER=cl', '-DCMAKE_CXX_COMPILER=cl'
        "-DCMAKE_TOOLCHAIN_FILE=$deps/vcpkg/scripts/buildsystems/vcpkg.cmake"
        "-DVCPKG_MANIFEST_DIR=$PSScriptRoot"
        "-DVCPKG_INSTALLED_DIR=$deps/installed"
        '-DVCPKG_TARGET_TRIPLET=x64-windows-simplex', '-DVCPKG_HOST_TRIPLET=x64-windows'
        "-DVCPKG_INSTALL_OPTIONS=--x-buildtrees-root=$deps/buildtrees;--x-packages-root=$deps/packages"
    )
    Write-Host "MSVC tools $env:VCToolsVersion | Windows SDK $env:WindowsSDKVersion | vcpkg $baseline | x64-windows-simplex"
    Invoke-Checked cmake @('--version')
    Invoke-Checked ninja @('--version')
    foreach ($buildType in $Configuration) {
        $buildDir = if ($buildType -eq 'Release') { 'build-windows-msvc-release' } else { 'build-windows-msvc' }
        $stamp = Join-Path $projectRoot "$buildDir/windows-build-source.json"
        if (Test-Path -LiteralPath $stamp) { Remove-Item -LiteralPath $stamp -ErrorAction Stop }
        $revision = if (Test-Path -LiteralPath (Join-Path $projectRoot '.git')) { git rev-parse --verify HEAD }
        $dirty = $revision -and [bool](git status --porcelain)
        Invoke-Checked cmake ($configureArgs + @('-B', $buildDir, "-DCMAKE_BUILD_TYPE=$buildType"))
        Invoke-Checked cmake @('--build', $buildDir)
        Invoke-Checked ctest @('--test-dir', $buildDir, '--output-on-failure', '--no-tests=error', '--timeout', '120')
        if (!$revision) { continue } # A source distribution can still build and run its tests.
        if ($revision -ne (git rev-parse --verify HEAD)) { throw 'Source revision changed during the build.' }
        $source = @{ sourceRevision = $revision; modifiedCheckout = $dirty -or [bool](git status --porcelain); vcpkgBaseline = $baseline }
        if ($env:GITHUB_RUN_ID) {
            $source.workflowRun = "$env:GITHUB_SERVER_URL/$env:GITHUB_REPOSITORY/actions/runs/$env:GITHUB_RUN_ID"
            $source.runnerImage = $env:ImageVersion
        }
        [IO.File]::WriteAllText($stamp, ($source | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
    }
} finally {
    $env:VCPKG_DOWNLOADS = $previousDownloads
    $env:VCPKG_DEFAULT_BINARY_CACHE = $previousBinaryCache
    if ($originalCodePage) { chcp.com $originalCodePage | Out-Null }
    Pop-Location
}

[CmdletBinding()]
param([switch]$IsolatedContainer)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$inputs = $PSScriptRoot
. (Join-Path $inputs 'native.ps1')
$node = Join-Path $inputs 'node.exe'
$scratchParent = if ($IsolatedContainer) { [Environment]::GetFolderPath('UserProfile') } else { [IO.Path]::GetTempPath() }
$scratch = Join-Path $scratchParent ('sx-' + [Guid]::NewGuid().ToString('N').Substring(0,16))
$consumer = Join-Path $scratch ('O' + [char]0x2019 + 'Brien')
New-Item -ItemType Directory -Path $scratch | Out-Null
Copy-Item -LiteralPath (Join-Path $inputs 'consumer') -Destination $consumer -Recurse
Copy-Item -LiteralPath (Join-Path $inputs 'hub.tgz') -Destination $scratch
$cache = Join-Path $scratch 'npm-cache'
# npm's content hashes can push paths beyond Windows PowerShell 5.1's copy limit.
Invoke-Native $node @('-e',"require('node:fs').cpSync(process.argv[1],process.argv[2],{recursive:true})",
    (Join-Path $inputs 'npm-cache'),$cache)
$installed = Join-Path $consumer 'node_modules\@hazer-bjtu\simplex-hub'
$cli = Join-Path $installed 'dist\bin\simplex-hub.js'
$target = Join-Path $scratch ('worker ' + [char]0x732b + ' ' + [char]::ConvertFromUtf32(0x1f408))
$bin = Join-Path $target 'bin'
$env:SIMPLEX_TEST_ARCHIVE = (Get-ChildItem -LiteralPath (Join-Path $inputs 'worker') -Filter '*.tar.gz').FullName
$modelCert = Join-Path $inputs 'loopback.pem'
$modelKey = Join-Path $inputs 'loopback.key'

if ($IsolatedContainer) {
    $account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    if (!(Test-Path -LiteralPath 'C:\simplex-clean-runtime.marker') -or ($account -split '\\')[-1] -ne 'ContainerUser') {
        throw 'The user PATH and ROOT acceptance checks require the disposable Server Core image.'
    }
    foreach ($tool in 'cl.exe','cmake.exe','vcpkg.exe','git.exe') {
        if (Get-Command $tool -ErrorAction SilentlyContinue) { throw "Unexpected development tool: $tool" }
    }
    if (Test-Path "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe") {
        throw 'Unexpected Visual Studio installation'
    }
    Remove-Item Env:SSL_CERT_FILE,Env:SSL_CERT_DIR -ErrorAction SilentlyContinue
    $machinePath = [Environment]::GetEnvironmentVariable('Path','Machine')
    $original = '%SystemRoot%\System32;C:\existing-user-entry'
    $user = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    $user.SetValue('Path', $original, [Microsoft.Win32.RegistryValueKind]::ExpandString)
    $pathFlag = '--update-path'
    Write-Host "Clean runtime $([Environment]::OSVersion.Version), $account; system ROOT"
} else {
    $env:SSL_CERT_FILE = $modelCert
    Remove-Item Env:SSL_CERT_DIR -ErrorAction SilentlyContinue
    $pathFlag = '--no-update-path'
    Write-Host 'Local package verification with a process-scoped explicit CA'
}

try {
    Invoke-Native $node @((Join-Path $inputs 'npm\bin\npm-cli.js'),'ci','--prefix',$consumer,'--cache',$cache,
        '--offline','--omit=dev','--ignore-scripts','--no-audit','--no-fund','--loglevel=error')
    $installArgs = @('--require', (Join-Path $inputs 'windows-release.cjs'), $cli, 'install-worker',
        '--platform', 'windows-amd64', '--directory', $target, $pathFlag)
    Invoke-Native $node $installArgs
    $worker = Join-Path $bin 'simplex_worker.exe'
    if ($IsolatedContainer) {
        Invoke-Native $node $installArgs
        # The installer records the long path even when TEMP uses a DOS short name.
        $bin = Invoke-Native $node @('-p',"require('node:fs').realpathSync.native(process.argv[1])",$bin)
        $rawPath = $user.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($rawPath -cne "$bin;$original" -or $user.GetValueKind('Path') -ne 'ExpandString') { throw 'Unexpected user PATH' }
        if ([Environment]::GetEnvironmentVariable('Path','Machine') -cne $machinePath) { throw 'Machine PATH changed' }
        $env:Path = "$machinePath;" + [Environment]::GetEnvironmentVariable('Path','User')
        $worker = (Get-Command simplex_worker.exe -CommandType Application -TotalCount 1 -ErrorAction Stop).Source
        if ($worker -ine (Join-Path $bin 'simplex_worker.exe')) { throw 'The installed worker did not resolve on PATH' }
    }
    Invoke-Native $node @((Join-Path $consumer 'test\installed\windows-session.mjs'),$installed,$worker,$scratch,$modelCert,$modelKey)
    $build = Get-Content -Raw -Encoding utf8 (Join-Path $target 'BUILD-INFO.json') | ConvertFrom-Json
    $report = [ordered]@{
        archive = [IO.Path]::GetFileName($env:SIMPLEX_TEST_ARCHIVE)
        sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $env:SIMPLEX_TEST_ARCHIVE).Hash.ToLowerInvariant()
        sourceRevision = $build.sourceRevision
        windows = [Environment]::OSVersion.Version.ToString()
        account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
        node = (& $node --version)
        vcRuntime = (Get-Item (Join-Path $env:SystemRoot 'System32\vcruntime140.dll')).VersionInfo.FileVersion
        hub = (Get-Content -Raw (Join-Path $installed 'package.json') | ConvertFrom-Json).version
        hubSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $inputs 'hub.tgz')).Hash.ToLowerInvariant()
        cleanContainer = $IsolatedContainer.IsPresent
        userPathVerified = $IsolatedContainer.IsPresent
        trust = if ($IsolatedContainer) { 'Windows ROOT' } else { 'SSL_CERT_FILE' }
        session = Get-Content -Raw -Encoding utf8 (Join-Path $scratch 'session-result.json') | ConvertFrom-Json
    }
    Write-Output ('SIMPLEX_RUNTIME_RESULT ' + ($report | ConvertTo-Json -Depth 5 -Compress))
} finally {
    if ($IsolatedContainer) { $user.Close() }
}
if ((Split-Path (Resolve-Path -LiteralPath $scratch).Path) -ieq $scratchParent.TrimEnd('\','/')) {
    Remove-Item -LiteralPath $scratch -Recurse -Force
}

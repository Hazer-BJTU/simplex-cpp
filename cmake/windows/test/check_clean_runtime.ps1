[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$WorkerArchive,
    [Parameter(Mandatory)][string]$HubTarball,
    [string]$ScratchRoot = [IO.Path]::GetTempPath(),
    [string]$ReportFile,
    [string]$ExpectedRevision = $env:GITHUB_SHA,
    [switch]$Local
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'clean-runtime/native.ps1')
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$archive = (Resolve-Path -LiteralPath $WorkerArchive).Path
$tarball = (Resolve-Path -LiteralPath $HubTarball).Path
$scratchRootPath = [IO.Path]::GetFullPath($ScratchRoot)
$work = Join-Path $scratchRootPath ('simplex-runtime-' + [Guid]::NewGuid().ToString('N'))
$context = Join-Path $work 'context'
$inputs = Join-Path $context 'input'
$seed = Join-Path $work 'seed'
$consumer = Join-Path $seed 'consumer'
$fixture = Join-Path $inputs 'consumer'
New-Item -ItemType Directory -Path "$inputs\worker","$inputs\npm-cache","$fixture\test\installed","$fixture\test\helpers",$consumer | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'clean-runtime/Dockerfile') -Destination $context
foreach ($script in 'prerequisites.ps1','verify.ps1','native.ps1') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "clean-runtime/$script") -Destination $inputs
}
Copy-Item -LiteralPath $archive,(Join-Path (Split-Path $archive) 'SHA256SUMS') -Destination "$inputs\worker"
Copy-Item -LiteralPath $tarball -Destination "$inputs\hub.tgz"
Copy-Item -LiteralPath $tarball -Destination "$seed\hub.tgz"
Copy-Item -LiteralPath "$repo/hub/test/fixtures/windows-release.cjs" -Destination $inputs
Copy-Item -LiteralPath "$repo/hub/test/installed/windows-session.mjs" -Destination "$fixture\test\installed"
Copy-Item -LiteralPath "$repo/hub/test/helpers/worker.js" -Destination "$fixture\test\helpers"
$nodeHome = Split-Path (Get-Command node.exe -CommandType Application -TotalCount 1 -ErrorAction Stop).Source
Copy-Item -LiteralPath (Join-Path $nodeHome 'node.exe') -Destination $inputs
Copy-Item -LiteralPath (Join-Path $nodeHome 'node_modules/npm') -Recurse -Destination "$inputs\npm"
$package = '{"name":"simplex-clean-host-check","private":true,"type":"module","dependencies":{"@hazer-bjtu/simplex-hub":"file:../hub.tgz"}}'
[IO.File]::WriteAllText("$consumer\package.json", $package, [Text.UTF8Encoding]::new($false))
Invoke-Native npm.cmd @('install', '--prefix', $consumer, '--cache', "$seed\npm-cache", '--registry=https://registry.npmjs.org',
    '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error')
Copy-Item -LiteralPath "$consumer\package.json","$consumer\package-lock.json" -Destination $fixture
Copy-Item -LiteralPath "$seed\npm-cache\_cacache" -Recurse -Destination "$inputs\npm-cache"

# Make a fresh key for this loopback HTTPS server. The clean image trusts
# only its public certificate. Developer-host verification uses SSL_CERT_FILE.
$openssl = (Get-Command openssl.exe -CommandType Application -TotalCount 1 -ErrorAction SilentlyContinue).Source
if (!$openssl) {
    $gitHome = Split-Path (Split-Path (Get-Command git.exe -CommandType Application -TotalCount 1 -ErrorAction Stop).Source)
    $openssl = Join-Path $gitHome 'usr/bin/openssl.exe'
}
Invoke-Native $openssl @('req','-new','-x509','-newkey','rsa:2048','-nodes','-days','2','-subj','/CN=Simplex isolated runtime',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',"$inputs\loopback.key",'-out',"$inputs\loopback.pem")
Invoke-Native $openssl @('x509','-in',"$inputs\loopback.pem",'-outform','DER','-out',"$inputs\loopback.cer")

$transcript = Join-Path $work 'runtime.log'
if ($Local) {
    $shell = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
    Invoke-Native $shell @('-NoLogo','-NoProfile','-NonInteractive','-File',"$inputs\verify.ps1") | Tee-Object -FilePath $transcript
} else {
    $root = [IO.Path]::GetFileName($archive) -replace '\.tar\.gz$',''
    $info = (& tar.exe -xOf $archive "$root/BUILD-INFO.json") | ConvertFrom-Json
    if ($LASTEXITCODE -or !$info.msvcTools) { throw 'Cannot read the worker build information' }
    if ($ExpectedRevision -and ($info.sourceRevision -ne $ExpectedRevision -or $info.modifiedCheckout)) {
        throw 'The worker build does not match the selected artifact producer revision'
    }
    $where = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    $redist = $null
    if (Test-Path -LiteralPath $where) {
        foreach ($vs in (& $where -all -products '*' -property installationPath)) {
            $candidate = Join-Path $vs "VC/Redist/MSVC/$($info.msvcTools)/vc_redist.x64.exe"
            if (Test-Path -LiteralPath $candidate) { $redist = $candidate; break }
        }
    }
    if ($redist) { Copy-Item -LiteralPath $redist -Destination "$inputs\vc_redist.x64.exe" }
    else {
        Invoke-WebRequest -UseBasicParsing -Uri 'https://aka.ms/vc14/vc_redist.x64.exe' -OutFile "$inputs\vc_redist.x64.exe"
    }
    $signed = Get-AuthenticodeSignature -LiteralPath "$inputs\vc_redist.x64.exe"
    if ($signed.Status -ne 'Valid' -or $signed.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation(?:,|$)') {
        throw 'Expected the Microsoft-signed x64 redistributable'
    }
    $engine = docker info --format '{{.OSType}}'
    if ($LASTEXITCODE -or $engine -ne 'windows') { throw 'A Windows container engine is required for clean-host acceptance' }
    $baseImage = 'mcr.microsoft.com/windows/servercore:ltsc2025'
    Invoke-Native docker @('pull',$baseImage)
    $digest = docker image inspect --format '{{index .RepoDigests 0}}' $baseImage
    if ($LASTEXITCODE -or $digest -notmatch '@sha256:[0-9a-f]{64}$') { throw 'Cannot identify the Server Core base image' }
    Write-Host "Runtime base image $digest"
    $image = 'simplex-runtime-check:' + [Guid]::NewGuid().ToString('N')
    Invoke-Native docker @('build','--isolation=process','--tag',$image,$context)
    try {
        Invoke-Native docker @('run','--isolation=process','--rm',$image) | Tee-Object -FilePath $transcript
    } finally {
        & docker image rm $image | Out-Host
    }
}
$line = @(Get-Content -LiteralPath $transcript | Where-Object { $_.StartsWith('SIMPLEX_RUNTIME_RESULT ') })
if ($line.Count -ne 1) { throw "Missing runtime acceptance result in $transcript" }
if ($ReportFile) {
    $report = $line[0].Substring('SIMPLEX_RUNTIME_RESULT '.Length) | ConvertFrom-Json
    if (!$Local) { $report | Add-Member -NotePropertyName baseImage -NotePropertyValue $digest }
    if ($env:GITHUB_SHA -and !$Local) {
        $report | Add-Member -NotePropertyName verifierRevision -NotePropertyValue $env:GITHUB_SHA
        $report | Add-Member -NotePropertyName packageRun -NotePropertyValue $env:SIMPLEX_RUNTIME_SOURCE_RUN
    }
    [IO.File]::WriteAllText([IO.Path]::GetFullPath($ReportFile), ($report | ConvertTo-Json -Depth 5),
        [Text.UTF8Encoding]::new($false))
}
if ((Split-Path (Resolve-Path -LiteralPath $work).Path) -ieq $scratchRootPath.TrimEnd('\','/')) {
    Remove-Item -LiteralPath $work -Recurse -Force
}

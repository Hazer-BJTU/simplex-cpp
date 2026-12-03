$ErrorActionPreference = 'Stop'
if ($env:SIMPLEX_RUNTIME_TEST_IMAGE -ne '1' -or
    ([Security.Principal.WindowsIdentity]::GetCurrent().Name -split '\\')[-1] -ne 'ContainerAdministrator') {
    throw 'Runtime and test trust provisioning require the disposable Server Core build container.'
}
$inputs = 'C:\simplex-input'
$redist = Join-Path $inputs 'vc_redist.x64.exe'
$install = Start-Process -FilePath $redist -ArgumentList '/install /quiet /norestart' -Wait -PassThru -WindowStyle Hidden
if ($install.ExitCode -notin 0,1638,3010) { throw "VC++ Redistributable exited with $($install.ExitCode)" }
$runtime = Get-Item (Join-Path $env:SystemRoot 'System32\vcruntime140.dll')
Write-Host "System VC++ runtime $($runtime.VersionInfo.FileVersion)"

# Trust only this job's freshly generated loopback certificate, inside this
# disposable image. The worker starts with both OpenSSL CA overrides unset.
$cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new((Join-Path $inputs 'loopback.cer'))
$root = [Security.Cryptography.X509Certificates.X509Store]::new('Root', 'LocalMachine')
$root.Open('ReadWrite')
try { $root.Add($cert) } finally { $root.Close(); $cert.Dispose() }
[IO.File]::WriteAllText('C:\simplex-clean-runtime.marker', 'Server Core package acceptance')

# Windows PowerShell can turn redirected native stderr into ErrorRecord objects
# even for successful commands. Mirror both streams and use the process status.
function Invoke-Native([string]$Program, [string[]]$Arguments) {
    $exe = (Get-Command $Program -CommandType Application -TotalCount 1 -ErrorAction Stop).Source
    $ErrorActionPreference = 'Continue'
    & $exe @Arguments 2>&1 | ForEach-Object { $_.ToString() }
    if ($LASTEXITCODE -ne 0) { throw "$Program exited with code $LASTEXITCODE" }
}

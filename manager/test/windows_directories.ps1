param([Parameter(Mandatory)][string]$Manager)
$ErrorActionPreference = 'Stop'
$scratch = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$allocation = Join-Path $scratch 'allocation'
$control = Join-Path $scratch '.simplex-manager'
$sidType = [Security.Principal.SecurityIdentifier]
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$testSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-21-11002-11003-11004-12345')
$inherit = [Security.AccessControl.InheritanceFlags]'ObjectInherit, ContainerInherit'
$grant = [Security.AccessControl.FileSystemAccessRule]::new($testSid, 'Modify', $inherit, 'None', 'Allow')

function Invoke-Manager([string]$operation, [string]$path, [string]$expected = '') {
    $request = @{version=1; request_id='test'; allocation_id='one'; operation=$operation; directory=$path; configuration='persistence: {}'}
    $payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($request | ConvertTo-Json -Compress)))
    $reply = (& $Manager --request $payload) | ConvertFrom-Json
    if ($expected) {
        if ($LASTEXITCODE -ne 1 -or $reply.error.code -ne $expected) { throw "Expected $expected from $operation. Got $($reply | ConvertTo-Json -Depth 5)" }
    } elseif ($LASTEXITCODE -ne 0 -or !$reply.ok) { throw ($reply | ConvertTo-Json -Depth 5) }
    $reply
}

function Check-PrivateDirectory([string]$path) {
    $acl = Get-Acl -LiteralPath $path
    $rules = @($acl.GetAccessRules($true, $true, $sidType))
    if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($sidType) -ne $userSid -or $rules.Count -ne 1 -or
        $rules[0].IdentityReference -ne $userSid -or $rules[0].AccessControlType -ne 'Allow' -or
        $rules[0].FileSystemRights -ne 'FullControl' -or $rules[0].InheritanceFlags -ne $inherit) {
        throw "Unexpected managed ACL at $path"
    }
}

$null = New-Item -ItemType Directory -Path $scratch
try {
    $acl = [IO.Directory]::GetAccessControl($scratch, 'Access')
    $acl.AddAccessRule($grant)
    [IO.Directory]::SetAccessControl($scratch, $acl)
    $parentAcl = (Get-Acl -LiteralPath $scratch).Sddl
    $null = Invoke-Manager prepare $allocation
    # Ask NTFS for the alias assigned to this specific entry; an 8.3-looking
    # name constructed by the test could point at a different directory.
    $shortName = (New-Object -ComObject Scripting.FileSystemObject).GetFolder($allocation).ShortName
    if ($shortName -and $shortName -ine [IO.Path]::GetFileName($allocation)) {
        $alias = Join-Path $scratch $shortName
        foreach ($op in @('inspect', 'prepare')) {
            $result = (Invoke-Manager $op $alias).result
            if ($result.directory -cne $allocation -or $result.status -ne 'ready' -or $result.revision -ne 1) {
                throw "Alias returned a different allocation from $op"
            }
        }
        $lock = [IO.File]::Open((Join-Path $control 'allocation.lock'), 'Open', 'ReadWrite', 'ReadWrite, Delete')
        try {
            $lock.Lock(0, 1)
            $null = Invoke-Manager inspect $alias busy
        } finally { $lock.Dispose() }
        $nested = Join-Path $alias 'new child'
        $null = Invoke-Manager prepare $nested unsafe_path
        if ([IO.Directory]::Exists($nested) -or [IO.Directory]::Exists((Join-Path $allocation '.simplex-manager'))) {
            throw 'Nested prepare changed the allocation'
        }
        if (@(Get-ChildItem -LiteralPath $control -Filter '*.lock').Count -ne 1) { throw 'Alias created a second lock' }
        Write-Output 'Verified allocation and ancestor through their NTFS short name'
    } else { Write-Output 'No distinct short name on this volume; skipping the 8.3 assertions' }
    foreach ($path in @($allocation, $control, (Join-Path $allocation 'config'))) { Check-PrivateDirectory $path }
    if ((Get-Acl -LiteralPath $scratch).Sddl -ne $parentAcl) { throw 'Manager changed the deployment parent ACL' }
    $state = Join-Path $allocation 'state'
    $target = Join-Path $scratch 'empty fixture'
    $null = New-Item -ItemType Directory -Path $target
    $null = New-Item -ItemType Junction -Path $state -Target $target
    try {
        $null = Invoke-Manager read_state $allocation unsafe_path
        $null = Invoke-Manager prepare (Join-Path $state 'nested') unsafe_path
        if (@(Get-ChildItem -Force -LiteralPath $target).Count) { throw 'Linked fixture was changed' }
    } finally { [IO.Directory]::Delete($state) }
    $null = New-Item -ItemType Directory -Path $state
    $child = Join-Path $state 'inherited-file'
    [IO.File]::WriteAllText($child, 'test')
    $childRules = @((Get-Acl -LiteralPath $child).GetAccessRules($true, $true, $sidType))
    if ($childRules.Count -ne 1 -or $childRules[0].IdentityReference -ne $userSid -or !$childRules[0].IsInherited) {
        throw 'State files must inherit private access'
    }
    foreach ($path in @($control, $allocation, (Join-Path $allocation 'config'))) {
        $original = [IO.Directory]::GetAccessControl($path, 'Access')
        $wide = [IO.Directory]::GetAccessControl($path, 'Access')
        $wide.AddAccessRule($grant)
        [IO.Directory]::SetAccessControl($path, $wide)
        $before = (Get-Acl -LiteralPath $path).Sddl
        foreach ($op in @('inspect','prepare')) {
            $reply = Invoke-Manager $op $allocation unsafe_permissions
            if (!$reply.error.message.Contains($path)) { throw 'Missing directory in ACL diagnostic' }
        }
        if ((Get-Acl -LiteralPath $path).Sddl -ne $before) { throw 'Manager rewrote an existing ACL' }
        $wide.SetSecurityDescriptorSddlForm($original.Sddl, 'Access')
        [IO.Directory]::SetAccessControl($path, $wide)
    }
    $null = Invoke-Manager inspect $allocation
} finally {
    [IO.Directory]::Delete($scratch, $true)
}

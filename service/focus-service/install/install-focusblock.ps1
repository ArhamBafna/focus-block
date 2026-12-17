#Requires -RunAsAdministrator
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$ServiceExecutablePath,

    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$NativeHostExecutablePath,

    [ValidatePattern('^[a-p]{32}$')]
    [string]$ExtensionId,

    [ValidateSet('CurrentUser', 'LocalMachine')]
    [string]$NativeHostScope = 'LocalMachine'
)

$ErrorActionPreference = 'Stop'
$releaseExtensionIdPath = Join-Path $PSScriptRoot 'focusblock-web-store-extension-id.txt'
if ([string]::IsNullOrWhiteSpace($ExtensionId)) {
    if (-not (Test-Path -LiteralPath $releaseExtensionIdPath)) {
        throw "Release package missing focusblock-web-store-extension-id.txt. Developers may pass -ExtensionId for an unpacked extension."
    }
    $ExtensionId = (Get-Content -LiteralPath $releaseExtensionIdPath -Raw).Trim()
    if ($ExtensionId -notmatch '^[a-p]{32}$') {
        throw "focusblock-web-store-extension-id.txt must contain one Chrome Web Store extension ID."
    }
}
$serviceName = 'FocusBlockService'
$hostName = 'com.focusblock.bridge'
$servicePath = (Resolve-Path -LiteralPath $ServiceExecutablePath).Path
$nativeHostPath = (Resolve-Path -LiteralPath $NativeHostExecutablePath).Path
$templatePath = Join-Path $PSScriptRoot 'focus-native-host-manifest.template.json'
$manifestDirectory = Join-Path $env:ProgramData 'FocusBlock'
$manifestPath = Join-Path $manifestDirectory "$hostName.json"

New-Item -ItemType Directory -Force -Path $manifestDirectory | Out-Null

# The machine-wide folder holds the history database the SYSTEM service writes.
# Without an explicit ACL it inherits the drive's defaults, so any local account
# can write the native-messaging manifest (FB-SEC-003) and read the focus history
# (FB-SEC-034). Grant SYSTEM and Administrators before stripping inheritance so
# a running service is never locked out mid-upgrade, and use well-known SIDs so
# the grants work on non-English Windows. Users gets folder-only read/execute;
# files created later, including data.db, inherit nothing from Users.
& icacls.exe $manifestDirectory /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' | Out-Null
$grantExit = $LASTEXITCODE
& icacls.exe $manifestDirectory /remove:g '*S-1-5-32-545' | Out-Null
& icacls.exe $manifestDirectory /inheritance:r | Out-Null
$inheritExit = $LASTEXITCODE
& icacls.exe $manifestDirectory /grant:r '*S-1-5-32-545:(RX)' | Out-Null
$usersExit = $LASTEXITCODE
if ($grantExit -ne 0 -or $inheritExit -ne 0 -or $usersExit -ne 0) {
    throw "Failed to restrict permissions on $manifestDirectory (icacls exits: grant=$grantExit, inheritance=$inheritExit, users=$usersExit)."
}

$existingChildren = @(Get-ChildItem -Force -LiteralPath $manifestDirectory -ErrorAction SilentlyContinue)
if ($existingChildren.Count -gt 0) {
    & icacls.exe "$manifestDirectory\*" /grant:r '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' /T /C | Out-Null
    $childGrantExit = $LASTEXITCODE
    & icacls.exe "$manifestDirectory\*" /inheritance:r /T /C | Out-Null
    $childInheritExit = $LASTEXITCODE
    if ($childGrantExit -ne 0 -or $childInheritExit -ne 0) {
        throw "Failed to restrict permissions on existing files in $manifestDirectory (icacls exits: grant=$childGrantExit, inheritance=$childInheritExit)."
    }
}

$manifest = Get-Content -LiteralPath $templatePath -Raw
$manifest = $manifest.Replace('__FOCUSBLOCK_NATIVE_HOST_PATH__', $nativeHostPath.Replace('\', '\\'))
$manifest = $manifest.Replace('__FOCUSBLOCK_EXTENSION_ID__', $ExtensionId)
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($manifestPath, $manifest, $utf8NoBom)

# Chrome reads the manifest as the signed-in user, so read access is granted on
# this file rather than inherited from the folder.
& icacls.exe $manifestPath /grant '*S-1-5-32-545:(R)' | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Failed to grant read access to $manifestPath."
}
if (Test-Path -LiteralPath $releaseExtensionIdPath) {
    & icacls.exe $releaseExtensionIdPath /grant '*S-1-5-32-545:(R)' | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to grant read access to $releaseExtensionIdPath."
    }
}

if (-not (Get-Service -Name $serviceName -ErrorAction SilentlyContinue)) {
    New-Service -Name $serviceName -BinaryPathName ('"{0}"' -f $servicePath) -DisplayName 'FocusBlock Service' -StartupType Automatic
} else {
    & sc.exe config $serviceName binPath= ('"{0}"' -f $servicePath) start= auto | Out-Null
}

# Restart only after actual failures. Normal Stop/Shutdown preserves the active
# policy snapshot for service rehydration after Windows restarts.
& sc.exe failure $serviceName reset= 86400 actions= restart/5000/restart/5000/restart/15000 | Out-Null
& sc.exe failureflag $serviceName 0 | Out-Null

$registryRoot = if ($NativeHostScope -eq 'CurrentUser') {
    'HKCU:\Software\Google\Chrome\NativeMessagingHosts'
} else {
    'HKLM:\Software\Google\Chrome\NativeMessagingHosts'
}
$registryKey = Join-Path $registryRoot $hostName
New-Item -ItemType Directory -Force -Path $registryKey | Out-Null
New-ItemProperty -Path $registryKey -Name '(Default)' -Value $manifestPath -PropertyType String -Force | Out-Null

$service = Get-Service -Name $serviceName
if ($service.Status -eq 'Running') {
    Restart-Service -Name $serviceName -Force
} else {
    Start-Service -Name $serviceName
}
$service.WaitForStatus('Running', [TimeSpan]::FromSeconds(30))
if ($service.Status -ne 'Running') {
    throw "FocusBlock service did not reach the Running state."
}

Write-Output "Installed $serviceName and registered $hostName for chrome-extension://$ExtensionId/."

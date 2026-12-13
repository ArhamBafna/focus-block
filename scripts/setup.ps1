<#
.SYNOPSIS
    One-time setup for FocusBlock local development on Windows.

.DESCRIPTION
    Pairs with scripts\start.bat (start.ps1), which handles daily builds and
    launches. Run this script once before your first launch (or re-run any time
    to rebuild/re-register the Chrome native messaging host or repair folder
    permissions). It is idempotent and safe on both fresh and existing installs.

    Actions performed:
      1. Builds focus-native-host.exe and installs a stable copy in
         %LOCALAPPDATA%\FocusBlock\focus-native-host.exe.
      2. Writes the Chrome Native Messaging manifest at
         %LOCALAPPDATA%\FocusBlock\com.focusblock.bridge.json.
      3. Registers HKCU\Software\Google\Chrome\NativeMessagingHosts\com.focusblock.bridge.
      4. Creates %ProgramData%\FocusBlock and hardens ACLs with icacls.exe.

.EXAMPLE
    .\scripts\setup.bat

.EXAMPLE
    .\scripts\setup.ps1 -WhatIf
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [switch]$ElevatedWindow
)

$ErrorActionPreference = "Continue"
$ProgressPreference = "SilentlyContinue"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = (Get-Item -Path "$ScriptDir\..").FullName

. (Join-Path $ScriptDir "common.ps1")

$LogPath = Join-Path (Join-Path $root "logs") "setup.log"
if (-not $WhatIfPreference) {
    Initialize-ScriptLog -LogPath $LogPath -Header "FocusBlock setup log - $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
    Write-Log "Log file: $LogPath" "DarkGray"
}

# Securing %ProgramData%\FocusBlock requires Administrator rights.
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $WhatIfPreference -and -not $isAdmin) {
    Write-Host "Elevating to Administrator privileges..." -ForegroundColor Yellow
    $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$PSCommandPath`"", "-ElevatedWindow")
    try {
        Start-Process -FilePath "powershell.exe" -ArgumentList $argList -WorkingDirectory $root -Verb RunAs | Out-Null
    } catch {
        Write-Host ""
        Write-Host "Administrator permission was declined." -ForegroundColor Red
        Write-Host "FocusBlock setup needs it to secure $env:ProgramData\FocusBlock." -ForegroundColor Yellow
        Read-Host "Press Enter to close this window"
        Close-ScriptLog
        exit 1
    }
    Close-ScriptLog
    exit 0
}

Write-Log "=========================================" "Cyan"
Write-Log "            FocusBlock Setup             " "Cyan"
Write-Log "=========================================" "Cyan"

$exitCode = 0

try {
    # ---------------------------------------------------------------- 1 / tools
    Write-Log "`n[1/4] Checking tools..." "Yellow"
    if (-not (Get-Command "cargo" -ErrorAction SilentlyContinue)) {
        throw "Rust/Cargo is not installed or not on PATH. Install it from https://rustup.rs/ and try again."
    }
    Write-Log "Tools found." "Green"

    $runtimeDir = Join-Path $env:LOCALAPPDATA "FocusBlock"
    $stableHost = Join-Path $runtimeDir "focus-native-host.exe"
    $manifestPath = Join-Path $runtimeDir "com.focusblock.bridge.json"
    $regKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.focusblock.bridge"
    $dataDir = Join-Path $env:ProgramData "FocusBlock"

    # ---------------------------------------------- 2 / native host build & copy
    Write-Log "`n[2/4] Building and installing Chrome native messaging host..." "Yellow"
    if ($PSCmdlet.ShouldProcess($stableHost, "Build focus-native-host.exe and copy to $runtimeDir")) {
        # Only a host started from `target\debug` locks the file cargo replaces.
        # Hosts running from %LOCALAPPDATA% stay healthy until the new build succeeds.
        Stop-FocusProcess -Name "focus-native-host" -OnlyFromPathLike "$root\target\*"
        Assert-BuildArtifactsUnlocked -Paths @("$root\target\debug\focus-native-host.exe")

        $code = Invoke-Logged -Command "cargo build --bin focus-native-host" -WorkingDirectory $root
        if ($code -ne 0) { throw "Building focus-native-host failed (exit $code)." }

        $builtHost = "$root\target\debug\focus-native-host.exe"
        if (-not (Test-Path -LiteralPath $builtHost)) {
            throw "focus-native-host.exe was not produced at $builtHost."
        }
        $builtSize = (Get-Item -LiteralPath $builtHost).Length
        if ($builtSize -le 1024) {
            throw "focus-native-host.exe looks invalid (only $builtSize bytes)."
        }

        # Keep a stable copy outside `target\`. Tauri's build overwrites
        # target\debug\*, and an empty placeholder there breaks native messaging.
        New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
        # Chrome may keep the old stable copy open while running, so stop and retry briefly.
        Stop-FocusProcess -Name "focus-native-host"
        $hostCopied = $false
        for ($attempt = 0; $attempt -lt 40 -and -not $hostCopied; $attempt++) {
            try {
                Copy-Item -LiteralPath $builtHost -Destination $stableHost -Force -ErrorAction Stop
                $hostCopied = $true
            } catch {
                Start-Sleep -Milliseconds 300
            }
        }
        if (-not $hostCopied) {
            throw "Could not copy focus-native-host.exe to $stableHost (file still in use)."
        }
        Write-Log "Installed native messaging host at: $stableHost" "Green"
    }

    # ----------------------------------- 3 / native messaging manifest & registry
    Write-Log "`n[3/4] Registering Chrome Native Messaging host..." "Yellow"
    $devId = "gmlbmoeejgjgmeffemfelecnmbiglfld"
    $allowedOrigins = @("chrome-extension://$devId/")

    $relFile = Join-Path $runtimeDir "focusblock-web-store-extension-id.txt"
    if (-not (Test-Path -LiteralPath $relFile)) {
        $relFile = Join-Path $root "focusblock-web-store-extension-id.txt"
    }
    if (Test-Path -LiteralPath $relFile) {
        $relId = (Get-Content -LiteralPath $relFile -Raw).Trim()
        if ($relId -match '^[a-p]{32}$') {
            $allowedOrigins += "chrome-extension://$relId/"
        }
    }

    $manifestObj = @{
        name            = "com.focusblock.bridge"
        description     = "FocusBlock Chrome policy bridge"
        path            = $stableHost
        type            = "stdio"
        allowed_origins = $allowedOrigins
    }
    $manifestJson = $manifestObj | ConvertTo-Json -Depth 5

    if ($PSCmdlet.ShouldProcess($manifestPath, "Write Chrome Native Messaging manifest")) {
        New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($manifestPath, $manifestJson, $utf8NoBom)
        Write-Log "Wrote manifest: $manifestPath" "Cyan"
    }

    if ($PSCmdlet.ShouldProcess($regKey, "Register Chrome Native Messaging host manifest path")) {
        if (-not (Test-Path -Path $regKey)) {
            New-Item -ItemType Directory -Force -Path $regKey | Out-Null
        }
        Set-ItemProperty -Path $regKey -Name "(Default)" -Value $manifestPath -Force | Out-Null
        Write-Log "Registered Chrome key: $regKey" "Green"
    }

    # --------------------------------------------- 4 / ProgramData folder & ACLs
    Write-Log "`n[4/4] Creating and securing FocusBlock data folder..." "Yellow"
    if ($PSCmdlet.ShouldProcess($dataDir, "Create folder and harden permissions via icacls.exe")) {
        # The service writes its database into the machine-wide folder. Left alone it
        # inherits C:\ProgramData's defaults, where every local account can create
        # files and read data.db (FB-SEC-003, FB-SEC-034). Grant SYSTEM, Administrators,
        # and the signed-in account full control (dev service runs as this user).
        New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
        $currentUserSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value

        # Grant before stripping: on an upgrade or fresh folder every entry may be
        # inherited, so removing inheritance first would empty the ACL and refuse
        # every caller until the grant landed.
        & icacls.exe $dataDir /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' "*${currentUserSid}:(OI)(CI)(F)" | Out-Null
        $granted = $LASTEXITCODE
        # /grant:r keeps the inheritance flags of an entry it replaces, so drop the
        # Users entry before re-adding it; the folder grant below stays folder-only.
        & icacls.exe $dataDir /remove:g '*S-1-5-32-545' | Out-Null
        & icacls.exe $dataDir /inheritance:r | Out-Null
        $strippedInheritance = $LASTEXITCODE
        & icacls.exe $dataDir /grant:r '*S-1-5-32-545:(RX)' | Out-Null
        $grantedUsersRx = $LASTEXITCODE

        if ($granted -ne 0 -or $strippedInheritance -ne 0 -or $grantedUsersRx -ne 0) {
            throw "Could not restrict permissions on $dataDir (icacls exit codes: grant=$granted, inheritance=$strippedInheritance, users=$grantedUsersRx). Run '.\scripts\setup.bat' as Administrator."
        }

        $existingChildren = @(Get-ChildItem -Force -LiteralPath $dataDir -ErrorAction SilentlyContinue)
        if ($existingChildren.Count -gt 0) {
            # Children from an earlier run carry the inherited Users entry, so they
            # end up with explicit grants only. Grant first and strip after, or a
            # live data.db would be unreadable while the strip is in effect.
            & icacls.exe "$dataDir\*" /grant:r '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' "*${currentUserSid}:(F)" /T /C | Out-Null
            $childGranted = $LASTEXITCODE
            & icacls.exe "$dataDir\*" /inheritance:r /T /C | Out-Null
            $childStripped = $LASTEXITCODE
            if ($childGranted -ne 0 -or $childStripped -ne 0) {
                Write-Log "Warning: could not update permissions on all existing files in $dataDir (grant=$childGranted, inheritance=$childStripped)." "Yellow"
            }
        }

        Write-Log "Data folder ready: $dataDir" "Green"
    }

    Write-Log "`nFocusBlock one-time setup complete!" "Green"
    Write-Log "Next step: run '.\scripts\start.bat' to launch FocusBlock." "Cyan"

    if ($ElevatedWindow -and -not $WhatIfPreference) {
        Read-Host "Press Enter to close this window"
    }
} catch {
    Show-ScriptFailure -Title "SETUP FAILED" -Message $_.Exception.Message -LogPath $LogPath -NoPrompt:$WhatIfPreference
    $exitCode = 1
} finally {
    Close-ScriptLog
}

exit $exitCode

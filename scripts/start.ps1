<#
.SYNOPSIS
    Daily launcher for FocusBlock local development on Windows.

.DESCRIPTION
    Requires one-time setup via .\scripts\setup.bat (scripts\setup.ps1) before
    the first launch. setup.ps1 builds and registers the Chrome native messaging
    host and secures %ProgramData%\FocusBlock; this launcher validates that
    setup has run, builds the extension and service, and starts the desktop app.

    Design rules (learned the hard way):
      1. Never run focus-service.exe / focus-native-host.exe out of `target\`.
         Tauri's build script copies `bundle_bins\*` over `target\debug\*` on every
         build. A running copy holds a lock and the build dies with "os error 32".
         Instead we copy the freshly built exe to %LOCALAPPDATA%\FocusBlock and run
         it from there.
      2. Never let the window close on an error without saying why. Every step is
         logged to logs\launcher.log and failures keep the window open.
      3. Never treat external tool output on stderr as a fatal PowerShell error.

.EXAMPLE
    .\scripts\start.bat

.EXAMPLE
    .\scripts\start.bat -DesktopOnly

.EXAMPLE
    .\scripts\start.bat -ExtensionOnly

.EXAMPLE
    .\scripts\start.bat -ServiceOnly
#>
[CmdletBinding()]
param(
    # Explicit aliases are required: with [CmdletBinding()] the documented
    # shortcuts would otherwise be ambiguous against the common parameters
    # (-d vs -Debug, -e vs -ErrorAction/-ErrorVariable) and fail before the
    # script starts.
    [Alias("d")][switch]$DesktopOnly,
    [Alias("e")][switch]$ExtensionOnly,
    [Alias("s")][switch]$ServiceOnly
)

$ErrorActionPreference = "Continue"
$ProgressPreference = "SilentlyContinue"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = (Get-Item -Path "$ScriptDir\..").FullName

. (Join-Path $ScriptDir "common.ps1")

$RunAll = -not ($DesktopOnly -or $ExtensionOnly -or $ServiceOnly)

$LogPath = Join-Path (Join-Path $root "logs") "launcher.log"
Initialize-ScriptLog -LogPath $LogPath -Header "FocusBlock launcher log - $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
Write-Log "Log file: $LogPath" "DarkGray"

# The app enforces browser/app policy, so it needs Administrator rights.
# ExtensionOnly does not.
if (-not $ExtensionOnly) {
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin) {
        Write-Host "Elevating to Administrator privileges..." -ForegroundColor Yellow
        $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$PSCommandPath`"")
        if ($DesktopOnly) { $argList += "-DesktopOnly" }
        if ($ExtensionOnly) { $argList += "-ExtensionOnly" }
        if ($ServiceOnly) { $argList += "-ServiceOnly" }
        try {
            Start-Process -FilePath "powershell.exe" -ArgumentList $argList -WorkingDirectory $root -Verb RunAs | Out-Null
        } catch {
            Write-Host ""
            Write-Host "Administrator permission was declined." -ForegroundColor Red
            Write-Host "FocusBlock needs it to enforce app blocking." -ForegroundColor Yellow
            Read-Host "Press Enter to close this window"
            Close-ScriptLog
            exit 1
        }
        Close-ScriptLog
        exit 0
    }
}

Write-Log "=========================================" "Cyan"
Write-Log "          FocusBlock Launcher            " "Cyan"
Write-Log "=========================================" "Cyan"

$serviceProcess = $null
$exitCode = 0

try {
    # ------------------------------------------------- 0 / one-time setup check
    $setupStatus = Get-FocusSetupStatus
    if (-not $setupStatus.IsComplete) {
        $missingSummary = $setupStatus.Missing -join ", "
        if ($ExtensionOnly) {
            Write-Log "Note: One-time setup is incomplete ($missingSummary). Run '.\scripts\setup.bat' as Administrator before using the desktop app or Chrome bridge." "Yellow"
        } else {
            throw "One-time setup has not been completed (missing: $missingSummary).`nRun '.\scripts\setup.bat' once first, then run '.\scripts\start.bat' again."
        }
    }

    # ---------------------------------------------------------------- 1 / tools
    Write-Log "`n[1/4] Checking tools..." "Yellow"
    $needsNode = $RunAll -or $DesktopOnly -or $ExtensionOnly
    $needsCargo = $RunAll -or $DesktopOnly -or $ServiceOnly

    if ($needsNode -and -not (Get-Command "node" -ErrorAction SilentlyContinue)) {
        throw "Node.js is not installed or not on PATH. Install it from https://nodejs.org/ and try again."
    }
    if ($needsNode -and -not (Get-Command "npm" -ErrorAction SilentlyContinue)) {
        throw "npm was not found on PATH. Reinstall Node.js from https://nodejs.org/ and try again."
    }
    if ($needsCargo -and -not (Get-Command "cargo" -ErrorAction SilentlyContinue)) {
        throw "Rust/Cargo is not installed or not on PATH. Install it from https://rustup.rs/ and try again."
    }
    Write-Log "Tools found." "Green"

    # --------------------------------------------------------- 2 / dependencies
    Write-Log "`n[2/4] Checking dependencies..." "Yellow"

    if ($RunAll -or $DesktopOnly) {
        if (-not (Test-Path "$root\apps\desktop\node_modules")) {
            Write-Log "Installing desktop dependencies..." "Gray"
            $code = Invoke-Logged -Command "npm --silent install --no-fund --no-audit" -WorkingDirectory "$root\apps\desktop"
            if ($code -ne 0) { throw "Desktop dependency install failed (exit $code)." }
        } else {
            Write-Log "Desktop dependencies present." "Green"
        }
    }

    if ($RunAll -or $ExtensionOnly) {
        if (-not (Test-Path "$root\apps\extension\node_modules")) {
            Write-Log "Installing extension dependencies..." "Gray"
            $code = Invoke-Logged -Command "npm --silent install --no-fund --no-audit" -WorkingDirectory "$root\apps\extension"
            if ($code -ne 0) { throw "Extension dependency install failed (exit $code)." }
        } else {
            Write-Log "Extension dependencies present." "Green"
        }
    }

    # -------------------------------------------------------- 3 / extension build
    if ($RunAll -or $ExtensionOnly) {
        Write-Log "`n[3/4] Building Chrome extension..." "Yellow"
        $code = Invoke-Logged -Command "npm run build" -WorkingDirectory "$root\apps\extension"
        if ($code -ne 0) { throw "Chrome extension build failed (exit $code)." }

        $extensionDist = "$root\apps\extension\dist"
        if (-not (Test-Path "$extensionDist\manifest.json")) {
            throw "Chrome extension build finished but $extensionDist\manifest.json is missing."
        }
        Write-Log "Chrome extension built successfully at:" "Green"
        Write-Log "  $extensionDist" "Cyan"
        Write-Log "To load in Chrome: open chrome://extensions -> enable 'Developer mode' -> click 'Load unpacked' -> select dist folder." "Gray"
    }

    if ($ExtensionOnly) {
        Write-Log "`nExtension build complete!" "Green"
        Read-Host "Press Enter to exit"
        exit 0
    }

    # --------------------------------------------------------------- 4 / service
    if ($RunAll -or $DesktopOnly -or $ServiceOnly) {
        Write-Log "`n[4/4] Starting FocusBlock Service..." "Yellow"

        # Only a service started from `target\debug` (older launcher versions, or
        # an installed service pointing there) locks the exe cargo replaces.
        # Healthy copies running from %LOCALAPPDATA% keep enforcing while we
        # build, so a failed build never leaves blocking switched off.
        $targetBinaries = "$root\target\*"
        Stop-FocusProcess -Name "focus-service" -OnlyFromPathLike $targetBinaries

        # Enforce the invariant: if anything still holds the repo binary, fail
        # with the holder's name instead of a raw cargo "os error 32".
        Assert-BuildArtifactsUnlocked -Paths @("$root\target\debug\focus-service.exe")

        $code = Invoke-Logged -Command "cargo build --bin focus-service" -WorkingDirectory $root
        if ($code -ne 0) { throw "Building focus-service failed (exit $code)." }

        $builtService = "$root\target\debug\focus-service.exe"
        if (-not (Test-Path $builtService)) {
            throw "focus-service.exe was not produced at $builtService."
        }

        # Build succeeded: replace the running service with the fresh binary.
        Stop-FocusProcess -Name "focus-service"

        # Run from a stable location so the desktop build never fights a lock.
        $runtimeDir = $setupStatus.RuntimeDir
        New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
        $stableService = "$runtimeDir\focus-service.exe"
        $copied = $false
        for ($attempt = 0; $attempt -lt 40 -and -not $copied; $attempt++) {
            try {
                Copy-Item -Path $builtService -Destination $stableService -Force -ErrorAction Stop
                $copied = $true
            } catch {
                Start-Sleep -Milliseconds 300
            }
        }
        if (-not $copied) { throw "Could not copy focus-service.exe to $stableService (file still in use)." }

        Write-Log "Launching FocusBlock Service from $stableService" "Gray"
        $serviceProcess = Start-Process -FilePath $stableService -ArgumentList "--console" -WorkingDirectory $root -WindowStyle Minimized -PassThru

        $pipeFound = $false
        for ($i = 0; $i -lt 30; $i++) {
            if ($serviceProcess.HasExited) { break }
            try {
                $pipeFound = [System.IO.Directory]::GetFiles('\\.\pipe\') -contains '\\.\pipe\focusblock'
            } catch {
                $pipeFound = $false
            }
            if ($pipeFound) { break }
            Start-Sleep -Milliseconds 500
        }

        if ($pipeFound) {
            Write-Log "FocusBlock Service ready." "Green"
        } elseif ($serviceProcess.HasExited) {
            throw "FocusBlock Service stopped immediately (exit $($serviceProcess.ExitCode)). Run '.\scripts\start.bat -ServiceOnly' to see its output."
        } else {
            Write-Log "FocusBlock Service is still starting (compiling/warming up)." "Yellow"
        }

        if ($ServiceOnly) {
            Write-Log "`nFocusBlock Service running. Press Ctrl+C in this terminal to stop." "Green"
            while ($serviceProcess -and -not $serviceProcess.HasExited) {
                Start-Sleep -Seconds 1
            }
            exit 0
        }
    }

    # ----------------------------------------------------------- 4b / desktop app
    if ($RunAll -or $DesktopOnly) {
        Write-Log "`nStarting FocusBlock Desktop App..." "Yellow"

        Stop-FocusProcess -Name "desktop"
        # Tauri copies over target\debug\focus-native-host.exe; only hosts
        # running from target\ hold that file.
        Stop-FocusProcess -Name "focus-native-host" -OnlyFromPathLike "$root\target\*"

        # Last line of defence: these are exactly the files Tauri overwrites.
        Assert-BuildArtifactsUnlocked -Paths @(
            "$root\target\debug\focus-service.exe",
            "$root\target\debug\focus-native-host.exe",
            "$root\target\debug\desktop.exe"
        )

        Write-Log "App window will open shortly. Press Ctrl+C in this terminal to stop." "Gray"
        Write-Log "Live output is also saved to: $LogPath" "DarkGray"
        Write-Log ""

        $appCode = Invoke-Logged -Command "npm run tauri dev" -WorkingDirectory "$root\apps\desktop"
        if ($appCode -ne 0) {
            throw "The desktop app exited with code $appCode. The full build output is in the log file above."
        }
        Write-Log "`nFocusBlock Desktop App closed." "Green"
    }
} catch {
    Show-ScriptFailure -Title "LAUNCH FAILED" -Message $_.Exception.Message -LogPath $LogPath
    $exitCode = 1
} finally {
    if ($serviceProcess -and -not $serviceProcess.HasExited) {
        Write-Log "`nStopping FocusBlock Service..." "Gray"
        Stop-Process -Id $serviceProcess.Id -Force -ErrorAction SilentlyContinue
    }
    Close-ScriptLog
}

exit $exitCode

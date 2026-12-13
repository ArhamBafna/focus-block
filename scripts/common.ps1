# Shared helpers for FocusBlock setup and launcher scripts.

$script:LogWriter = $null

function Initialize-ScriptLog {
    param(
        [Parameter(Mandatory = $true)][string]$LogPath,
        [Parameter(Mandatory = $true)][string]$Header
    )

    $logDir = Split-Path -Parent $LogPath
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null

    # One writer for the whole run: simple, fast, and immune to the transient
    # file locks that Add-Content hits when an antivirus scanner touches the log.
    try {
        $script:LogWriter = New-Object System.IO.StreamWriter($LogPath, $false, (New-Object System.Text.UTF8Encoding($false)))
        $script:LogWriter.AutoFlush = $true
    } catch {
        $script:LogWriter = $null
    }

    Add-LogLine $Header
    Add-LogLine ""
}

function Add-LogLine {
    param([string]$Line)
    if ($script:LogWriter) {
        try { $script:LogWriter.WriteLine($Line) } catch { }
    }
}

function Close-ScriptLog {
    if ($script:LogWriter) {
        try { $script:LogWriter.Dispose() } catch { }
        $script:LogWriter = $null
    }
}

function Write-Log {
    param(
        [string]$Message = "",
        [string]$Color = "Gray"
    )
    Write-Host $Message -ForegroundColor $Color
    Add-LogLine $Message
}

# Runs a command through cmd.exe, shows its output live AND appends it to the log.
# Returns the real exit code of the command.
function Invoke-Logged {
    param(
        [Parameter(Mandatory = $true)][string]$Command,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory
    )
    Push-Location $WorkingDirectory
    try {
        # The redirection sits outside the parentheses so *everything* the
        # command writes (stdout AND stderr) goes to one stream: shown live and
        # saved to the log.
        & cmd.exe /c "($Command) 2>&1" | ForEach-Object {
            Add-LogLine $_
            Write-Host $_
        }
        return $LASTEXITCODE
    } finally {
        Pop-Location
    }
}

function Stop-FocusProcess {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        # Optional wildcard. When set, only processes running from a matching
        # path are stopped - e.g. only the copies inside this repo's target\.
        [string]$OnlyFromPathLike = $null
    )
    $procs = @(Get-Process -Name $Name -ErrorAction SilentlyContinue)

    if ($OnlyFromPathLike) {
        $matching = @()
        foreach ($p in $procs) {
            $exe = $null
            try { $exe = $p.Path } catch { $exe = $null }
            if ($exe -and ($exe -like $OnlyFromPathLike)) { $matching += $p }
        }
        $procs = $matching
    }

    if ($procs.Count -eq 0) { return }
    Write-Log "Stopping running $Name process(es)..." "Gray"
    foreach ($p in $procs) {
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    }
    # Windows keeps an executable locked for a moment after the process exits.
    for ($i = 0; $i -lt 25; $i++) {
        if (-not (Get-Process -Name $Name -ErrorAction SilentlyContinue)) { return }
        Start-Sleep -Milliseconds 200
    }
}

function Get-FileHolders {
    param([Parameter(Mandatory = $true)][string]$Path)
    $holders = @()
    try {
        $procs = Get-CimInstance Win32_Process -ErrorAction Stop
        foreach ($p in $procs) {
            $exe = $null
            try { $exe = $p.ExecutablePath } catch { $exe = $null }
            if ($exe -and ($exe -ieq $Path)) {
                $holders += "$($p.Name) (PID $($p.ProcessId))"
            }
        }
    } catch {
        # CIM unavailable - callers fall back to a warning.
    }
    return $holders
}

# Tauri overwrites these files while building the desktop app. If one of them is
# still running, the build fails with "os error 32". Fail early, with a reason.
function Assert-BuildArtifactsUnlocked {
    param([string[]]$Paths)
    foreach ($path in $Paths) {
        if (-not (Test-Path $path)) { continue }
        try {
            $stream = [System.IO.File]::Open($path, 'Open', 'ReadWrite', 'None')
            $stream.Close()
        } catch {
            $holders = @(Get-FileHolders -Path $path)
            if ($holders.Count -gt 0) {
                throw "Build file is locked by a running process: $path`n         Held by: $($holders -join ', ')`n         Stop it and run the script again."
            }
            Write-Log "Note: could not verify write access to $path (continuing)." "Yellow"
        }
    }
}

function Show-ScriptFailure {
    param(
        [Parameter(Mandatory = $true)][string]$Title,
        [Parameter(Mandatory = $true)][string]$Message,
        [string]$LogPath = $null,
        [switch]$NoPrompt
    )
    Write-Log ""
    Write-Log "=========================================" "Red"
    $padLeft = [Math]::Max(0, [Math]::Floor((41 - $Title.Length) / 2))
    Write-Log ("{0,-41}" -f ((" " * $padLeft) + $Title)) "Red"
    Write-Log "=========================================" "Red"
    Write-Log $Message "Red"
    if ($LogPath) {
        Write-Log ""
        Write-Log "The full log is saved here:" "Yellow"
        Write-Log "  $LogPath" "Cyan"
    }
    Write-Log ""
    if (-not $NoPrompt) {
        Read-Host "Press Enter to close this window"
    }
}

function Get-FocusSetupStatus {
    $runtimeDir = Join-Path $env:LOCALAPPDATA "FocusBlock"
    $stableHost = Join-Path $runtimeDir "focus-native-host.exe"
    $manifestPath = Join-Path $runtimeDir "com.focusblock.bridge.json"
    $regKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.focusblock.bridge"
    $dataDir = Join-Path $env:ProgramData "FocusBlock"

    $missing = [System.Collections.Generic.List[string]]::new()
    if (-not (Test-Path -LiteralPath $stableHost)) {
        $missing.Add("native host binary ($stableHost)")
    }
    if (-not (Test-Path -LiteralPath $manifestPath)) {
        $missing.Add("native messaging manifest ($manifestPath)")
    }

    $regValid = $false
    if (Test-Path -Path $regKey) {
        try {
            $regDefault = (Get-ItemProperty -Path $regKey -Name "(Default)" -ErrorAction Stop).'(Default)'
            if ($regDefault -and ($regDefault -ieq $manifestPath)) {
                $regValid = $true
            }
        } catch {
            $regValid = $false
        }
    }
    if (-not $regValid) {
        $missing.Add("Chrome native messaging registry entry ($regKey)")
    }

    if (-not (Test-Path -LiteralPath $dataDir)) {
        $missing.Add("FocusBlock data folder ($dataDir)")
    } else {
        $aclHardened = $false
        try {
            $acl = Get-Acl -LiteralPath $dataDir -ErrorAction Stop
            if ($acl.AreAccessRulesProtected) {
                $writeMask = [System.Security.AccessControl.FileSystemRights]::Write `
                    -bor [System.Security.AccessControl.FileSystemRights]::Modify `
                    -bor [System.Security.AccessControl.FileSystemRights]::FullControl
                $permissive = $acl.Access | Where-Object {
                    $_.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and
                    ($_.FileSystemRights -band $writeMask) -ne 0 -and
                    $_.IdentityReference.Value -match '(^|\\)(Users|Everyone)$'
                }
                if (-not $permissive) {
                    $aclHardened = $true
                }
            }
        } catch {
            $aclHardened = $false
        }
        if (-not $aclHardened) {
            $missing.Add("FocusBlock data folder permissions ($dataDir is not hardened)")
        }
    }

    return [pscustomobject]@{
        IsComplete   = ($missing.Count -eq 0)
        Missing      = @($missing)
        RuntimeDir   = $runtimeDir
        StableHost   = $stableHost
        ManifestPath = $manifestPath
        RegKey       = $regKey
        DataDir      = $dataDir
    }
}

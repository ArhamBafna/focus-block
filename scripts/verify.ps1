<#
.SYNOPSIS
    Cold-start verification of an isolated FocusBlock background service.

.DESCRIPTION
    Builds `focus-service` and the `verify_flow` example, starts an isolated
    `focus-service` instance in console/practice mode (temporary SQLite DB,
    temporary named pipe, `--no-app-enforce`, no Admin UAC required), runs
    end-to-end IPC + policy + lock checks against it, and cleans up.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = (Get-Item -Path "$ScriptDir\..").FullName

$runId = [guid]::NewGuid().ToString("N").Substring(0, 8)
$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) "focusblock-verify-$runId"
$tempDb = Join-Path $tempDir "data.db"
$tempPipe = "\\.\pipe\focusblock-verify-$runId"

New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

$serviceProc = $null
try {
    Push-Location $RepoRoot
    try {
        Write-Host "Building focus-service and verify_flow..." -ForegroundColor Cyan
        cargo build -p focus-service --bin focus-service --example verify_flow
        if ($LASTEXITCODE -ne 0) {
            throw "cargo build failed with exit code $LASTEXITCODE"
        }

        $serviceExe = Join-Path $RepoRoot "target\debug\focus-service.exe"
        if (-not (Test-Path $serviceExe)) {
            throw "Expected service binary not found at $serviceExe"
        }

        Write-Host "Starting isolated focus-service (pipe: $tempPipe, db: $tempDb)..." -ForegroundColor Cyan
        $serviceProc = Start-Process -FilePath $serviceExe `
            -ArgumentList @("--console", "--db-path", $tempDb, "--pipe-name", $tempPipe, "--no-app-enforce") `
            -PassThru `
            -NoNewWindow

        # Wait briefly for pipe creation (up to 10s)
        $deadline = (Get-Date).AddSeconds(10)
        while ((Get-Date) -lt $deadline) {
            if ($serviceProc.HasExited) {
                throw "focus-service exited prematurely with code $($serviceProc.ExitCode)"
            }
            if (Test-Path $tempPipe) {
                break
            }
            Start-Sleep -Milliseconds 100
        }

        Write-Host "Running verify_flow against isolated service..." -ForegroundColor Cyan
        cargo run -p focus-service --example verify_flow -- --pipe-name $tempPipe
        if ($LASTEXITCODE -ne 0) {
            throw "verify_flow failed with exit code $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
} finally {
    if ($null -ne $serviceProc -and -not $serviceProc.HasExited) {
        Stop-Process -Id $serviceProc.Id -Force -ErrorAction SilentlyContinue
        $serviceProc.WaitForExit(3000) | Out-Null
    }
    if (Test-Path $tempDir) {
        Remove-Item -Recurse -Force $tempDir -ErrorAction SilentlyContinue
    }
}

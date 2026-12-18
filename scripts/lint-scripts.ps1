$scripts = Get-ChildItem -Path "$PSScriptRoot\..\scripts" -Filter *.ps1
$hasError = $false

foreach ($script in $scripts) {
    $parseErrors = $null
    $tokens = $null
    $null = [System.Management.Automation.Language.Parser]::ParseFile($script.FullName, [ref]$tokens, [ref]$parseErrors)
    
    if ($parseErrors -and $parseErrors.Count -gt 0) {
        Write-Host "ERROR in $($script.Name):" -ForegroundColor Red
        foreach ($err in $parseErrors) {
            Write-Host "  Line $($err.Extent.StartLineNumber): $($err.Message)" -ForegroundColor Red
        }
        $hasError = $true
    } else {
        Write-Host "OK: $($script.Name)" -ForegroundColor Green
    }
}

if ($hasError) {
    exit 1
}

$batchFiles = Get-ChildItem -Path "$PSScriptRoot\..\scripts" -Filter *.bat
foreach ($bat in $batchFiles) {
    $content = Get-Content -Path $bat.FullName -Raw
    if ($content -match '(?i)\b(Invoke-Expression|iex)\b') {
        Write-Host "ERROR in $($bat.Name): Invoke-Expression / embedded PowerShell is not allowed in .bat shims. Put PowerShell logic in a .ps1 file." -ForegroundColor Red
        $hasError = $true
    } else {
        Write-Host "OK: $($bat.Name)" -ForegroundColor Green
    }
}

if ($hasError) {
    exit 1
}
Write-Host "`nAll scripts passed lint checks." -ForegroundColor Green
exit 0

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Get-Item -Path "$scriptDir\..").FullName

$roots = @(
    (Join-Path $repoRoot "apps\desktop\src"),
    (Join-Path $repoRoot "apps\extension\popup")
)

$tokenAllowlistFiles = @(
    (Join-Path $repoRoot "apps\desktop\src\App.css"),
    (Join-Path $repoRoot "apps\extension\popup\App.css")
)

$violations = [System.Collections.Generic.List[string]]::new()

foreach ($root in $roots) {
    if (-not (Test-Path $root)) { continue }
    $files = Get-ChildItem -Path $root -Include *.tsx, *.css -Recurse | Where-Object {
        $_.Name -notlike "*.test.tsx" -and $_.Name -notlike "*.spec.tsx"
    }

    foreach ($file in $files) {
        $isTokenFile = $tokenAllowlistFiles -contains $file.FullName
        $lines = Get-Content -Path $file.FullName

        for ($i = 0; $i -lt $lines.Count; $i++) {
            $lineNum = $i + 1
            $line = $lines[$i]
            $relPath = $file.FullName.Substring($repoRoot.Length + 1)

            if ($line -match '(?i)#000000\b') {
                $violations.Add("${relPath}:${lineNum}: banned pure black #000000 (use var(--color-vast) / #1a1a1a)")
            }

            if ($line -match '(?i)#ffffff\b') {
                $isTokenDef = $isTokenFile -and ($line -match '^\s*--color-white:\s*#ffffff;')
                if (-not $isTokenDef) {
                    $violations.Add("${relPath}:${lineNum}: banned raw #ffffff (use var(--color-white) or var(--color-surface))")
                }
            }

            if ($line -match '(?i)(linear-gradient|radial-gradient|conic-gradient)') {
                $violations.Add("${relPath}:${lineNum}: banned CSS gradient (WisprFlow UI uses flat surfaces)")
            }

            if ($line.Contains([char]0x26A0) -or $line.Contains([char]0x25CF)) {
                $violations.Add("${relPath}:${lineNum}: banned raw Unicode warning/dot symbol (use an SVG or Lucide icon)")
            }
        }
    }
}

if ($violations.Count -gt 0) {
    Write-Host "UI token lint failed with $($violations.Count) violation(s):" -ForegroundColor Red
    foreach ($v in $violations) {
        Write-Host "  $v" -ForegroundColor Red
    }
    exit 1
}

Write-Host "All UI files passed WisprFlow token checks." -ForegroundColor Green
exit 0

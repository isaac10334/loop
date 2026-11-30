# Real relocated PATH executable checks. Requires the repository's pinned Rust compiler.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Binary)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$source = (Resolve-Path -LiteralPath $Binary).Path
$stage = Join-Path ([IO.Path]::GetTempPath()) ('loop-cli-version-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
$exe = Join-Path $stage 'loop.exe'
Copy-Item -LiteralPath $source -Destination $exe
$actual = ((& $exe --version) -replace '^loop ', '').Trim()
if ($LASTEXITCODE -or $actual -notmatch '^\d+\.\d+\.\d+$') { throw 'Cannot identify exact CLI version.' }
# A native fake Bun records *any* invocation, including --version, then exits.
$markerSource = Join-Path $stage 'bun-marker.rs'
@'
fn main() {
    std::fs::write(std::env::current_exe().unwrap().with_file_name("child.marker"), b"invoked").unwrap();
    std::process::exit(91);
}
'@ | Set-Content -LiteralPath $markerSource -Encoding utf8
& rustc --edition 2024 --crate-name bun_marker $markerSource -o (Join-Path $stage 'bun.exe')
if ($LASTEXITCODE) { throw 'Could not compile the child-invocation marker.' }
$oldPath = $env:Path
$oldBun = $env:LOOP_BUN
$outcomes = @()
try {
    $env:Path = "$stage;$env:windir\System32;$env:windir"
    $env:LOOP_BUN = Join-Path $stage 'bun.exe'
    if ((Get-Command loop).Source -ne $exe) { throw 'Unexpected PATH resolution.' }
    foreach ($case in @('mismatch', 'malformed', 'unreadable', 'directory', 'absent', 'match-without-trust')) {
        $root = Join-Path $stage $case
        New-Item -ItemType Directory -Path $root | Out-Null
        # Config evaluation and application launch have separate observable markers.
        @'
await Bun.write("evaluation.marker", "evaluated");
throw new Error("config must not evaluate");
'@ | Set-Content -LiteralPath (Join-Path $root 'loop.config.ts') -Encoding utf8
        'await Bun.write("launch.marker", "launched");' | Set-Content -LiteralPath (Join-Path $root 'app.ts') -Encoding utf8
        $pin = switch ($case) {
            'mismatch' { if ($actual -eq '99.99.99') { '98.98.98' } else { '99.99.99' } }
            'malformed' { '^' + $actual }
            'match-without-trust' { $actual }
            'unreadable' { $actual }
        }
        $requirement = Join-Path $root '.loop-cli-version'
        if ($case -eq 'directory') {
            New-Item -ItemType Directory -Path $requirement | Out-Null
        } elseif ($case -ne 'absent') {
            [IO.File]::WriteAllText($requirement, $pin)
        }
        $stdout = Join-Path $root 'stdout.json'
        $stderr = Join-Path $root 'stderr.txt'
        $arguments = 'dev "' + $root + '" --config loop.config.ts --json'
        # Trust on rejection cases proves the version guard still precedes Bun.
        if ($case -in @('mismatch', 'malformed', 'unreadable', 'directory')) { $arguments += ' --trust-local-config' }
        # A sharing violation proves a real read failure without changing user ACLs.
        $locked = $null
        try {
            if ($case -eq 'unreadable') {
                $locked = [IO.File]::Open($requirement, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
            }
            $process = Start-Process -FilePath (Get-Command loop).Source -ArgumentList $arguments -NoNewWindow -Wait -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
        } finally {
            if ($null -ne $locked) { $locked.Dispose() }
        }
        $result = Get-Content -LiteralPath $stdout -Raw | ConvertFrom-Json
        $diagnostic = $result.diagnostics[0]
        $expected = switch ($case) {
            'mismatch' { 'E_CLI_VERSION' }
            'malformed' { 'E_CLI_REQUIREMENT' }
            'unreadable' { 'E_CLI_REQUIREMENT' }
            'directory' { 'E_CLI_REQUIREMENT' }
            default { 'E_CONFIG_TRUST' }
        }
        $exitCode = if ($expected -eq 'E_CONFIG_TRUST') { 3 } else { 2 }
        if ($process.ExitCode -ne $exitCode -or $diagnostic.code -ne $expected -or $result.status -ne 'failed' -or $result.schemaVersion -ne 1) { throw "Unexpected $case result." }
        $errorText = Get-Content -LiteralPath $stderr -Raw
        $visible = $diagnostic.message + $errorText
        if ($case -ne 'absent') {
            if (!$visible.Contains("actual $actual") -or !$visible.Contains($exe)) { throw "Missing binary identity in $case." }
        }
        if ($case -eq 'unreadable' -and !$visible.Contains('cannot read')) { throw 'Unreadable case did not exercise a read failure.' }
        if ($case -eq 'mismatch' -and !$visible.Contains("required $pin")) { throw 'Missing required version.' }
        if ($case -eq 'match-without-trust' -and !$errorText.Contains("requirement matched: required $actual")) { throw 'Match not visible on stderr.' }
        $child = Test-Path -LiteralPath (Join-Path $stage 'child.marker')
        $evaluation = Test-Path -LiteralPath (Join-Path $root 'evaluation.marker')
        $launch = (Test-Path -LiteralPath (Join-Path $root 'launch.marker')) -or (Test-Path -LiteralPath (Join-Path $root '.loop'))
        if ($child -or $evaluation -or $launch) { throw "Unexpected child, evaluation or launch in $case." }
        $outcomes += [pscustomobject]@{ case=$case; exit=$process.ExitCode; code=$diagnostic.code; child=$child; evaluation=$evaluation; launch=$launch; json=$true }
    }
    $receipt = [pscustomobject]@{ executable=$exe; version=$actual; sha256=(Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash; outcomes=$outcomes }
    $receipt | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $stage 'evidence.json') -Encoding utf8
    $receipt | ConvertTo-Json -Depth 5 | Write-Host
    Write-Host "PASS: relocated PATH CLI version guard. Evidence retained: $stage"
} finally {
    $env:Path = $oldPath
    if ($null -eq $oldBun) { Remove-Item Env:LOOP_BUN -ErrorAction SilentlyContinue } else { $env:LOOP_BUN = $oldBun }
}

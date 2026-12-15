#Requires -Version 7.0
# External, warm-cache Rust component smoke. This is not a network-isolation test.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Binary)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$source = (Resolve-Path -LiteralPath $Binary).Path
if (!(Test-Path -LiteralPath $source -PathType Leaf)) { throw 'Binary must be a file.' }
$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
$cargoBin = Join-Path $cargoHome 'bin'
if (!(Test-Path -LiteralPath (Join-Path $cargoBin 'cargo.exe') -PathType Leaf)) { throw "Rust cargo proxy not found in $cargoBin" }
# Keep build-script object paths short enough for the Windows linker.
$stage = Join-Path ([IO.Path]::GetTempPath()) ('lp-' + [IO.Path]::GetRandomFileName())
New-Item -ItemType Directory -Path $stage | Out-Null
$exe = Join-Path $stage 'loop.exe'
Copy-Item -LiteralPath $source -Destination $exe
$hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
$evidence = Join-Path $stage 'transcript.txt'
$childDirs = @($cargoBin, (Join-Path $env:SystemRoot 'System32'), $env:SystemRoot, (Join-Path $env:SystemRoot 'System32\Wbem'))
foreach ($dir in $childDirs) {
    foreach ($tool in @('bun.exe', 'bun.cmd', 'bun.bat', 'node.exe', 'node.cmd', 'node.bat')) {
        if (Test-Path -LiteralPath (Join-Path $dir $tool)) { throw "Child PATH would expose $tool in $dir; evidence: $stage" }
    }
}
$childPath = $childDirs -join ';'
@("source=$source", "binary=$exe", "sha256=$hash", "childPath=$childPath", 'scope=existing Cargo cache; no network isolation, GPU or desktop claim') | Set-Content -LiteralPath $evidence -Encoding UTF8
Write-Host "Evidence: $stage"

function Invoke-Loop([string]$key, [string[]]$arguments) {
    $stdout = Join-Path $stage "$key.stdout.txt"
    $stderr = Join-Path $stage "$key.stderr.txt"
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $exe
    foreach ($arg in $arguments) { $info.ArgumentList.Add($arg) }
    $info.WorkingDirectory = $stage
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.CreateNoWindow = $true
    $info.EnvironmentVariables['PATH'] = $childPath
    $info.EnvironmentVariables['RUSTUP_AUTO_INSTALL'] = '0'
    $info.EnvironmentVariables.Remove('LOOP_HOST_SOURCE')
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $info
    [void]$process.Start()
    $outTask = $process.StandardOutput.ReadToEndAsync()
    $errTask = $process.StandardError.ReadToEndAsync()
    $process.WaitForExit()
    $out = $outTask.GetAwaiter().GetResult()
    $err = $errTask.GetAwaiter().GetResult()
    $code = $process.ExitCode
    $process.Dispose()
    [IO.File]::WriteAllText($stdout, $out)
    [IO.File]::WriteAllText($stderr, $err)
    $encodedArgs = ConvertTo-Json -InputObject $arguments -Compress
    Add-Content -LiteralPath $evidence -Value @("[$key]", "args=$encodedArgs", "exit=$code", "stdout=$stdout", "stderr=$stderr")
    return @{ ExitCode = $code; Out = $out; Err = $err }
}
function Require-Success($result, [string]$key) {
    if ($result.ExitCode -ne 0) {
        # Never publish arbitrary child output: paths, registry URLs and credentials
        # can appear in Cargo diagnostics. Extract only safe, actionable tokens.
        $diagnostics = $result.Out + "`n" + $result.Err
        foreach ($match in [regex]::Matches($diagnostics, 'no matching package named [`'']([A-Za-z0-9_-]+)[`''] found')) {
            Write-Host "Cargo cache is missing package: $($match.Groups[1].Value)"
        }
        foreach ($match in [regex]::Matches($diagnostics, '(?<![A-Za-z0-9_])E_[A-Z0-9_]+(?![A-Za-z0-9_])')) {
            Write-Host "Diagnostic code: $($match.Value)"
        }
        if ($key -eq 'offline build') {
            Write-Host 'Check the pinned Rust toolchain and run cargo fetch --locked for the generated component manifest on a connected machine; the offline gate must remain frozen.'
        }
        throw "$key failed with exit $($result.ExitCode); full local diagnostics: $evidence"
    }
}
try {
    $project = Join-Path $stage 'rust-component'
    if (Test-Path -LiteralPath $project) { throw 'Project path unexpectedly exists.' }
    $create = Invoke-Loop 'create' @('create', $project, '--template', 'component', '--language', 'rust', '--yes')
    Require-Success $create 'create'
    $lock = Join-Path $project 'component\Cargo.lock'
    if (!(Test-Path -LiteralPath $lock -PathType Leaf)) { throw "Generated Cargo.lock missing: $lock" }
    $lockHash = (Get-FileHash -LiteralPath $lock -Algorithm SHA256).Hash.ToLowerInvariant()
    Add-Content -LiteralPath $evidence -Value "lock.sha256=$lockHash"
    $inspect = Invoke-Loop 'inspect' @('inspect', $project, '--json')
    Require-Success $inspect 'inspect'
    $inspection = $inspect.Out | ConvertFrom-Json
    if ($inspection.executedConfig -ne $false -or !$inspection.result.legacyManifest) {
        throw 'Default inspection did not report an inert legacy source project.'
    }
    $build = Invoke-Loop 'build' @('build', $project, '--offline')
    Require-Success $build 'offline build'
    if ((Get-FileHash -LiteralPath $lock -Algorithm SHA256).Hash.ToLowerInvariant() -ne $lockHash) {
        throw 'Offline build modified the checked lockfile.'
    }
    if ($build.Out.Trim() -notmatch '^Built (.+\.wasm)$') {
        throw 'Build did not report a Component artifact.'
    }
    $wasm = $Matches[1]
    if (!(Test-Path -LiteralPath $wasm -PathType Leaf)) { throw "Built component missing: $wasm" }
    Add-Content -LiteralPath $evidence -Value "wasm.sha256=$((Get-FileHash -LiteralPath $wasm -Algorithm SHA256).Hash.ToLowerInvariant())"
    $run = Invoke-Loop 'run' @('run', $wasm, '--headless', '--actions', 'refresh,increment,delayed-increment,write-note')
    Require-Success $run 'headless run'
    $lines = @($run.Out -split "\r?\n" | Where-Object { $_.Trim() })
    if ($lines.Count -ne 4) { throw "Expected four headless views, got $($lines.Count)." }
    $views = @($lines | ForEach-Object { $_ | ConvertFrom-Json })
    for ($i = 0; $i -lt 4; $i++) {
        if ($views[$i].count -ne @(0, 1, 2, 2)[$i]) { throw "Unexpected count in view $i." }
    }
    if ($views[3].status -notmatch '(?i)write:.*denied') { throw 'Write denial missing from final view status.' }
    # Rename only our own generated lock and always restore it, including on failure.
    $savedLock = "$lock.smoke-saved"
    if (Test-Path -LiteralPath $savedLock) { throw 'Unexpected saved lock already exists.' }
    Move-Item -LiteralPath $lock -Destination $savedLock
    try {
        $missing = Invoke-Loop 'missing-lock' @('build', $project, '--offline')
        if ($missing.ExitCode -eq 0 -or ($missing.Out + $missing.Err) -notmatch '(?i)Cargo\.lock' -or ($missing.Out + $missing.Err) -notmatch '(?i)(generate|create|online|without\s+--offline)') { throw 'Missing-lock offline failure was not actionable.' }
    } finally { Move-Item -LiteralPath $savedLock -Destination $lock }
    $invalid = Invoke-Loop 'native-rust-rejection' @('create', (Join-Path $stage 'invalid-native'), '--kit', 'native', '--language', 'rust', '--yes', '--json')
    if ($invalid.ExitCode -eq 0 -or ($invalid.Out + $invalid.Err) -notmatch [regex]::Escape('loop create <path> --template desktop --language rust --yes')) { throw 'Native/Rust rejection did not contain the exact desktop template hint.' }
    Add-Content -LiteralPath $evidence -Value 'result=PASS'
    Write-Host "PASS: external warm-cache Rust component smoke. Evidence: $stage"
} catch {
    Add-Content -LiteralPath $evidence -Value "result=FAIL $($_.Exception.Message)"
    throw
}

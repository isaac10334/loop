#Requires -Version 7.0
<#
.SYNOPSIS
  Hostile clean-room verification matrix for the relocated Windows Loop CLI and
  external Rust game host (--template game --language rust).

  Tests (without checkout, LOOP_HOST_SOURCE, or Bun/Node on PATH):
   1. Path with spaces + fresh user profile (USERPROFILE/LOCALAPPDATA/APPDATA/TEMP)
   2. Inert `loop inspect --json` (zero execution)
   3. Unapproved pinned tool refusal (E_TOOL_UNAPPROVED)
   4. Missing tool (empty PATH -> E_TOOL_MISSING) & missing offline cache/lock (E_OFFLINE_LOCK_MISSING / E_OFFLINE_BUILD_FAILED)
   5. Explicit tool consent (--approve-tools), build DAG receipt, and tool checksum mismatch refusal (E_TOOL_CHECKSUM_MISMATCH)
   6. Brush asset checksum mismatch refusal (E_CHECKSUM_MISMATCH)
   7. Exact headless replay parity: full trace vs prefix -> scoped checkpoint -> suffix, plus wrong-scope, wrong-brush, and overwrite refusal
   8. Two concurrent instances (`sim-a` and `sim-b`): `loop stop sim-a` stops ONLY `sim-a` with stop receipt while `sim-b` completes cleanly
   9. Offline frozen rebuild & cache hit preserving Component Cargo.lock SHA-256
  10. Optional `-NativeGpu`: real Vulkan wgpu two-viewport smoke (resize, dispose, restart), PNG screenshot capture, stateSha256 parity with headless replay, and 1080p direct vs HUD frame-time tail benchmarks
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Binary,
    [switch]$NativeGpu = $false,
    [string]$ScreenshotOut = '',
    [string]$ReceiptOut = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$source = (Resolve-Path -LiteralPath $Binary).Path
if (!(Test-Path -LiteralPath $source -PathType Leaf)) { throw "Binary not found: $source" }
if ($ScreenshotOut -and ![IO.Path]::IsPathRooted($ScreenshotOut)) {
    $ScreenshotOut = [IO.Path]::GetFullPath((Join-Path (Get-Location).Path $ScreenshotOut))
}
if ($ReceiptOut -and ![IO.Path]::IsPathRooted($ReceiptOut)) {
    $ReceiptOut = [IO.Path]::GetFullPath((Join-Path (Get-Location).Path $ReceiptOut))
}

$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
$rustupHome = if ($env:RUSTUP_HOME) { $env:RUSTUP_HOME } else { Join-Path $env:USERPROFILE '.rustup' }
$cargoBin = Join-Path $cargoHome 'bin'
if (!(Test-Path -LiteralPath (Join-Path $cargoBin 'cargo.exe') -PathType Leaf)) {
    throw "cargo.exe not found in $cargoBin"
}

# Keep room for MSVC's build-script object names under the hosted runner's
# longer profile path. The relocated binary, project and profile still have spaces.
$stage = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())
New-Item -ItemType Directory -Path $stage | Out-Null
$binDir = Join-Path $stage 'relocated bin'
$freshProfile = Join-Path $stage 'Fresh User Profile'
$freshLocal = Join-Path $freshProfile 'AppData\Local'
$freshRoaming = Join-Path $freshProfile 'AppData\Roaming'
$freshTemp = Join-Path $freshProfile 'Temp'
$workDir = Join-Path $stage 'Game Root'
foreach ($d in @($binDir, $freshLocal, $freshRoaming, $freshTemp, $workDir)) {
    New-Item -ItemType Directory -Force -Path $d | Out-Null
}

$exe = Join-Path $binDir 'loop.exe'
Copy-Item -LiteralPath $source -Destination $exe
$exeHash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()

$cleanPathDirs = @($binDir, $cargoBin, (Join-Path $env:SystemRoot 'System32'), $env:SystemRoot, (Join-Path $env:SystemRoot 'System32\Wbem'))
foreach ($dir in $cleanPathDirs) {
    foreach ($tool in @('bun.exe', 'bun.cmd', 'bun.bat', 'node.exe', 'node.cmd', 'node.bat')) {
        if (Test-Path -LiteralPath (Join-Path $dir $tool)) {
            throw "Hostile matrix PATH unexpectedly exposes $tool in $dir"
        }
    }
}
$cleanPath = $cleanPathDirs -join ';'

function Invoke-IsolatedLoop {
    param(
        [string]$Label,
        [string[]]$Arguments,
        [string]$OverridePath = $cleanPath,
        [string]$OverrideCargoHome = $cargoHome,
        [string]$OverrideRustupHome = $rustupHome
    )
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $exe
    foreach ($a in $Arguments) { $info.ArgumentList.Add($a) }
    $info.WorkingDirectory = $workDir
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.CreateNoWindow = $true
    $info.EnvironmentVariables['PATH'] = $OverridePath
    $info.EnvironmentVariables['USERPROFILE'] = $freshProfile
    $info.EnvironmentVariables['LOCALAPPDATA'] = $freshLocal
    $info.EnvironmentVariables['APPDATA'] = $freshRoaming
    $info.EnvironmentVariables['TEMP'] = $freshTemp
    $info.EnvironmentVariables['TMP'] = $freshTemp
    $info.EnvironmentVariables['CARGO_HOME'] = $OverrideCargoHome
    $info.EnvironmentVariables['RUSTUP_HOME'] = $OverrideRustupHome
    $info.EnvironmentVariables['RUSTUP_AUTO_INSTALL'] = '0'
    $info.EnvironmentVariables.Remove('LOOP_HOST_SOURCE')

    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $info
    [void]$p.Start()
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    $p.WaitForExit()
    $out = $outTask.GetAwaiter().GetResult()
    $err = $errTask.GetAwaiter().GetResult()
    $code = $p.ExitCode
    $p.Dispose()
    return [pscustomobject]@{ Label = $Label; ExitCode = $code; Out = $out; Err = $err }
}

function Require-Ok($res) {
    if ($res.ExitCode -ne 0) {
        throw "[$($res.Label)] failed (exit $($res.ExitCode))`nSTDOUT: $($res.Out)`nSTDERR: $($res.Err)"
    }
}

$receipt = [ordered]@{
    schemaVersion = 1
    binary = $exe
    binarySha256 = $exeHash
    stage = $stage
    nativeGpuRequested = [bool]$NativeGpu
    checks = [ordered]@{}
}

Write-Host "Hostile clean-room stage: $stage"
Write-Host "Relocated binary: $exe (sha256: $exeHash)"

# 1. Create in path with spaces under fresh user profile
$project = Join-Path $workDir 'star-runner'
$rCreate = Invoke-IsolatedLoop 'create' @('create', $project, '--template', 'game', '--language', 'rust', '--yes')
Require-Ok $rCreate
if (Test-Path -LiteralPath (Join-Path $project 'package.json')) { throw 'Game template must not emit package.json' }
if (Test-Path -LiteralPath (Join-Path $project 'loop.config.ts')) { throw 'Game template must not emit loop.config.ts' }
$lockPath = Join-Path $project 'component\Cargo.lock'
$lockHashBefore = (Get-FileHash -LiteralPath $lockPath -Algorithm SHA256).Hash.ToLowerInvariant()
$receipt.checks.createPathWithSpaces = @{ ok = $true; project = $project; cargoLockSha256 = $lockHashBefore }

# 2. Inert inspect
$rInspect = Invoke-IsolatedLoop 'inspect' @('inspect', $project, '--json')
Require-Ok $rInspect
$inspectObj = $rInspect.Out | ConvertFrom-Json
if ($inspectObj.executedConfig -ne $false -or $inspectObj.result.game.projectType -ne 'game') {
    throw 'Inert inspect did not report game project without executing config'
}
$receipt.checks.inertInspect = @{ ok = $true; brushSha256 = $inspectObj.result.game.brushSha256 }

# 3. Unapproved tool rejection before consent
$rUnapproved = Invoke-IsolatedLoop 'unapproved-build' @('build', $project, '--json')
if ($rUnapproved.ExitCode -eq 0 -or ($rUnapproved.Out + $rUnapproved.Err) -notmatch 'E_TOOL_UNAPPROVED') {
    throw "Expected E_TOOL_UNAPPROVED before consent, got exit $($rUnapproved.ExitCode): $($rUnapproved.Out) $($rUnapproved.Err)"
}
$receipt.checks.unapprovedToolRefusal = @{ ok = $true; code = 'E_TOOL_UNAPPROVED' }

# 4. Missing tool (stripped PATH without cargo)
$noToolPath = "$binDir;$(Join-Path $env:SystemRoot 'System32');$env:SystemRoot"
$rMissingTool = Invoke-IsolatedLoop 'missing-tool' @('build', $project, '--approve-tools', '--json') -OverridePath $noToolPath
if ($rMissingTool.ExitCode -eq 0 -or ($rMissingTool.Out + $rMissingTool.Err) -notmatch 'E_TOOL_MISSING') {
    throw "Expected E_TOOL_MISSING when cargo absent from PATH, got exit $($rMissingTool.ExitCode): $($rMissingTool.Out) $($rMissingTool.Err)"
}
$receipt.checks.missingToolRefusal = @{ ok = $true; code = 'E_TOOL_MISSING' }

# 5. Missing offline cache (empty CARGO_HOME with --offline)
$emptyCargoHome = Join-Path $stage 'Empty Cargo Home'
New-Item -ItemType Directory -Force -Path $emptyCargoHome | Out-Null
$rMissingCache = Invoke-IsolatedLoop 'missing-cache' @('build', $project, '--offline', '--approve-tools', '--json') -OverrideCargoHome $emptyCargoHome
if ($rMissingCache.ExitCode -eq 0 -or ($rMissingCache.Out + $rMissingCache.Err) -notmatch 'E_OFFLINE_BUILD_FAILED') {
    throw "Expected E_OFFLINE_BUILD_FAILED with empty CARGO_HOME, got exit $($rMissingCache.ExitCode): $($rMissingCache.Out) $($rMissingCache.Err)"
}
$receipt.checks.missingOfflineCacheRefusal = @{ ok = $true; code = 'E_OFFLINE_BUILD_FAILED' }

# 6. Approved build DAG + receipt + tool checksum mismatch refusal
$rBuild = Invoke-IsolatedLoop 'approved-build' @('build', $project, '--approve-tools', '--json')
Require-Ok $rBuild
$buildObj = $rBuild.Out | ConvertFrom-Json
$buildReceiptFile = Join-Path $project '.loop\receipts\build.json'
if (!(Test-Path -LiteralPath $buildReceiptFile)) { throw 'Missing build receipt file' }
$receipt.checks.approvedBuildDag = @{
    ok = $true
    componentSha256 = $buildObj.componentSha256
    dagSteps = @($buildObj.dagSteps | ForEach-Object { "$($_.id):$($_.status)" })
}

# Tamper approved tool digest -> must fail closed with E_TOOL_CHECKSUM_MISMATCH
$approvalsFile = Join-Path $project '.loop\tool-approvals.json'
$savedApprovals = Get-Content -LiteralPath $approvalsFile -Raw
try {
    $tampered = $savedApprovals | ConvertFrom-Json
    $tampered.tools.cargo.sha256 = ('0' * 64)
    $tampered | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $approvalsFile -Encoding UTF8
    $rBadTool = Invoke-IsolatedLoop 'bad-tool-hash' @('build', $project, '--json')
    if ($rBadTool.ExitCode -eq 0 -or ($rBadTool.Out + $rBadTool.Err) -notmatch 'E_TOOL_CHECKSUM_MISMATCH') {
        throw "Expected E_TOOL_CHECKSUM_MISMATCH, got exit $($rBadTool.ExitCode): $($rBadTool.Out) $($rBadTool.Err)"
    }
    $receipt.checks.toolChecksumMismatchRefusal = @{ ok = $true; code = 'E_TOOL_CHECKSUM_MISMATCH' }
} finally {
    Set-Content -LiteralPath $approvalsFile -Value $savedApprovals -Encoding UTF8
}

# 7. Brush asset checksum mismatch refusal
$rBadBrush = Invoke-IsolatedLoop 'bad-brush-hash' @('run', $project, '--headless', '--scope', 'run-1', '--brush-sha256', ('f' * 64), '--json')
if ($rBadBrush.ExitCode -eq 0 -or ($rBadBrush.Out + $rBadBrush.Err) -notmatch 'E_CHECKSUM_MISMATCH') {
    throw "Expected E_CHECKSUM_MISMATCH for bad brush hash, got exit $($rBadBrush.ExitCode): $($rBadBrush.Out) $($rBadBrush.Err)"
}
$receipt.checks.brushChecksumMismatchRefusal = @{ ok = $true; code = 'E_CHECKSUM_MISMATCH' }

# 8. Exact headless replay from scoped checkpoint (full vs prefix -> cp -> suffix) + negative checks
$rFull = Invoke-IsolatedLoop 'headless-full' @('run', $project, '--headless', '--scope', 'slot-1', '--json')
Require-Ok $rFull
$fullObj = $rFull.Out | ConvertFrom-Json

$cpPath = Join-Path $project '.loop\slot-1-cp.json'
$rPrefix = Invoke-IsolatedLoop 'headless-prefix' @('run', $project, '--headless', '--scope', 'slot-1', '--trace', (Join-Path $project 'assets\trace-prefix.json'), '--save-checkpoint', $cpPath, '--json')
Require-Ok $rPrefix

# Overwrite refusal
$rOverwrite = Invoke-IsolatedLoop 'cp-overwrite' @('run', $project, '--headless', '--scope', 'slot-1', '--trace', (Join-Path $project 'assets\trace-prefix.json'), '--save-checkpoint', $cpPath, '--json')
if ($rOverwrite.ExitCode -eq 0 -or ($rOverwrite.Out + $rOverwrite.Err) -notmatch 'E_CHECKPOINT_EXISTS') {
    throw "Expected E_CHECKPOINT_EXISTS on checkpoint overwrite"
}

# Wrong scope refusal
$rWrongScope = Invoke-IsolatedLoop 'cp-wrong-scope' @('run', $project, '--headless', '--scope', 'slot-2', '--checkpoint', $cpPath, '--trace', (Join-Path $project 'assets\trace-suffix.json'), '--json')
if ($rWrongScope.ExitCode -eq 0 -or ($rWrongScope.Out + $rWrongScope.Err) -notmatch 'E_CHECKPOINT_SCOPE') {
    throw "Expected E_CHECKPOINT_SCOPE on mismatched checkpoint scope"
}

$rSuffix = Invoke-IsolatedLoop 'headless-suffix' @('run', $project, '--headless', '--scope', 'slot-1', '--checkpoint', $cpPath, '--trace', (Join-Path $project 'assets\trace-suffix.json'), '--json')
Require-Ok $rSuffix
$suffixObj = $rSuffix.Out | ConvertFrom-Json
if ($suffixObj.stateSha256 -ne $fullObj.stateSha256) {
    throw "Replay parity mismatch: full=$($fullObj.stateSha256) vs split=$($suffixObj.stateSha256)"
}
$receipt.checks.headlessScopedCheckpointReplay = @{
    ok = $true
    stateSha256 = $fullObj.stateSha256
    tick = $fullObj.scene.tick
    phaseMilli = $fullObj.scene.phaseMilli
    markerOffsetMilli = $fullObj.scene.markerOffsetMilli
}

# 9. Offline frozen build DAG cache hit + Cargo.lock unchanged
$lockHashBeforeOffline = (Get-FileHash -LiteralPath $lockPath -Algorithm SHA256).Hash.ToLowerInvariant()
$rOffline = Invoke-IsolatedLoop 'offline-build' @('build', $project, '--offline', '--json')
Require-Ok $rOffline
$offlineObj = $rOffline.Out | ConvertFrom-Json
$lockHashAfter = (Get-FileHash -LiteralPath $lockPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($lockHashAfter -ne $lockHashBeforeOffline) { throw 'Offline build mutated Cargo.lock' }
$receipt.checks.offlineRecoveryAndCache = @{
    ok = $true
    compileStepStatus = ($offlineObj.dagSteps | Where-Object { $_.id -eq 'compile-component' }).status
    cargoLockUnchanged = $true
}

# 10. Two concurrent instances -> stop one, sibling stays alive and completes cleanly
$pAInfo = New-Object System.Diagnostics.ProcessStartInfo
$pAInfo.FileName = $exe
$committedA = Join-Path $workDir 'sim-a-checkpoint.json'
foreach ($a in @('run', $project, '--headless', '--offline', '--instance', 'sim-a', '--save-checkpoint', $committedA, '--hold-ms', '15000', '--json')) { $pAInfo.ArgumentList.Add($a) }
$pAInfo.WorkingDirectory = $workDir
$pAInfo.UseShellExecute = $false
$pAInfo.RedirectStandardOutput = $true
$pAInfo.RedirectStandardError = $true
$pAInfo.CreateNoWindow = $true
$pAInfo.EnvironmentVariables['PATH'] = $cleanPath
$pAInfo.EnvironmentVariables['CARGO_HOME'] = $cargoHome
$pAInfo.EnvironmentVariables['RUSTUP_HOME'] = $rustupHome
$pAInfo.EnvironmentVariables['RUSTUP_AUTO_INSTALL'] = '0'

$pBInfo = New-Object System.Diagnostics.ProcessStartInfo
$pBInfo.FileName = $exe
foreach ($a in @('run', $project, '--headless', '--offline', '--instance', 'sim-b', '--hold-ms', '3500', '--json')) { $pBInfo.ArgumentList.Add($a) }
$pBInfo.WorkingDirectory = $workDir
$pBInfo.UseShellExecute = $false
$pBInfo.RedirectStandardOutput = $true
$pBInfo.RedirectStandardError = $true
$pBInfo.CreateNoWindow = $true
$pBInfo.EnvironmentVariables['PATH'] = $cleanPath
$pBInfo.EnvironmentVariables['CARGO_HOME'] = $cargoHome
$pBInfo.EnvironmentVariables['RUSTUP_HOME'] = $rustupHome
$pBInfo.EnvironmentVariables['RUSTUP_AUTO_INSTALL'] = '0'

$pA = [System.Diagnostics.Process]::Start($pAInfo)
$pB = [System.Diagnostics.Process]::Start($pBInfo)
$outATask = $pA.StandardOutput.ReadToEndAsync()
$outBTask = $pB.StandardOutput.ReadToEndAsync()
# Startup includes a frozen build. Wait for both launch records, not a guessed delay.
$readyTimer = [Diagnostics.Stopwatch]::StartNew()
foreach ($pair in @(@('sim-a', $pA), @('sim-b', $pB))) {
    $name, $child = $pair
    $dir = Join-Path $project ".loop/instances/headless/$name"
    while ($true) {
        if ($child.HasExited) { throw "$name exited before readiness: $($child.StandardError.ReadToEnd())" }
        if ($readyTimer.Elapsed.TotalSeconds -gt 30) { throw "Timed out waiting for $name to publish an active launch" }
        $lock = Join-Path $dir 'active.lock'
        if (Test-Path -LiteralPath $lock) {
            $epoch = [IO.File]::ReadAllText($lock).Trim()
            if ($epoch -match '^e-\d+-\d+$') {
                $launch = [IO.File]::ReadAllText((Join-Path $dir "$epoch/launch.json")) | ConvertFrom-Json
                if ($launch.pid -eq $child.Id -and $launch.state -eq 'active') { break }
            }
        }
        Start-Sleep -Milliseconds 50
    }
}

# Startup ends at the active epoch. The replay itself includes Wasmtime
# compilation. Wait separately for publication so this tests stop during hold,
# not the pre-commit interruption exercised by the authored guest test.
$replayTimer = [Diagnostics.Stopwatch]::StartNew()
while (!(Test-Path -LiteralPath $committedA)) {
    if ($pA.HasExited) { throw "sim-a exited before checkpoint: $($pA.StandardError.ReadToEnd())" }
    if ($replayTimer.Elapsed.TotalSeconds -gt 30) { throw 'Timed out waiting for sim-a checkpoint' }
    Start-Sleep -Milliseconds 50
}
$rStopA = Invoke-IsolatedLoop 'stop-sim-a' @('stop', 'sim-a', '--root', $project, '--json')
Require-Ok $rStopA
$pA.WaitForExit(10000) | Out-Null
if ($pB.HasExited) { throw 'Stopping sim-a unexpectedly terminated sibling sim-b' }
$pB.WaitForExit(10000) | Out-Null
$outA = $outATask.GetAwaiter().GetResult() | ConvertFrom-Json
$outB = $outBTask.GetAwaiter().GetResult() | ConvertFrom-Json
$pA.Dispose(); $pB.Dispose()
if ($outA.stoppedBy -ne 'loop-stop') { throw "Expected sim-a stoppedBy=loop-stop, got $($outA.stoppedBy)" }
if ($outB.stoppedBy -ne 'replay-complete') { throw "Expected sim-b stoppedBy=replay-complete, got $($outB.stoppedBy)" }
$savedA = [IO.File]::ReadAllText($committedA) | ConvertFrom-Json
if (!$savedA.stateSha256 -or $savedA.stateSha256 -ne $outA.stateSha256) { throw 'Stop during hold lost the committed state' }
$stopReceiptA = Join-Path $project '.loop\receipts\stop-sim-a.json'
if (!(Test-Path -LiteralPath $stopReceiptA)) { throw 'Missing stop receipt for sim-a' }
$receipt.checks.twoInstancesStopIsolation = @{
    ok = $true
    simAStoppedBy = $outA.stoppedBy
    simBStoppedBy = $outB.stoppedBy
    stopReceiptA = $stopReceiptA
}

# 11. Optional hardware-GPU native viewport smoke, screenshot, and 1080p frame-time tails
if ($NativeGpu) {
    $shot = if ($ScreenshotOut) { $ScreenshotOut } else { Join-Path $stage 'native-viewport.png' }
    $rSmoke = Invoke-IsolatedLoop 'native-smoke' @('run', $project, '--offline', '--smoke', '--screenshot', $shot, '--instance', 'native-smoke', '--json')
    Require-Ok $rSmoke
    $smokeObj = $rSmoke.Out | ConvertFrom-Json
    if ($smokeObj.stateSha256 -ne $fullObj.stateSha256) {
        throw "Native vs headless replay mismatch: native=$($smokeObj.stateSha256) vs headless=$($fullObj.stateSha256)"
    }
    if (!(Test-Path -LiteralPath $shot -PathType Leaf)) { throw "Screenshot missing: $shot" }
    $shotHash = (Get-FileHash -LiteralPath $shot -Algorithm SHA256).Hash.ToLowerInvariant()

    $rDirect = Invoke-IsolatedLoop 'measure-direct' @('run', $project, '--offline', '--measure', 'direct', '--instance', 'bench-direct', '--json')
    Require-Ok $rDirect
    $directObj = $rDirect.Out | ConvertFrom-Json

    $rHud = Invoke-IsolatedLoop 'measure-hud' @('run', $project, '--offline', '--measure', 'hud', '--instance', 'bench-hud', '--json')
    Require-Ok $rHud
    $hudObj = $rHud.Out | ConvertFrom-Json

    $receipt.checks.nativeGpu = @{
        ok = $true
        adapter = $smokeObj.adapter
        nativeVsHeadlessStateSha256Match = $true
        screenshotPath = $shot
        screenshotSha256 = $shotHash
        benchmarkDirect = $directObj.benchmark
        benchmarkHud = $hudObj.benchmark
    }
} else {
    $receipt.checks.nativeGpu = @{
        ok = $true
        skipped = $true
        reason = 'Pass -NativeGpu on a workstation/runner with a hardware Vulkan GPU to qualify native viewport & 1080p frame-time tails.'
    }
}

$json = $receipt | ConvertTo-Json -Depth 12
if ($ReceiptOut) {
    $parent = Split-Path -Parent $ReceiptOut
    if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    Set-Content -LiteralPath $ReceiptOut -Value $json -Encoding UTF8
}
Write-Host "PASS: hostile clean-room game-host matrix complete."
Write-Output $json

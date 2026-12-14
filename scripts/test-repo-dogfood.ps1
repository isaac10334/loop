<#
.SYNOPSIS
End-to-end Loop repository dogfood proof for PR 2:
1. Compiles the real Rust-authored Wasm Component planner (`repo-dag-planner`).
2. Runs deterministic `loop plan` across both `bun` and `node-pnpm` profiles.
3. Explicitly approves pinned `cargo` + `bun` toolchains via `loop toolchain approve`.
4. Executes the multi-target DAG against the real Loop repository (`rust-core-wasm-check` -> `ts-workspace-conformance`).
5. Verifies emitted artifact bytes match receipt SHA-256 via `loop dag verify`.
6. Re-runs `--offline` with 100% content-addressed cache hits.
#>
[CmdletBinding()]
param(
    [string]$Binary = 'target/debug/loop.exe',
    # Optional second execution profile. Require an explicit reviewed runtime version.
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$NodeVersion
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$loopExe = (Resolve-Path -LiteralPath $Binary).Path

# 1. Compile the real Rust Wasm Component planner.
& cargo build --locked --manifest-path (Join-Path $repoRoot 'contracts/workspace-dag/repo-dag-planner/Cargo.toml') --target wasm32-wasip2 --release
if ($LASTEXITCODE -ne 0) { throw 'Failed to compile repo-dag-planner Wasm Component.' }

$plannerWasm = Join-Path $repoRoot 'contracts/workspace-dag/repo-dag-planner/target/wasm32-wasip2/release/loop_repo_dag_planner.wasm'
$plannerSha = 'sha256:' + (Get-FileHash -Algorithm SHA256 -LiteralPath $plannerWasm).Hash.ToLowerInvariant()

$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('loop-repo-dogfood-' + [Guid]::NewGuid().ToString('N'))
& cargo test --locked --manifest-path (Join-Path $repoRoot 'Cargo.toml') -p loop-cli --test planner_parity -- --ignored --nocapture
if ($LASTEXITCODE -ne 0) { throw 'Native and Component recipe parity failed.' }

function Remove-Owned([string]$Path, [string]$Parent, [switch]$Recurse) {
    if (!(Test-Path -LiteralPath $Path)) { return }
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.FullName -ne $Path -or (Split-Path $item.FullName -Parent) -ne $Parent -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Unexpected cleanup target: $Path" }
    Remove-Item -LiteralPath $item.FullName -Recurse:$Recurse -Force
}
$outDir = Join-Path $repoRoot 'out'
# Never take over existing outputs, even when a later step fails.
New-Item -ItemType Directory -Path $outDir | Out-Null
New-Item -ItemType Directory -Path $testRoot | Out-Null

try {
    $cacheDir = Join-Path $testRoot 'cache'
    $fixtureDir = Join-Path $testRoot 'fixtures'

    # 2. Stage exact SHA-256-pinned fixtures for local `cargo` and `bun` binaries.
    $cargoSrc = (Get-Command cargo.exe).Source
    $bunSrc = (Get-Command bun.exe).Source

    $cargoFixDir = Join-Path $fixtureDir 'cargo-1.98.0-windows-x86_64'
    $bunFixDir = Join-Path $fixtureDir 'bun-1.3.14-windows-x86_64'
    New-Item -ItemType Directory -Path $cargoFixDir, $bunFixDir -Force | Out-Null

    Copy-Item -LiteralPath $cargoSrc -Destination (Join-Path $cargoFixDir 'cargo.exe') -Force
    Copy-Item -LiteralPath $bunSrc -Destination (Join-Path $bunFixDir 'bun.exe') -Force
    [IO.File]::WriteAllText((Join-Path $cargoFixDir 'archive.bin'), 'cargo-1.98.0-local-fixture')
    [IO.File]::WriteAllText((Join-Path $bunFixDir 'archive.bin'), 'bun-1.3.14-local-fixture')

    $cargoArcSha = 'sha256:' + (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $cargoFixDir 'archive.bin')).Hash.ToLowerInvariant()
    $cargoBinSha = 'sha256:' + (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $cargoFixDir 'cargo.exe')).Hash.ToLowerInvariant()
    $bunArcSha = 'sha256:' + (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $bunFixDir 'archive.bin')).Hash.ToLowerInvariant()
    $bunBinSha = 'sha256:' + (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $bunFixDir 'bun.exe')).Hash.ToLowerInvariant()

    if ((& $cargoSrc --version) -notmatch '^cargo 1\.98\.0 ' -or (& $bunSrc --version) -ne '1.3.14') { throw 'Expected Cargo 1.98.0 and Bun 1.3.14' }
    $manifestPath = Join-Path $testRoot 'toolchains.json'
    $manifest = @{
        format = 'loop-toolchain-manifest-v1'
        tools  = @{
            cargo = @{
                toolId        = 'cargo'
                version       = '1.98.0'
                platform      = 'windows-x86_64'
                providerId    = 'local-fixture'
                archiveSha256 = $cargoArcSha
                binarySha256  = $cargoBinSha
            }
            bun   = @{
                toolId        = 'bun'
                version       = '1.3.14'
                platform      = 'windows-x86_64'
                providerId    = 'local-fixture'
                archiveSha256 = $bunArcSha
                binarySha256  = $bunBinSha
            }
        }
    }
    if ($NodeVersion) {
        $nodeSrc = (Get-Command node.exe).Source
        if ((& $nodeSrc --version) -ne "v$NodeVersion") { throw "Expected Node $NodeVersion" }
        $nodeFix = Join-Path $fixtureDir "node-$NodeVersion-windows-x86_64"
        New-Item -ItemType Directory -Path $nodeFix | Out-Null
        Copy-Item -LiteralPath $nodeSrc -Destination (Join-Path $nodeFix 'node.exe')
        Copy-Item -LiteralPath $nodeSrc -Destination (Join-Path $nodeFix 'archive.bin')
        $pin = 'sha256:' + (Get-FileHash -Algorithm SHA256 -LiteralPath $nodeSrc).Hash.ToLowerInvariant()
        $manifest.tools.node = @{
            toolId='node'; version=$NodeVersion; platform='windows-x86_64'
            providerId='local-fixture'; archiveSha256=$pin; binarySha256=$pin
        }
    }
    $manifest | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $manifestPath -Encoding UTF8

    # 3. Deterministic `loop plan` across both `bun` and `node-pnpm` profiles (zero execution).
    $planPath = Join-Path $testRoot 'plan-bun.json'
    $planBunRaw = & $loopExe plan --planner $plannerWasm --planner-sha256 $plannerSha --workspace $repoRoot --js-runtime bun --out $planPath --json
    if ($LASTEXITCODE -ne 0) { throw "loop plan (bun) failed: $planBunRaw" }
    $planBun = $planBunRaw | ConvertFrom-Json

    $planPnpmRaw = & $loopExe plan --planner $plannerWasm --planner-sha256 $plannerSha --workspace $repoRoot --js-runtime node-pnpm --json
    if ($LASTEXITCODE -ne 0) { throw "loop plan (node-pnpm) failed: $planPnpmRaw" }
    $planPnpm = $planPnpmRaw | ConvertFrom-Json
    if ($planPnpm.plan.tasks.'ts-workspace-conformance'.toolId -ne 'pnpm') {
        throw 'node-pnpm profile did not select pnpm tool.'
    }

    # 4. Explicit host approval for pinned `cargo` and `bun`.
    & $loopExe toolchain approve --manifest $manifestPath --tool cargo --cache-dir $cacheDir --json | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Failed to approve cargo pin.' }
    & $loopExe toolchain approve --manifest $manifestPath --tool bun --cache-dir $cacheDir --json | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Failed to approve bun pin.' }

    # 5. Execute real multi-target DAG on the Loop repo itself!
    $receiptPath = Join-Path $testRoot 'receipt.json'
    $runRaw = & $loopExe dag run --planner $plannerWasm --planner-sha256 $plannerSha --manifest $manifestPath --workspace $repoRoot --cache-dir $cacheDir --fixture-dir $fixtureDir --js-runtime bun --plan-out $planPath --receipt-out $receiptPath --json
    if ($LASTEXITCODE -ne 0) { throw "loop dag run failed: $runRaw" }
    $receipt = $runRaw | ConvertFrom-Json

    # 6. Independently verify emitted artifacts against receipt SHA-256.
    $verifyRaw = & $loopExe dag verify --plan $planPath --receipt $receiptPath --workspace $repoRoot --json
    if ($LASTEXITCODE -ne 0) { throw "loop dag verify failed: $verifyRaw" }

    if ($NodeVersion) {
        $nodeRun = @('dag','run','--planner',$plannerWasm,'--planner-sha256',$plannerSha,'--manifest',$manifestPath,'--workspace',$repoRoot,'--cache-dir',$cacheDir,'--js-runtime','node','--json')
        $denied = & $loopExe @nodeRun --fixture-dir $fixtureDir 2>&1
        if (!$LASTEXITCODE -or ($denied -join ' ') -notmatch 'E_TOOLCHAIN_UNAPPROVED') { throw "Expected Node approval refusal: $denied" }
        & $loopExe toolchain approve --manifest $manifestPath --tool node --cache-dir $cacheDir --json | Out-Null
        if ($LASTEXITCODE) { throw 'Node approval failed' }
        $nodeRaw = & $loopExe @nodeRun --fixture-dir $fixtureDir --plan-out $planPath --receipt-out $receiptPath
        if ($LASTEXITCODE) { throw 'Node execution failed' }
        $nodeReceipt = $nodeRaw | ConvertFrom-Json
        if (!$nodeReceipt.tasks[0].cacheHit -or $nodeReceipt.tasks[1].cacheHit -or $nodeReceipt.tasks[1].toolId -ne 'node') { throw 'Expected shared Rust hit and distinct Node miss' }
        & $loopExe dag verify --plan $planPath --receipt $receiptPath --workspace $repoRoot --json | Out-Null
        if ($LASTEXITCODE) { throw 'Node receipt verification failed' }
    }
    # 7. Warm-cache OFFLINE re-run after deleting fixture dir -> 100% cache hits!
    Remove-Owned $fixtureDir $testRoot -Recurse
    if ($NodeVersion) {
        $warm = & $loopExe @nodeRun --offline
        if ($LASTEXITCODE) { throw 'Node offline run failed' }
        $tasks = ($warm | ConvertFrom-Json).tasks
        if ($tasks.Count -ne 2 -or !$tasks[0].cacheHit -or !$tasks[1].cacheHit) { throw 'Expected both Node graph cache hits' }
        Write-Host "PASS: Node $NodeVersion after approval refusal, shared Rust hit, distinct Node execution, verified receipt $($nodeReceipt.receiptDigest), offline hits=2/2."
    }
    $offlineRaw = & $loopExe dag run --planner $plannerWasm --planner-sha256 $plannerSha --manifest $manifestPath --workspace $repoRoot --cache-dir $cacheDir --js-runtime bun --offline --json
    if ($LASTEXITCODE -ne 0) { throw "loop dag run --offline failed: $offlineRaw" }
    $offlineReceipt = $offlineRaw | ConvertFrom-Json
    foreach ($task in $offlineReceipt.tasks) {
        if (!$task.cacheHit) {
            throw "Expected warm-cache hit for task '$($task.taskId)' in offline mode."
        }
    }

    Write-Host "PASS: Real Loop repo dogfood DAG verified (plannerSha256=$plannerSha, graphDigest=$($planBun.plan.graphDigest), receiptDigest=$($receipt.receiptDigest), warm-offline-cache-hits=$($offlineReceipt.tasks.Count)/$($offlineReceipt.tasks.Count))."
} finally {
    Remove-Owned $testRoot ([IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath())) -Recurse
    if ((Get-Item -LiteralPath $outDir).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Output directory changed' }
    foreach ($name in 'rust-core-wasm-check.json','ts-workspace-conformance.json') {
        Remove-Owned (Join-Path $outDir $name) $outDir
    }
    if (!(Get-ChildItem -Force -LiteralPath $outDir)) { Remove-Owned $outDir $repoRoot }
}

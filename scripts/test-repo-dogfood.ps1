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
    [string]$Binary = 'target/debug/loop.exe'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$loopExe = (Resolve-Path -LiteralPath $Binary).Path

# 1. Compile the real Rust Wasm Component planner.
& cargo build --manifest-path (Join-Path $repoRoot 'contracts/workspace-dag/repo-dag-planner/Cargo.toml') --target wasm32-wasip2 --release
if ($LASTEXITCODE -ne 0) { throw 'Failed to compile repo-dag-planner Wasm Component.' }

$plannerWasm = Join-Path $repoRoot 'contracts/workspace-dag/repo-dag-planner/target/wasm32-wasip2/release/loop_repo_dag_planner.wasm'
$plannerSha = 'sha256:' + (Get-FileHash -Algorithm SHA256 -LiteralPath $plannerWasm).Hash.ToLowerInvariant()

$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('loop-repo-dogfood-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $testRoot -Force | Out-Null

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

    $manifestPath = Join-Path $testRoot 'toolchains.json'
    @{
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
    } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $manifestPath -Encoding UTF8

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

    # 7. Warm-cache OFFLINE re-run after deleting fixture dir -> 100% cache hits!
    Remove-Item -LiteralPath $fixtureDir -Recurse -Force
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
    # Clean up generated dogfood out/ directory in repo root and temp dir.
    Remove-Item -LiteralPath (Join-Path $repoRoot 'out') -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $testRoot) {
        Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}

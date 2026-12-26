<#
.SYNOPSIS
End-to-end Windows CLI proof for PR 3 (Portable Derived Workspace View & Append-Only Meta-Graph):
1. Ingests Loop repo into an isolated append-only Truth Store (Git as ingress-only).
2. Materializes a partial slice (`crate:loop-core,package:workspace` + contract deps, excluding `crate:loop-host` and `.git`).
3. Runs PR 2's code-defined Wasm Component Task DAG inside the derived view.
4. Edits one file in the derived view and verifies DAG cache invalidation + new receipt digest.
5. Reconciles the edit back as an append-only hash-chained event and verifies the full truth chain.
#>
[CmdletBinding()]
param(
    [string]$Binary = 'target/debug/loop.exe'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$loopExe = (Resolve-Path -LiteralPath $Binary).Path
Import-Module (Join-Path $PSScriptRoot 'repo-dag.psm1') -Force
$plannerWasm = Build-RepoPlanner
$plannerSha = Get-RepoPin $plannerWasm

$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('loop-derived-view-proof-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $testRoot -Force | Out-Null

try {
    $storeDir = Join-Path $testRoot 'truth-store'
    $viewDir = Join-Path $testRoot 'derived-view'
    $cacheDir = Join-Path $testRoot 'cache'
    $fixtureDir = Join-Path $testRoot 'fixtures'

    # 1. Ingest Loop repo into append-only Truth Store.
    $ingestRaw = & $loopExe workspace ingest --repo $repoRoot --store $storeDir --workspace-id loop --json
    if ($LASTEXITCODE -ne 0) { throw "workspace ingest failed: $ingestRaw" }

    # 2. Materialize partial slice (`crate:loop-core` + `package:workspace` + contract deps).
    $matRaw = & $loopExe workspace materialize --store $storeDir --nodes crate:loop-core,package:workspace --dest $viewDir --json
    if ($LASTEXITCODE -ne 0) { throw "workspace materialize failed: $matRaw" }
    if (!(Test-Path -LiteralPath (Join-Path $viewDir 'crates/loop-core/src/lib.rs'))) {
        throw 'Expected crates/loop-core/src/lib.rs in derived view.'
    }
    if (Test-Path -LiteralPath (Join-Path $viewDir 'crates/loop-host/Cargo.toml')) {
        throw 'Unrelated crate:loop-host must NOT be materialized in partial slice.'
    }
    if (Test-Path -LiteralPath (Join-Path $viewDir '.git')) {
        throw 'Derived view must not contain .git.'
    }

    # Synthetic tools keep this a reconciliation test, not a compiler check.
    $manifestPath = Join-Path $testRoot 'toolchains.json'
    $tools = @{
        cargo = New-RepoFixture $fixtureDir cargo '1.98.0' -Stub 'derived-cargo-check-ok'
        bun = New-RepoFixture $fixtureDir bun '1.3.14' -Stub 'derived-bun-test-ok'
    }
    @{format='loop-toolchain-manifest-v1'; tools=$tools} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $manifestPath
    foreach ($id in $tools.Keys) {
        & $loopExe toolchain approve --manifest $manifestPath --tool $id --cache-dir $cacheDir --json | Out-Null
        if ($LASTEXITCODE) { throw "Could not approve $id fixture" }
    }

    $dag = @('--planner',$plannerWasm,'--planner-sha256',$plannerSha,'--manifest',$manifestPath,'--workspace',$viewDir,'--cache-dir',$cacheDir,'--js-runtime','bun','--json')
    $rcpt1 = & $loopExe dag run @dag --fixture-dir $fixtureDir | ConvertFrom-Json
    if ($LASTEXITCODE) { throw 'DAG run in derived view failed' }

    # 4. Edit one file inside the derived view -> invalidates DAG cache & receipt!
    $libPath = Join-Path $viewDir 'crates/loop-core/src/lib.rs'
    Add-Content -LiteralPath $libPath -Value "`n// edited inside derived workspace view"

    $rcpt2 = & $loopExe dag run @dag --offline | ConvertFrom-Json
    if ($LASTEXITCODE) { throw 'DAG re-run after edit failed' }
    if ($rcpt2.tasks[0].cacheHit -or $rcpt2.receiptDigest -eq $rcpt1.receiptDigest) {
        throw 'Mutated derived-view input did not invalidate task cache and receipt!'
    }

    # 5. Reconcile the edit back into the append-only Truth Store!
    $recRaw = & $loopExe workspace reconcile --store $storeDir --view $viewDir --actor derived-proof-author --json
    if ($LASTEXITCODE -ne 0) { throw "workspace reconcile failed: $recRaw" }
    $rec = $recRaw | ConvertFrom-Json
    if ($rec.receipt.changes.Count -ne 1 -or $rec.receipt.changes[0].path -ne 'crates/loop-core/src/lib.rs') {
        throw 'Unexpected reconcile diff!'
    }

    # 6. Verify the entire append-only hash chain via `loop workspace log`.
    $logRaw = & $loopExe workspace log --store $storeDir --json
    if ($LASTEXITCODE -ne 0) { throw "workspace log failed: $logRaw" }
    $log = $logRaw | ConvertFrom-Json
    if (!$log.verified -or $log.count -ne 2) {
        throw "Expected 2 verified truth events, got $($log.count)."
    }

    Write-Host "PASS: Partial derived-view proof verified (reconcileReceipt=$($rec.receipt.receiptDigest), truthEvents=$($log.count), cacheInvalidated=true)."
} finally {
    if (Test-Path -LiteralPath $testRoot) {
        Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}

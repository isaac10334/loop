<#
.SYNOPSIS
End-to-end Loop repository dogfood proof for PR 2:
1. Compiles the real Rust-authored Wasm Component planner (`repo-dag-planner`).
2. Runs deterministic `loop plan` across both `bun` and `node-pnpm` profiles.
3. Explicitly approves pinned `cargo` + `bun` toolchains via `loop toolchain approve`.
4. Executes the multi-target DAG against the real Loop repository (`rust-core-wasm-check` -> `ts-workspace-conformance`).
5. Verifies emitted artifact bytes match receipt SHA-256 via `loop dag verify`.
6. Re-runs `--offline` with cached toolchains but fresh task execution.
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
$guest = Join-Path $repoRoot 'contracts/workspace-dag/repo-dag-planner'
# The parity test reads this guest at a fixed path, even with a shared host target.
& cargo build --locked --manifest-path (Join-Path $guest 'Cargo.toml') --target-dir (Join-Path $guest 'target') --target wasm32-wasip2 --release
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
    $plannerArgs = @('--planner',$plannerWasm,'--planner-sha256',$plannerSha,'--workspace',$repoRoot,'--json')
    function Get-Review([string]$ProfileName) {
        $raw = & $loopExe plan @plannerArgs --js-runtime $ProfileName --inputs
        if ($LASTEXITCODE) { throw "Planning $ProfileName failed: $raw" }
        $review = $raw | ConvertFrom-Json
        if ($review.inputsDigest -cnotmatch '^sha256:[0-9a-f]{64}$') { throw 'Missing input pin' }
        return $review
    }
    $planBun = Get-Review bun

    $planPnpmRaw = & $loopExe plan @plannerArgs --js-runtime node-pnpm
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
    $runArgs = @('--manifest',$manifestPath,'--cache-dir',$cacheDir)
    function Invoke-ReviewedCheck($Review, [switch]$Offline) {
        $runtime = $Review.jsRuntime
        $name = "$runtime-$Offline"
        $planPath = Join-Path $testRoot "$name.plan.json"
        $receiptPath = Join-Path $testRoot "$name.receipt.json"
        $source = @(if ($Offline) { '--offline' } else { '--fixture-dir'; $fixtureDir })
        $raw = & $loopExe dag run @plannerArgs @runArgs @source --js-runtime $runtime --expect-inputs $Review.inputsDigest --plan-out $planPath --receipt-out $receiptPath
        if ($LASTEXITCODE) { throw "Execution failed: $name $raw" }
        $result = $raw | ConvertFrom-Json
        if ($result.workspaceDigest -cne $Review.inputsDigest -or $result.graphDigest -cne $Review.plan.graphDigest -or
            $result.tasks.Count -ne 2 -or $result.tasks[0].cacheHit -or $result.tasks[1].cacheHit -or $result.tasks[1].toolId -cne $runtime) {
            throw "Expected two fresh tasks matching the reviewed $name inputs"
        }
        # 6. Re-read the saved plan, receipt, outputs and current source trees.
        $verify = & $loopExe dag verify --plan $planPath --receipt $receiptPath --workspace $repoRoot --current-inputs --json
        if ($LASTEXITCODE) { throw "Verification failed: $name $verify" }
        $checked = $verify | ConvertFrom-Json
        if (!$checked.verified -or $checked.inputsDigest -cne $Review.inputsDigest -or $checked.receiptDigest -cne $result.receiptDigest) {
            throw "Verification disagrees with the $name receipt"
        }
        return $result
    }
    $receipt = Invoke-ReviewedCheck $planBun

    if ($NodeVersion) {
        $planNode = Get-Review node
        $denied = & $loopExe dag run @plannerArgs @runArgs --js-runtime node --expect-inputs $planNode.inputsDigest --fixture-dir $fixtureDir 2>&1
        if (!$LASTEXITCODE -or ($denied -join ' ') -notmatch 'E_TOOLCHAIN_UNAPPROVED') { throw "Expected Node approval refusal: $denied" }
        & $loopExe toolchain approve --manifest $manifestPath --tool node --cache-dir $cacheDir --json | Out-Null
        if ($LASTEXITCODE) { throw 'Node approval failed' }
        $nodeReceipt = Invoke-ReviewedCheck $planNode
    }
    # 7. Warm-cache OFFLINE re-run without the tool source; cached tools must still execute.
    Remove-Owned $fixtureDir $testRoot -Recurse
    if ($NodeVersion) {
        Invoke-ReviewedCheck $planNode -Offline | Out-Null
        Write-Host "PASS: Node $NodeVersion after approval refusal, verified receipt $($nodeReceipt.receiptDigest), fresh offline checks."
    }
    $offlineReceipt = Invoke-ReviewedCheck $planBun -Offline

    # The task catalog supplies no arguments or grants. Test the named adapter
    # in an isolated workspace with only the reviewed Workbench inputs.
    $sample = Join-Path $testRoot 'review'
    $site = Join-Path $sample 'site/workbench'
    New-Item -ItemType Directory -Path $site -Force | Out-Null
    foreach ($file in 'package.json','tsconfig.json','site/workbench/object-panel.ts','site/workbench/object-report.ts','site/workbench/object-report.test.ts') {
        Copy-Item -LiteralPath (Join-Path $repoRoot $file) -Destination (Join-Path $sample $file)
    }
    Set-Content -LiteralPath (Join-Path $sample 'loop.tasks.json') -Value '{"version":1,"tasks":[{"id":"check","provider":"local:dag-check@1"}]}' -Encoding utf8NoBOM
    $checkArgs = @('--planner',$plannerWasm,'--planner-sha256',$plannerSha,'--manifest',$manifestPath,'--cache-dir',$cacheDir,'--js-runtime','bun-workbench','--changed','site/workbench/object-report.ts')
    $preview = & $loopExe task plan check --root $sample --json '--' @checkArgs | ConvertFrom-Json
    if ($LASTEXITCODE -or !$preview.digest) { throw 'Named plan failed' }
    $changedFile = Join-Path $site 'object-report.ts'
    Add-Content -LiteralPath $changedFile -Value '// edit after preview'
    $stale = & $loopExe task run check --root $sample --expect $preview.digest --json '--' @checkArgs 2>&1
    if (!$LASTEXITCODE -or ($stale -join ' ') -notmatch 'E_TASK_STALE' -or (Test-Path (Join-Path $sample 'out'))) { throw "Expected stale task refusal before execution: $stale" }
    Copy-Item -LiteralPath (Join-Path $repoRoot 'site/workbench/object-report.ts') -Destination $changedFile
    $checked = & $loopExe task run check --root $sample --expect $preview.digest --json '--' @checkArgs | ConvertFrom-Json
    if ($LASTEXITCODE -or $checked.result.status -ne 'checked' -or $checked.result.receipt.workspaceDigest -cne $preview.plan.dag.inputsDigest) { throw 'Named check receipt mismatch' }
    Write-Host 'PASS: Named offline Workbench check rejected changed inputs, then executed the reviewed graph.'

    Write-Host "PASS: Real Loop repo dogfood DAG verified (plannerSha256=$plannerSha, graphDigest=$($planBun.plan.graphDigest), receiptDigest=$($receipt.receiptDigest), offline-executions=$($offlineReceipt.tasks.Count))."
} finally {
    Remove-Owned $testRoot ([IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath())) -Recurse
    if ((Get-Item -LiteralPath $outDir).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Output directory changed' }
    foreach ($name in 'rust-core-wasm-check.json','ts-workspace-conformance.json') {
        Remove-Owned (Join-Path $outDir $name) $outDir
    }
    if (!(Get-ChildItem -Force -LiteralPath $outDir)) { Remove-Owned $outDir $repoRoot }
}

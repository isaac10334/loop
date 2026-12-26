[CmdletBinding()]
param(
    [string]$Binary = 'target/debug/loop.exe',
    [ValidateSet('full','workspace','moonbit')][string]$Check = 'full',
    # Optional second execution profile. Require an explicit reviewed runtime version.
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$NodeVersion
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$loopExe = (Resolve-Path -LiteralPath $Binary).Path

$guest = Join-Path $repoRoot 'contracts/workspace-dag/repo-dag-planner'
# The parity test reads this guest at a fixed path, even with a shared host target.
& cargo build --locked --manifest-path (Join-Path $guest 'Cargo.toml') --target-dir (Join-Path $guest 'target') --target wasm32-wasip2 --release
if ($LASTEXITCODE -ne 0) { throw 'Failed to compile repo-dag-planner Wasm Component.' }

$plannerWasm = Join-Path $repoRoot 'contracts/workspace-dag/repo-dag-planner/target/wasm32-wasip2/release/loop_repo_dag_planner.wasm'
$plannerSha = 'sha256:' + (Get-FileHash -Algorithm SHA256 -LiteralPath $plannerWasm).Hash.ToLowerInvariant()

$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('loop-repo-dogfood-' + [Guid]::NewGuid().ToString('N'))
if ($Check -eq 'full') {
    & cargo test --locked --manifest-path (Join-Path $repoRoot 'Cargo.toml') -p loop-cli --test planner_parity -- --ignored --nocapture
    if ($LASTEXITCODE -ne 0) { throw 'Native and Component recipe parity failed.' }
}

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

    function Add-Tool($Id, $Version, $Binary) {
        $pin = 'sha256:' + (Get-FileHash -LiteralPath $Binary).Hash.ToLowerInvariant()
        $dir = Join-Path $fixtureDir "$Id-$Version-windows-x86_64"
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        foreach ($name in "$Id.exe", 'archive.bin') { Copy-Item -LiteralPath $Binary -Destination (Join-Path $dir $name) }
        $manifest.tools[$Id] = @{
            toolId=$Id; version=$Version; platform='windows-x86_64'; providerId='local-fixture'
            binarySha256=$pin; archiveSha256=$pin
        }
    }
    $manifestPath = Join-Path $testRoot 'toolchains.json'
    $manifest = @{ format='loop-toolchain-manifest-v1'; tools=@{} }
    if ($Check -eq 'moonbit') {
        if ((& $loopExe --version) -cne 'loop 0.3.0') { throw 'Expected Loop 0.3.0' }
        Add-Tool loop '0.3.0' $loopExe
    } else {
        $bunSrc = (Get-Command bun.exe -CommandType Application).Source
        if ((& $bunSrc --version) -ne '1.3.14') { throw 'Expected Bun 1.3.14' }
        Add-Tool bun '1.3.14' $bunSrc
    }
    if ($Check -eq 'full') {
        $cargoSrc = (Get-Command cargo.exe -CommandType Application).Source
        if ((& $cargoSrc --version) -notmatch '^cargo 1\.98\.0 ') { throw 'Expected Cargo 1.98.0' }
        Add-Tool cargo '1.98.0' $cargoSrc
        if ($NodeVersion) {
            $nodeSrc = (Get-Command node.exe -CommandType Application).Source
            if ((& $nodeSrc --version) -ne "v$NodeVersion") { throw "Expected Node $NodeVersion" }
            Add-Tool node $NodeVersion $nodeSrc
        }
    }
    $manifest | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
    $runArgs = @('--manifest',$manifestPath,'--cache-dir',$cacheDir)
    foreach ($id in $manifest.tools.Keys) {
        if ($id -eq 'node') { continue } # The full check exercises refusal before Node approval.
        & $loopExe toolchain approve @runArgs --tool $id --json | Out-Null
        if ($LASTEXITCODE) { throw "Could not approve local $id" }
    }
    if ($Check -ne 'full') {
        $mode, $task, $changed = if ($Check -eq 'moonbit') {
            'wit-oracle', 'wit-oracle', 'examples/moonbit-check/cases.json'
        } else {
            'bun-workspace', 'ts-workspace-conformance', 'packages/workspace/test/build-recipe.test.ts'
        }
        & $loopExe toolchain check @runArgs --fixture-dir $fixtureDir --json | Out-Null
        if ($LASTEXITCODE) { throw 'Local tool preparation failed' }
        $opts = @('--root',$repoRoot,'--json','--','--planner',$plannerWasm,'--planner-sha256',$plannerSha,'--js-runtime',$mode,'--changed',$changed) + $runArgs
        $preview = & $loopExe task plan check @opts | ConvertFrom-Json
        if ($LASTEXITCODE -or !$preview.digest -or ($preview.plan.dag.plan.order -join ',') -cne $task) { throw "Unexpected $mode plan" }
        $run = & $loopExe task run check --expect $preview.digest @opts | ConvertFrom-Json
        if ($LASTEXITCODE -or $run.result.status -cne 'checked' -or $run.result.receipt.workspaceDigest -cne $preview.plan.dag.inputsDigest -or
            $run.result.receipt.tasks.Count -ne 1 -or $run.result.receipt.tasks[0].cacheHit -or $run.result.receipt.tasks[0].exitCode -ne 0) { throw "Failed $mode check" }
        # Mutate an isolated copy. Never copy the workspace's node_modules links.
        $view = Join-Path $testRoot 'negative'
        $inputs = if ($Check -eq 'workspace') {
            'packages/workspace/src','packages/workspace/test','packages/workspace/package.json'
        } else {
            $preview.plan.dag.plan.tasks.$task.inputs
        }
        foreach ($file in @('package.json','loop.tasks.json') + $inputs) {
            $target = Join-Path $view $file
            New-Item -ItemType Directory (Split-Path $target) -Force | Out-Null
            Copy-Item -LiteralPath (Join-Path $repoRoot $file) -Destination $target -Recurse
        }
        $opts[1] = $view
        function Expect-Refusal($Digest, $Reason) {
            $PSNativeCommandUseErrorActionPreference = $false
            $message = & $loopExe task run check --expect $Digest @opts 2>&1 | Out-String
            if (!$LASTEXITCODE -or $message -notmatch $Reason) { throw "Expected $Reason, got $message" }
            Write-Verbose "Rejected $mode check: $Reason"
        }
        $before = & $loopExe task plan check @opts | ConvertFrom-Json
        if ($LASTEXITCODE -or !$before.digest) { throw 'Missing baseline preview' }
        if ($Check -eq 'workspace') {
            'import {test} from "bun:test"; test("added", () => { throw Error("LK169_SENTINEL"); });' | Set-Content (Join-Path $view 'packages/workspace/test/added.test.ts')
            $reason = 'LK169_SENTINEL'
        } else {
            Copy-Item -LiteralPath (Join-Path $repoRoot 'examples/moonbit-check/target/broken.wasm') -Destination (Join-Path $view 'examples/moonbit-check/target/good.wasm')
            $reason = 'E_WIT_MISMATCH'
        }
        Expect-Refusal $before.digest 'E_TASK_STALE'
        $after = & $loopExe task plan check @opts | ConvertFrom-Json
        if ($LASTEXITCODE -or !$after.digest -or $after.digest -eq $before.digest) { throw 'Mutation did not change preview' }
        Expect-Refusal $after.digest $reason
        $manifest.tools.Clear()
        $manifest | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $manifestPath
        Expect-Refusal $after.digest 'E_TOOLCHAIN_INVALID_PIN'
        $run | ConvertTo-Json -Depth 32
        # The Actions pwsh wrapper propagates LASTEXITCODE from the expected refusal.
        exit 0
    }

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
    foreach ($name in 'rust-core-wasm-check.json','ts-workspace-conformance.json','wit-oracle.json') {
        Remove-Owned (Join-Path $outDir $name) $outDir
    }
    if (!(Get-ChildItem -Force -LiteralPath $outDir)) { Remove-Owned $outDir $repoRoot }
}

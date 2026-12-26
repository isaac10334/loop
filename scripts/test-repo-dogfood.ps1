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

Import-Module (Join-Path $PSScriptRoot 'repo-dag.psm1') -Force
$plannerWasm = Build-RepoPlanner
$plannerSha = Get-RepoPin $plannerWasm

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

    $manifestPath = Join-Path $testRoot 'toolchains.json'
    $manifest = @{ format='loop-toolchain-manifest-v1'; tools=@{} }
    if ($Check -eq 'moonbit') {
        if ((& $loopExe --version) -cne 'loop 0.3.0') { throw 'Expected Loop 0.3.0' }
        $manifest.tools.loop = New-RepoFixture $fixtureDir loop '0.3.0' $loopExe
    } else {
        $bunSrc = (Get-Command bun.exe -CommandType Application | Select-Object -First 1).Source
        if ((& $bunSrc --version) -ne '1.3.14') { throw 'Expected Bun 1.3.14' }
        $manifest.tools.bun = New-RepoFixture $fixtureDir bun '1.3.14' $bunSrc
    }
    if ($Check -eq 'full') {
        $cargoSrc = (Get-Command cargo.exe -CommandType Application | Select-Object -First 1).Source
        if ((& $cargoSrc --version) -notmatch '^cargo 1\.98\.0 ') { throw 'Expected Cargo 1.98.0' }
        $manifest.tools.cargo = New-RepoFixture $fixtureDir cargo '1.98.0' $cargoSrc
        if ($NodeVersion) {
            $nodeSrc = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
            if ((& $nodeSrc --version) -ne "v$NodeVersion") { throw "Expected Node $NodeVersion" }
            $manifest.tools.node = New-RepoFixture $fixtureDir node $NodeVersion $nodeSrc
        }
    }
    $manifest | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
    $runArgs = @('--manifest',$manifestPath,'--cache-dir',$cacheDir)
    foreach ($id in $manifest.tools.Keys) {
        if ($id -eq 'node') { continue } # The full check exercises refusal before Node approval.
        & $loopExe toolchain approve @runArgs --tool $id --json | Out-Null
        if ($LASTEXITCODE) { throw "Could not approve local $id" }
    }
    function Get-CheckArgs($Root, $Runtime, $Changed) {
        @('--root',$Root,'--json','--','--planner',$plannerWasm,'--planner-sha256',$plannerSha,'--js-runtime',$Runtime,'--changed',$Changed) + $runArgs
    }
    function Invoke-Check($Options, $Preview) {
        $run = & $loopExe task run check --expect $Preview.digest @Options | ConvertFrom-Json
        if ($LASTEXITCODE -or $run.result.status -cne 'checked' -or $run.result.receipt.workspaceDigest -cne $Preview.plan.dag.inputsDigest) {
            throw 'Named check receipt mismatch'
        }
        return $run
    }
    if ($Check -ne 'full') {
        $mode, $task, $changed = if ($Check -eq 'moonbit') {
            'wit-oracle', 'wit-oracle', 'examples/moonbit-check/cases.json'
        } else {
            'bun-workspace', 'ts-workspace-conformance', 'packages/workspace/test/build-recipe.test.ts'
        }
        & $loopExe toolchain check @runArgs --fixture-dir $fixtureDir --json | Out-Null
        if ($LASTEXITCODE) { throw 'Local tool preparation failed' }
        $opts = Get-CheckArgs $repoRoot $mode $changed
        $preview = & $loopExe task plan check @opts | ConvertFrom-Json
        if ($LASTEXITCODE -or !$preview.digest -or ($preview.plan.dag.plan.order -join ',') -cne $task) { throw "Unexpected $mode plan" }
        $run = Invoke-Check $opts $preview
        if ($run.result.receipt.tasks.Count -ne 1 -or $run.result.receipt.tasks[0].cacheHit -or $run.result.receipt.tasks[0].exitCode -ne 0) { throw "Failed $mode check" }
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
        $planPath = Join-Path $testRoot "$runtime.plan.json"
        $receiptPath = Join-Path $testRoot "$name.receipt.json"
        if ($Offline) {
            # Reuse the direct plan, not an expectation derived from the second execution.
            $opts = Get-CheckArgs $repoRoot $runtime 'crates/loop-core/src/lib.rs'
            $preview = & $loopExe task plan check @opts | ConvertFrom-Json
            if ($LASTEXITCODE -or !$preview.digest -or $preview.plan.dag.inputsDigest -cne $Review.inputsDigest) { throw "Changed $runtime inputs" }
            $result = (Invoke-Check $opts $preview).result.receipt
            $result | ConvertTo-Json -Depth 32 | Set-Content -LiteralPath $receiptPath -Encoding utf8NoBOM
        } else {
            $result = & $loopExe dag run @plannerArgs @runArgs --fixture-dir $fixtureDir --js-runtime $runtime --expect-inputs $Review.inputsDigest --plan-out $planPath --receipt-out $receiptPath | ConvertFrom-Json
            if ($LASTEXITCODE) { throw "Execution failed: $name" }
        }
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
    $checkArgs = Get-CheckArgs $sample 'bun-workbench' 'site/workbench/object-report.ts'
    $preview = & $loopExe task plan check @checkArgs | ConvertFrom-Json
    if ($LASTEXITCODE -or !$preview.digest) { throw 'Named plan failed' }
    $changedFile = Join-Path $site 'object-report.ts'
    Add-Content -LiteralPath $changedFile -Value '// edit after preview'
    $stale = & $loopExe task run check --expect $preview.digest @checkArgs 2>&1
    if (!$LASTEXITCODE -or ($stale -join ' ') -notmatch 'E_TASK_STALE' -or (Test-Path (Join-Path $sample 'out'))) { throw "Expected stale task refusal before execution: $stale" }
    Copy-Item -LiteralPath (Join-Path $repoRoot 'site/workbench/object-report.ts') -Destination $changedFile
    Invoke-Check $checkArgs $preview | Out-Null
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

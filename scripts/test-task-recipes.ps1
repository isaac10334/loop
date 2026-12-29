[CmdletBinding()]
param(
    [string]$Binary = 'target/debug/loop.exe',
    [string]$Engine = 'target/workspace-engine.wasm'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'repo-dag.psm1') -Force
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$binaryPath = (Resolve-Path -LiteralPath $Binary).Path
$enginePath = (Resolve-Path -LiteralPath $Engine).Path
$guest = Join-Path $repo 'examples/task-recipes/planner'
$target = Join-Path $guest 'target'
$compiled = Join-Path $target 'wasm32-wasip2/release/external_suite.wasm'
& cargo build --offline --locked --manifest-path (Join-Path $guest 'Cargo.toml') --target-dir $target --target wasm32-wasip2 --release --features test-oversize
if ($LASTEXITCODE) { throw 'Oversize control build failed' }
$oversize = [IO.File]::ReadAllBytes($compiled)
& cargo build --offline --locked --manifest-path (Join-Path $guest 'Cargo.toml') --target-dir $target --target wasm32-wasip2 --release
if ($LASTEXITCODE) { throw 'External planner build failed' }
$planner = (Resolve-Path -LiteralPath $compiled).Path
$pin = Get-RepoPin $planner

function Get-RecipeOptions($Alias, $Manifest) {
    @('--root', (Join-Path $stage $Alias), '--json', '--', '--planner', $planner, '--planner-sha256', $pin,
      '--js-runtime', 'bun', '--changed', 'src/index.ts', '--manifest', $Manifest, '--cache-dir', $cache)
}

function Get-RecipePreview($Alias) {
    $opts = Get-RecipeOptions $Alias $manifestPath
    $preview = & $loopExe task plan $Alias @opts | ConvertFrom-Json
    if ($LASTEXITCODE -or !$preview.digest -or !$preview.plan.dag.inputsDigest -or
        $preview.plan.id -cne $Alias -or $preview.plan.aliasOf -cne 'review' -or
        $preview.plan.recipe.runtime -cne 'bun' -or $preview.plan.recipe.plannerSha256 -cne $pin -or
        $preview.plan.recipe.graphDigest -cne $preview.plan.dag.plan.graphDigest -or
        $preview.plan.dag.plannerSha256 -cne $pin -or ($preview.plan.dag.plan.order -join ',') -cne 'examples') {
        throw "Unexpected preview for $Alias"
    }
    $preview
}

function Assert-Refusal($Options, $Reason) {
    $PSNativeCommandUseErrorActionPreference = $false
    $message = & $loopExe task @Options 2>&1 | Out-String
    if (!$LASTEXITCODE -or $message -cnotmatch $Reason) { throw "Expected $Reason, got $message" }
}

function Invoke-Recipe($Alias, $Preview) {
    $opts = Get-RecipeOptions $Alias $manifestPath
    $run = & $loopExe task run $Alias --expect $Preview.digest @opts | ConvertFrom-Json
    if ($LASTEXITCODE -or $run.result.status -cne 'checked' -or $run.digest -cne $Preview.digest) {
        throw "Execution failed for $Alias"
    }
    $receipt = $run.result.receipt
    if ($receipt.plannerSha256 -cne $pin -or $receipt.graphDigest -cne $Preview.plan.dag.plan.graphDigest -or
        $receipt.workspaceDigest -cne $Preview.plan.dag.inputsDigest -or $receipt.jsRuntime -cne 'bun' -or
        !$receipt.receiptDigest -or $receipt.tasks.Count -ne 1) { throw "Receipt mismatch for $Alias" }
    $task = $receipt.tasks[0]
    $output = Join-Path $stage "$Alias/out/examples.json"
    if ($task.taskId -cne 'examples' -or $task.toolId -cne 'bun' -or $task.cacheHit -or $task.cancelled -or
        $task.exitCode -ne 0 -or $task.outputs.'out/examples.json' -cne (Get-RepoPin $output)) {
        throw "Expected fresh Bun execution and verified output for $Alias"
    }
    Write-Host "$Alias receipt $($receipt.receiptDigest)"
}

$temp = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\','/')
$stage = Join-Path $temp ('loop-task-recipes-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
try {
    $loopExe = Join-Path $stage 'loop.exe'
    Copy-Item -LiteralPath $binaryPath -Destination $loopExe
    [IO.File]::WriteAllBytes((Join-Path $stage 'oversize.wasm'), $oversize)
    & node (Join-Path $repo 'tooling/workspace-engine/recipes.mjs') $stage $planner $enginePath
    if ($LASTEXITCODE) { throw 'Recipe parity failed' }

    $cache = Join-Path $stage 'cache'
    New-Item -ItemType Directory -Path $cache | Out-Null
    $catalog = Join-Path $stage 'catalog/loop.tasks.json'
    $original = [IO.File]::ReadAllBytes($catalog)
    $binding = Get-Content -LiteralPath $catalog -Raw | ConvertFrom-Json
    $binding.tasks[0].recipe.inputs = @('package.json')
    $binding | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $catalog -Encoding utf8NoBOM
    # No manifest exists yet. Input disclosure must fail before tool resolution.
    $manifestPath = Join-Path $stage 'toolchains.json'
    $opts = Get-RecipeOptions catalog $manifestPath
    Assert-Refusal (@('plan','catalog') + $opts) 'E_TASK_RECIPE'
    [IO.File]::WriteAllBytes($catalog, $original)

    $bun = (Get-Command bun.exe -CommandType Application | Select-Object -First 1).Source
    if ((& $bun --version) -cne '1.3.14') { throw 'Expected Bun 1.3.14' }
    $fixtures = Join-Path $stage 'fixtures'
    $tool = New-RepoFixture $fixtures bun '1.3.14' $bun
    @{ format='loop-toolchain-manifest-v1'; tools=@{ bun=$tool } } |
        ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $manifestPath -Encoding utf8NoBOM
    $first = Get-RecipePreview catalog
    $second = Get-RecipePreview notes
    if ($first.plan.dag.plan.graphDigest -cne $second.plan.dag.plan.graphDigest -or
        $first.plan.dag.inputsDigest -ceq $second.plan.dag.inputsDigest) { throw 'Expected one graph and distinct inputs' }
    $reviewed = @('run','catalog','--expect',$first.digest) + $opts
    Assert-Refusal $reviewed 'E_TOOLCHAIN_UNAPPROVED'
    # Equal graphs do not make an alias approval transferable to the original name.
    Assert-Refusal (@('run','review','--expect',$first.digest) + $opts) 'E_TASK_STALE'
    $tools = @('--manifest',$manifestPath,'--cache-dir',$cache)
    & $loopExe toolchain approve @tools --tool bun --json | Out-Null
    if ($LASTEXITCODE) { throw 'Bun approval failed' }
    & $loopExe toolchain check @tools --fixture-dir $fixtures --json | Out-Null
    if ($LASTEXITCODE) { throw 'Local Bun preparation failed' }

    $source = Join-Path $stage 'catalog/src/index.ts'
    $before = [IO.File]::ReadAllBytes($source)
    [IO.File]::AppendAllText($source, "`n// changed after review`n")
    Assert-Refusal $reviewed 'E_TASK_STALE'
    [IO.File]::WriteAllBytes($source, $before)
    $binding = Get-Content -LiteralPath $catalog -Raw | ConvertFrom-Json
    $binding.tasks[0].id = 'revised'
    $binding | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $catalog -Encoding utf8NoBOM
    Assert-Refusal $reviewed 'E_TASK_STALE'
    if (Test-Path -LiteralPath (Join-Path $stage 'catalog/out/examples.json')) { throw 'Refused task wrote an output' }
    # The sibling's original approval still applies while catalog is rebound.
    Invoke-Recipe notes $second
    [IO.File]::WriteAllBytes($catalog, $original)
    Invoke-Recipe catalog $first
    Write-Host "PASS: shared graph $($first.plan.dag.plan.graphDigest), distinct inputs, offline Bun, stale reviews refused."
} finally {
    $item = Get-Item -LiteralPath $stage -Force
    if ($item.FullName -ne $stage -or $item.Parent.FullName -ne $temp -or
        ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Unexpected cleanup target: $stage" }
    Remove-Item -LiteralPath $item.FullName -Force -Recurse
}

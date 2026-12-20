<#
.SYNOPSIS
Run a published-CLI check with independent Cargo and Bun controls on prepared local sources.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Session,
    [Parameter(Mandatory)][string]$ReceiptOut
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$PSNativeCommandUseErrorActionPreference = $true
$sessionPath = (Resolve-Path -LiteralPath $Session).Path
$check = Join-Path $PSScriptRoot '../tooling/workbench/check.ts'
$config = Get-Content -Raw -LiteralPath $sessionPath | ConvertFrom-Json
$release = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'cli-pin.json') | ConvertFrom-Json
if (!$config.legacy -or $config.expected.runner -cne $release.binarySha256) { throw 'Expected the independently released CLI.' }
$plan = & bun $check $sessionPath inspect | ConvertFrom-Json
if (($plan.plan.order -join ',') -cne 'rust-core-wasm-check,ts-workspace-conformance') { throw 'Unexpected graph order' }
# Run the native checks independently of any output from Loop. No credentials or installation.
$repo = Split-Path $PSScriptRoot -Parent
Push-Location $repo
try {
    & cargo check --locked --offline -p loop-core --target wasm32-wasip2
    & bun test packages/workspace
} finally { Pop-Location }
$verified = & bun $check $sessionPath run $plan.revision | ConvertFrom-Json
$run = $verified.run
if ($run.status -cne 'passed' -or $run.revision -cne $plan.revision -or $run.receipt.tasks.Count -ne 2 -or $run.receipt.graphDigest -cne $plan.plan.graphDigest) { throw 'Missing fresh result' }
foreach ($task in $run.receipt.tasks) {
    if ($task.cacheHit -or $task.cancelled -or $task.exitCode -ne 0) { throw "No fresh successful result for $($task.taskId)" }
}
@{ revision=$plan.revision; runner=$plan.pins.runner; planner=$plan.pins.planner; graph=$run.receipt.graphDigest; receipt=$run.receipt.receiptDigest; freshChecks=$run.receipt.tasks.Count } | ConvertTo-Json | Set-Content -LiteralPath $ReceiptOut -Encoding utf8NoBOM

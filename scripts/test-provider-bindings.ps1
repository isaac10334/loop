[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Measures,
    [Parameter(Mandatory)][string]$Output,
    [string]$Binary = 'target/debug/loop.exe'
)
# Explicit local acceptance. Never replace the user's SDK or run an installer.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$cli = (Resolve-Path -LiteralPath $Binary).Path
$artifacts = (Resolve-Path -LiteralPath $Measures).Path
$repo = Split-Path $PSScriptRoot -Parent
$parent = (Resolve-Path -LiteralPath (Split-Path ([IO.Path]::GetFullPath($Output, $PWD.Path)) -Parent)).Path
$stage = Join-Path $parent (Split-Path $Output -Leaf)
if ($stage.StartsWith("$repo\", [StringComparison]::OrdinalIgnoreCase) -or (Test-Path -LiteralPath $stage)) {
    throw 'Choose a fresh output directory outside the checkout'
}
$apps = Join-Path $stage 'apps'
New-Item -ItemType Directory -Path $stage | Out-Null
Push-Location $repo
try {
    & bun tooling/host-kit-verification/provider-pair.ts $cli $apps
    if ($LASTEXITCODE) {throw 'Trusted provider verification failed'}
    & node examples/kit-workshop/binding-proof.mjs (Join-Path $apps 'loop.exe') $apps $artifacts |
        Set-Content -LiteralPath (Join-Path $stage 'bindings.json') -Encoding utf8NoBOM
    if ($LASTEXITCODE) {throw 'Provider selection verification failed'}
    $report = Get-Content -LiteralPath (Join-Path $stage 'bindings.json') -Raw | ConvertFrom-Json
    foreach ($result in $report.results) {
        Write-Output "$($result.target) selected $($result.leaf) at $($result.initial.planId)"
    }
    Write-Output "$($report.denials.Count) refusals matched. Receipts saved in $stage/bindings.json"
} finally { Pop-Location }

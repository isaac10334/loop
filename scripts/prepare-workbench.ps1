<#
.SYNOPSIS
Inspect or prepare one private Loop workbench session. Only trusted local sources.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Destination,
    [string]$Candidate,
    [string]$CacheDir = (Join-Path $env:LOCALAPPDATA 'Loop/cache'),
    [switch]$Offline,
    [switch]$TrustLocalBuild
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
function Pin([string]$Path) { 'sha256:' + (Get-FileHash -LiteralPath $Path).Hash.ToLowerInvariant() }
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$dest = [IO.Path]::GetFullPath($Destination, (Get-Location).Path)
if ($dest.StartsWith("$repo\", [StringComparison]::OrdinalIgnoreCase) -or (Test-Path -LiteralPath $dest)) {
    throw 'Choose a fresh local directory outside the checkout.'
}
if (!$IsWindows -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'Requires Windows x64 and PowerShell 7.' }
$cargo = (Get-Command cargo.exe -CommandType Application | Select-Object -First 1).Source
$bun = (Get-Command bun.exe -CommandType Application | Select-Object -First 1).Source
$legacy = !$Candidate
if ($Candidate) { $Candidate = (Resolve-Path -LiteralPath $Candidate).Path }
$public = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'cli-pin.json') | ConvertFrom-Json
$tools = @{}
foreach ($id in 'bun','cargo') {
    $binary = if ($id -eq 'cargo') { $cargo } else { $bun }
    $version = if ($id -eq 'cargo') { '1.98.0' } else { '1.3.14' }
    $sha = Pin $binary
    $tools[$id] = @{toolId=$id; providerId='local-fixture'; version=$version; platform='windows-x86_64'; binarySha256=$sha; archiveSha256=$sha}
}
$review = [ordered]@{
    destination=$dest; repo=$repo; cargo=$cargo; bun=$bun; pins=$tools
    runner=if ($legacy) { $public } else { @{binary=$Candidate; binarySha256=(Pin $Candidate)} }
    acquisition=if (!$legacy -or $Offline) { 'local only' } else { 'HTTPS on CLI cache miss' }
    prerequisites='Rust 1.98.0 (MIT/Apache-2.0), wasm32-wasip2, MSVC, Bun 1.3.14 (MIT), prepared Cargo registry and generated SDK dist'
    trust='Trusted binaries, local Cargo scripts and Bun tests can execute as your OS user. Imports local executable copies into a private cache; no global installs. Offline flags are not network isolation.'
}
if (!$TrustLocalBuild) { $review | ConvertTo-Json -Depth 8; return }
$cli = if ($legacy) { & (Join-Path $PSScriptRoot 'bootstrap-loop.ps1') -CacheDir $CacheDir -Offline:$Offline } else { $Candidate }
if ((Pin $cli) -ne $review.runner.binarySha256) { throw 'Runner changed during preparation.' }
if ((& $cargo --version) -notmatch '^cargo 1\.98\.0 ' -or (& $bun --version) -ne '1.3.14') { throw 'Mismatched tools. Inspect the local prerequisites.' }
New-Item -ItemType Directory -Path $dest | Out-Null
$cache = Join-Path $dest 'cache'
$fixture = Join-Path $dest 'tools'
$manifest = Join-Path $dest 'tools.json'
$view = Join-Path $dest 'view'
$store = Join-Path $dest 'store'
$target = Join-Path $dest 'planner'
$planner = Join-Path $target 'wasm32-wasip2/release/loop_repo_dag_planner.wasm'
$review | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $dest 'review.json') -Encoding utf8NoBOM
@{format='loop-toolchain-manifest-v1';tools=$tools} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifest -Encoding utf8NoBOM
foreach ($id in 'bun','cargo') {
    $binary = if ($id -eq 'cargo') { $cargo } else { $bun }
    $location = Join-Path $fixture "$id-$($tools[$id].version)-windows-x86_64"
    New-Item -ItemType Directory -Path $location | Out-Null
    Copy-Item -LiteralPath $binary -Destination (Join-Path $location "$id.exe")
    Copy-Item -LiteralPath $binary -Destination (Join-Path $location 'archive.bin')
    & $cli toolchain approve --manifest $manifest --tool $id --cache-dir $cache --json | Out-Null
}
& $cli toolchain check --manifest $manifest --cache-dir $cache --fixture-dir $fixture --json > (Join-Path $dest 'leases.json')
& $cargo build --frozen --manifest-path (Join-Path $repo 'contracts/workspace-dag/repo-dag-planner/Cargo.toml') --target-dir $target --release --target wasm32-wasip2
& $cli workspace ingest --repo $repo --store $store --workspace-id loop --json > (Join-Path $dest 'ingress.json')
& $cli workspace materialize --store $store --nodes 'package:workspace,crate:loop-core' --dest $view --json > (Join-Path $dest 'selection.json')
$session = Join-Path $dest 'session.json'
@{
    view=$view; store=$store; scratch=$dest; runner=$cli; planner=$planner; manifest=$manifest; cache=$cache; cargo=$cargo; legacy=$legacy
    expected=@{runner=$review.runner.binarySha256; planner=(Pin $planner); manifest=(Pin $manifest); cargo=$tools.cargo.binarySha256}
} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $session -Encoding utf8NoBOM
$session

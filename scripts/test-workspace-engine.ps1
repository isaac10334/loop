# Build locally from the locked sources. The proof copies the supplied CLI and
# both Components into a fresh directory, without installing or serving them.
[CmdletBinding()]
param(
    [string]$Binary = 'target/debug/loop.exe',
    [string]$Toolchain = 'stable'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$cli = (Resolve-Path -LiteralPath $Binary).Path
Push-Location (Split-Path $PSScriptRoot -Parent)
try {
    & cargo "+$Toolchain" build --offline --locked --release --target wasm32-unknown-unknown --target-dir target --manifest-path contracts/workspace-engine/guest/Cargo.toml
    if ($LASTEXITCODE) { throw 'Workspace engine build failed' }
    & wasm-tools component new target/wasm32-unknown-unknown/release/loop_workspace_engine.wasm -o target/workspace-engine.wasm
    if ($LASTEXITCODE) { throw 'Workspace engine packaging failed' }
    & cargo build --offline --locked --release --target wasm32-wasip2 --manifest-path contracts/workspace-dag/repo-dag-planner/Cargo.toml --target-dir contracts/workspace-dag/repo-dag-planner/target
    if ($LASTEXITCODE) { throw 'Repository planner build failed' }
    & node tooling/workspace-engine/proof.mjs $cli target/workspace-engine.wasm
    if ($LASTEXITCODE) { throw 'Workspace preview consumers disagreed' }
} finally { Pop-Location }

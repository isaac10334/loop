<#
.SYNOPSIS
  Verifies v0.1 release readiness for Loop Kit (Rust crates + npm packages) and prints
  the exact dependency-ordered publish checklist. Dry-run by default; never publishes
  to crates.io or npm without explicit -Execute approval.
#>
[CmdletBinding()]
param(
  [switch]$DryRun = $true,
  [switch]$Execute = $false
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($Execute) {
  $DryRun = $false
}

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
  Write-Host "=== Loop Kit v0.1 Release Readiness Checklist ===" -ForegroundColor Cyan
  Write-Host "Mode: $(if ($DryRun) { 'DRY-RUN (no external publish)' } else { 'EXECUTE (live publish)' })"

  $dirty = git status --porcelain
  if ($dirty) {
    Write-Warning "Working tree has uncommitted changes. Commit or stash before live publish."
  }

  Write-Host "`n[1/4] Verifying Rust workspace (fmt, clippy, test, wasm32-wasip2)..." -ForegroundColor Yellow
  cargo fmt --all --check
  cargo clippy --locked --workspace --all-targets -- -D warnings
  cargo test --locked --workspace
  cargo check --locked -p loop-core -p loop-captp --target wasm32-wasip2

  Write-Host "`n[2/4] Packaging Rust crates (cargo package --locked)..." -ForegroundColor Yellow
  $crates = @('loop-core', 'loop-captp', 'loop-host')
  if (Test-Path (Join-Path $repoRoot 'crates/loop-cloud/Cargo.toml')) {
    $crates += 'loop-cloud'
  }
  foreach ($crate in $crates) {
    Write-Host "  -> cargo package --locked --allow-dirty -p $crate"
    cargo package --locked --allow-dirty -p $crate
  }

  Write-Host "`n[3/4] Running npm release:prepare (build, typecheck, verify, pack, npm publish --dry-run)..." -ForegroundColor Yellow
  bun run release:prepare

  Write-Host "`n[4/4] Publish Plan Summary" -ForegroundColor Green
  Write-Host "  Rust crates (dependency order): $($crates -join ' -> ')"
  $planPath = Join-Path $repoRoot 'target/npm-pack/release-plan.json'
  if (Test-Path $planPath) {
    $plan = Get-Content $planPath -Raw | ConvertFrom-Json
    Write-Host "  npm packages (dependency order): $($plan.publishOrder -join ' -> ')"
    Write-Host "  Tarballs & checksums: target/npm-pack/SHA256SUMS"
  }

  if ($DryRun) {
    Write-Host "`nDRY-RUN COMPLETE. No external packages were published." -ForegroundColor Cyan
    Write-Host "Once human approval is granted, publish via OIDC workflows or run:"
    foreach ($crate in $crates) {
      Write-Host "  cargo publish --locked -p $crate"
    }
    Write-Host "  # And dispatch .github/workflows/npm-publish.yml (OIDC) for target/npm-pack/*.tgz"
    exit 0
  }

  Write-Host "`nExecuting live crates.io publish..." -ForegroundColor Magenta
  foreach ($crate in $crates) {
    cargo publish --locked -p $crate
  }
  Write-Host "crates.io publish complete. Dispatch .github/workflows/npm-publish.yml for OIDC npm publication." -ForegroundColor Green
} finally {
  Pop-Location
}

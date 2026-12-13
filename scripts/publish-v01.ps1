<#
.SYNOPSIS
  Verifies v0.1 release readiness for Loop Kit (Rust crates + npm packages) and prints
  the exact dependency-ordered publish checklist. Dry-run by default; never publishes
  to crates.io or npm without explicit -Execute approval.
#>
[CmdletBinding()]
param(
  [switch]$DryRun = $true,
  [switch]$Execute = $false,
  [switch]$CratesOnly = $false,
  [switch]$NpmOnly = $false
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($CratesOnly -and $NpmOnly) {
  throw 'Cannot specify both -CratesOnly and -NpmOnly.'
}

if ($Execute) {
  $DryRun = $false
}

$publishCrates = -not $NpmOnly
$publishNpm = -not $CratesOnly

function Invoke-Checked {
  param(
    [Parameter(Mandatory)][string]$Command,
    [string[]]$Arguments = @()
  )
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "Command failed with exit code ${LASTEXITCODE}: $Command $($Arguments -join ' ')"
  }
}

$cratesIoHeaders = @{ 'User-Agent' = 'loop-local-publish/1.0 (https://github.com/isaac10334/loop)' }
function Test-CrateVersionPublished([string]$Name, [string]$Version) {
  $uri = "https://crates.io/api/v1/crates/$Name/$Version"
  try {
    $resp = Invoke-WebRequest -Uri $uri -Headers $cratesIoHeaders -Method Get -UseBasicParsing
    return ($resp.StatusCode -eq 200)
  } catch {
    $status = $_.Exception.Response.StatusCode.value__
    if ($status -eq 404) { return $false }
    throw "crates.io lookup failed for ${Name}@${Version}: $_"
  }
}

function Test-NpmVersionPublished([string]$Name, [string]$Version, [string]$Registry) {
  $spec = "${Name}@${Version}"
  $prevErrAction = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = (& npm view $spec version --registry $Registry 2>$null | Out-String).Trim()
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevErrAction
  }
  return ($code -eq 0 -and $out -eq $Version)
}

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
  Write-Host "=== Loop Kit v0.1 Release Readiness Checklist ===" -ForegroundColor Cyan
  Write-Host "Mode: $(if ($DryRun) { 'DRY-RUN (no external publish)' } else { 'EXECUTE (live publish)' })"

  $dirty = git status --porcelain
  if ($LASTEXITCODE -ne 0) { throw 'git status failed.' }
  if ($dirty) {
    Write-Warning "Working tree has uncommitted changes. Commit or stash before live publish."
  }

  $crates = @('loop-core', 'loop-captp', 'loop-host')

  if ($publishCrates) {
    Write-Host "`n[1/4] Verifying Rust workspace (fmt, clippy, test, wasm32-wasip2)..." -ForegroundColor Yellow
    Invoke-Checked cargo @('fmt', '--all', '--check')
    Invoke-Checked cargo @('clippy', '--locked', '--workspace', '--all-features', '--all-targets', '--', '-D', 'warnings')
    Invoke-Checked cargo @('test', '--locked', '--workspace', '--all-features')
    Invoke-Checked cargo @('check', '--locked', '-p', 'loop-core', '-p', 'loop-captp', '--target', 'wasm32-wasip2')

    Write-Host "`n[2/4] Packaging Rust crates (cargo package --locked)..." -ForegroundColor Yellow
    Write-Host "  -> cargo package --locked --allow-dirty -p loop-core"
    Invoke-Checked cargo @('package', '--locked', '--allow-dirty', '-p', 'loop-core')
    Write-Host "  -> cargo package --locked --allow-dirty -p loop-captp"
    Invoke-Checked cargo @('package', '--locked', '--allow-dirty', '-p', 'loop-captp')
    $metaJson = cargo metadata --no-deps --format-version 1
    if ($LASTEXITCODE -ne 0) { throw 'cargo metadata failed.' }
    $coreVer = (($metaJson | ConvertFrom-Json).packages | Where-Object { $_.name -eq 'loop-core' } | Select-Object -First 1).version
    if (Test-CrateVersionPublished 'loop-core' $coreVer) {
      Write-Host "  -> cargo package --locked --allow-dirty --no-verify -p loop-host"
      Invoke-Checked cargo @('package', '--locked', '--allow-dirty', '--no-verify', '-p', 'loop-host')
    } else {
      Write-Host "  -> loop-core@${coreVer} is not yet on crates.io; running cargo check --locked -p loop-host --all-targets"
      Invoke-Checked cargo @('check', '--locked', '-p', 'loop-host', '--all-targets')
    }
  } else {
    Write-Host "`n[1/4]-[2/4] Skipping Rust checks/packaging (-NpmOnly)." -ForegroundColor DarkGray
  }

  $planPath = Join-Path $repoRoot 'target/npm-pack/release-plan.json'
  $plan = $null
  if ($publishNpm) {
    Write-Host "`n[3/4] Running npm release:prepare (build, typecheck, verify, pack, npm publish --dry-run)..." -ForegroundColor Yellow
    Invoke-Checked bun @('run', 'release:prepare')
    if (Test-Path $planPath) {
      $plan = Get-Content $planPath -Raw | ConvertFrom-Json
    }
  } else {
    Write-Host "`n[3/4] Skipping npm release:prepare (-CratesOnly)." -ForegroundColor DarkGray
  }

  Write-Host "`n[4/4] Publish Plan Summary" -ForegroundColor Green
  if ($publishCrates) {
    Write-Host "  Rust crates (dependency order): $($crates -join ' -> ')"
  }
  if ($publishNpm -and $plan) {
    Write-Host "  npm packages (dependency order): $($plan.publishOrder -join ' -> ')"
    Write-Host "  Tarballs & checksums: target/npm-pack/SHA256SUMS"
  }

  if ($DryRun) {
    Write-Host "`nDRY-RUN COMPLETE. No external packages were published." -ForegroundColor Cyan
    Write-Host "Once human approval is granted, bootstrap locally with:"
    Write-Host "  pwsh -File scripts/publish-v01.ps1 -Execute"
    Write-Host "Or dispatch .github/workflows/publish-host.yml and .github/workflows/npm-publish.yml (OIDC)."
    exit 0
  }

  if ($publishCrates) {
    Write-Host "`nExecuting live crates.io publish..." -ForegroundColor Magenta
    $metaJson = cargo metadata --no-deps --format-version 1
    if ($LASTEXITCODE -ne 0) { throw 'cargo metadata failed.' }
    $meta = $metaJson | ConvertFrom-Json
    $corePublishedNow = $false
    foreach ($crate in $crates) {
      $pkg = $meta.packages | Where-Object { $_.name -eq $crate } | Select-Object -First 1
      if (-not $pkg) { throw "Crate $crate not found in cargo metadata." }
      $ver = $pkg.version
      if (Test-CrateVersionPublished $crate $ver) {
        Write-Host "  Skipping ${crate}@${ver} (already published)"
        continue
      }
      if ($crate -eq 'loop-host' -and $corePublishedNow) {
        $corePkg = $meta.packages | Where-Object { $_.name -eq 'loop-core' } | Select-Object -First 1
        $coreVer = $corePkg.version
        $settled = $false
        for ($i = 1; $i -le 12; $i++) {
          if (Test-CrateVersionPublished 'loop-core' $coreVer) {
            $settled = $true
            break
          }
          Write-Host "  Waiting for loop-core@${coreVer} on crates.io ($i/12)..."
          Start-Sleep -Seconds 5
        }
        if (-not $settled) {
          Write-Warning "loop-core@${coreVer} did not appear via API within 60s; proceeding with --no-verify."
        }
      }
      Write-Host "  Publishing ${crate}@${ver}..."
      Invoke-Checked cargo @('publish', '--locked', '--no-verify', '-p', $crate)
      if ($crate -eq 'loop-core') {
        $corePublishedNow = $true
      }
    }
    Write-Host "crates.io publish complete." -ForegroundColor Green
  }

  if ($publishNpm) {
    Write-Host "`nExecuting live npm publish..." -ForegroundColor Magenta
    if (-not $plan) { throw "Missing $planPath; run bun run release:prepare first." }
    $packDir = Join-Path $repoRoot 'target/npm-pack'
    foreach ($artifact in $plan.artifacts) {
      $tarballPath = Join-Path $packDir $artifact.file
      if (-not (Test-Path $tarballPath)) { throw "Missing artifact tarball: $tarballPath" }
      $actualSha = (Get-FileHash -Path $tarballPath -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($actualSha -ne $artifact.sha256.ToLowerInvariant()) {
        throw "SHA256 mismatch for $($artifact.file): expected $($artifact.sha256), got $actualSha"
      }
    }
    $registry = 'https://registry.npmjs.org'
    $tag = if ($plan.tag) { $plan.tag } else { 'latest' }
    foreach ($name in $plan.publishOrder) {
      $artifact = $plan.artifacts | Where-Object { $_.name -eq $name } | Select-Object -First 1
      if (-not $artifact) { throw "Artifact not found in release-plan.json for $name" }
      if (Test-NpmVersionPublished $artifact.name $artifact.version $registry) {
        Write-Host "  Skipping $($artifact.name)@$($artifact.version) (already published)"
        continue
      }
      $tarballPath = Join-Path $packDir $artifact.file
      Write-Host "  Publishing $($artifact.name)@$($artifact.version)..."
      Invoke-Checked npm @('publish', $tarballPath, '--access', 'public', '--tag', $tag, '--registry', $registry)
    }
    Write-Host "npm publish complete." -ForegroundColor Green
  }
} finally {
  Pop-Location
}

<#
.SYNOPSIS
End-to-end Windows proof of pinned CLI bootstrap, warm-cache offline execution,
and fail-closed tamper rejection without Bun, Cargo, or global Loop on PATH.
#>
[CmdletBinding()]
param(
    [string]$Binary = 'target/debug/loop.exe'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$bootstrap = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'bootstrap-loop.ps1')).Path
if (!(Test-Path -LiteralPath $Binary -PathType Leaf)) {
    throw "CLI binary not found at '$Binary'. Build first with cargo build --locked -p loop-cli --bin loop."
}
$binaryFull = (Resolve-Path -LiteralPath $Binary).Path
$revision = (git rev-parse HEAD).Trim()
$metadata = cargo metadata --locked --no-deps --format-version 1 --manifest-path (Join-Path $PSScriptRoot '../Cargo.toml') | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Unable to read pinned workspace version.' }
$expectedVersion = ($metadata.packages | Where-Object name -eq 'loop-cli').version
if (!$expectedVersion) { throw 'Missing CLI package version.' }

$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('loop-pinned-bootstrap-proof-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $testRoot -Force | Out-Null

$oldPath = $env:Path
try {
    # 1. Create a real local-revision zip fixture with recorded SHA-256 digests.
    $fixtureDir = Join-Path $testRoot 'fixture'
    $stageDir = Join-Path $testRoot 'stage'
    New-Item -ItemType Directory -Path $fixtureDir, $stageDir -Force | Out-Null
    $stagedExe = Join-Path $stageDir 'loop.exe'
    Copy-Item -LiteralPath $binaryFull -Destination $stagedExe -Force
    $archivePath = Join-Path $fixtureDir 'loop-windows-x86_64.zip'
    Compress-Archive -LiteralPath $stagedExe -DestinationPath $archivePath -Force

    $binSha = 'sha256:' + (Get-FileHash -Algorithm SHA256 -LiteralPath $stagedExe).Hash.ToLowerInvariant()
    $arcSha = 'sha256:' + (Get-FileHash -Algorithm SHA256 -LiteralPath $archivePath).Hash.ToLowerInvariant()

    $pinPath = Join-Path $testRoot 'cli-pin.json'
    @{
        format        = 'loop-cli-pin-v1'
        version       = $expectedVersion
        platform      = 'windows-x86_64'
        revision      = $revision
        archiveFile   = 'loop-windows-x86_64.zip'
        binaryFile    = 'loop.exe'
        archiveSha256 = $arcSha
        binarySha256  = $binSha
        sourceUrl     = $null
    } | ConvertTo-Json | Set-Content -LiteralPath $pinPath -Encoding UTF8

    $cacheDir = Join-Path $testRoot 'cache'

    # 2. Strip PATH so neither Bun, Cargo, nor any installed `loop` is reachable.
    $env:Path = "$env:windir\System32;$env:windir;$env:windir\System32\WindowsPowerShell\v1.0"

    # Proof A: Clean bootstrap from pinned fixture into local cache.
    $bootstrapped = (& $bootstrap -PinFile $pinPath -CacheDir $cacheDir -FixtureDir $fixtureDir) | Select-Object -Last 1
    if (!(Test-Path -LiteralPath $bootstrapped -PathType Leaf)) {
        throw "Bootstrap did not produce cached CLI at '$bootstrapped'."
    }
    $verOut = & $bootstrapped --version
    if ($LASTEXITCODE -ne 0 -or $verOut -cne "loop $expectedVersion") {
        throw "Bootstrapped CLI --version failed: $verOut"
    }

    # Proof B: Warm-cache OFFLINE re-run succeeds after deleting fixture source!
    Remove-Item -LiteralPath $fixtureDir -Recurse -Force
    $offlineCli = (& $bootstrap -PinFile $pinPath -CacheDir $cacheDir -Offline) | Select-Object -Last 1
    if ($offlineCli -ne $bootstrapped) {
        throw "Offline cache returned different path: '$offlineCli' vs '$bootstrapped'."
    }

    # Proof C: Tampered CLI digest fails closed BEFORE execution!
    $tamperedPinPath = Join-Path $testRoot 'tampered-pin.json'
    @{
        format        = 'loop-cli-pin-v1'
        version       = $expectedVersion
        platform      = 'windows-x86_64'
        revision      = $revision
        archiveFile   = 'loop-windows-x86_64.zip'
        binaryFile    = 'loop.exe'
        archiveSha256 = $arcSha
        binarySha256  = 'sha256:0000000000000000000000000000000000000000000000000000000000000000'
        sourceUrl     = $null
    } | ConvertTo-Json | Set-Content -LiteralPath $tamperedPinPath -Encoding UTF8

    $tamperFailed = $false
    try {
        & $bootstrap -PinFile $tamperedPinPath -CacheDir $cacheDir -Offline | Out-Null
    } catch {
        if ($_.Exception.Message -match 'E_BOOTSTRAP_') {
            $tamperFailed = $true
        } else {
            throw
        }
    }
    if (!$tamperFailed) {
        throw 'Tampered pin unexpectedly succeeded!'
    }

    # Proof D: Tampered cached binary on disk fails closed BEFORE execution!
    [IO.File]::WriteAllText($bootstrapped, 'tampered-cli-bytes')
    $cacheTamperFailed = $false
    try {
        & $bootstrap -PinFile $pinPath -CacheDir $cacheDir -Offline | Out-Null
    } catch {
        if ($_.Exception.Message -match 'E_BOOTSTRAP_DIGEST_MISMATCH') {
            $cacheTamperFailed = $true
        } else {
            throw
        }
    }
    if (!$cacheTamperFailed) {
        throw 'Tampered cached binary unexpectedly succeeded!'
    }

    Write-Host "PASS: Pinned Windows bootstrap verified (revision=$revision, binarySha256=$binSha, warm-offline=ok, tamper-denial=ok)."
} finally {
    $env:Path = $oldPath
    if (Test-Path -LiteralPath $testRoot) {
        Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}

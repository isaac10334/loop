<#
.SYNOPSIS
Acquire and verify the repo-pinned `loop` CLI into a local content-addressed cache.

.DESCRIPTION
Pure PowerShell bootstrapper: requires no Bun, Cargo, or pre-installed `loop` CLI,
performs no global installation, and never mutates User or Machine PATH.
Verifies exact version, platform, and SHA-256 digest before placing the binary in
`<CacheDir>/cli/<version>/<binarySha256>/loop.exe`. Fails closed on any digest
mismatch, missing offline cache entry, or floating version pin.
#>
[CmdletBinding()]
param(
    [string]$PinFile = (Join-Path $PSScriptRoot 'cli-pin.json'),
    [string]$CacheDir = (Join-Path $env:LOCALAPPDATA 'Loop/cache'),
    [string]$FixtureDir = '',
    [switch]$Offline
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-FileSha256Tag {
    param([Parameter(Mandatory = $true)][string]$Path)
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
    return "sha256:$hash"
}

function Assert-ExactVersion {
    param([string]$Version)
    if ($Version -cnotmatch '\A[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?\z') {
        throw "E_BOOTSTRAP_INVALID_PIN: version must be an exact pin, got '$Version'."
    }
}

function Assert-Sha256Digest {
    param([string]$Label, [string]$Digest)
    if ([string]::IsNullOrWhiteSpace($Digest) -or $Digest -notmatch '^sha256:[a-f0-9]{64}$') {
        throw "E_BOOTSTRAP_INVALID_PIN: $Label must be a valid sha256:<64 hex> digest, got '$Digest'."
    }
}

if (!(Test-Path -LiteralPath $PinFile -PathType Leaf)) {
    throw "E_BOOTSTRAP_MISSING_PIN: pin file not found at '$PinFile'."
}

$pin = Get-Content -LiteralPath $PinFile -Raw | ConvertFrom-Json
if ($pin.format -ne 'loop-cli-pin-v1') {
    throw "E_BOOTSTRAP_INVALID_PIN: unsupported format '$($pin.format)'."
}
Assert-ExactVersion -Version $pin.version
Assert-Sha256Digest -Label 'binarySha256' -Digest $pin.binarySha256
Assert-Sha256Digest -Label 'archiveSha256' -Digest $pin.archiveSha256
if ($pin.platform -cne 'windows-x86_64' -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64' -or $env:OS -ne 'Windows_NT') {
    throw 'E_BOOTSTRAP_PLATFORM: this pin requires Windows x64.'
}
if ($pin.binaryFile -cne 'loop.exe' -or $pin.archiveFile -cnotmatch '\Aloop-[a-z0-9_-]+\.zip\z') {
    throw 'E_BOOTSTRAP_INVALID_PIN: expected a Loop archive name and loop.exe.'
}
if ($pin.sourceUrl -and $pin.sourceUrl -cne "https://github.com/isaac10334/loop/releases/download/v$($pin.version)/$($pin.archiveFile)") {
    throw 'E_BOOTSTRAP_INVALID_PIN: expected a versioned Loop GitHub release URL.'
}

$binHex = $pin.binarySha256.Substring(7)
$entryDir = Join-Path (Join-Path (Join-Path $CacheDir 'cli') $pin.version) $binHex
$binaryName = if ($pin.binaryFile) { [string]$pin.binaryFile } else { 'loop.exe' }
$cachedBinary = Join-Path $entryDir $binaryName

# 1. Check warm content-addressed cache first (always re-verify SHA-256).
if (Test-Path -LiteralPath $cachedBinary -PathType Leaf) {
    $actualCached = Get-FileSha256Tag -Path $cachedBinary
    if ($actualCached -ne $pin.binarySha256) {
        throw "E_BOOTSTRAP_DIGEST_MISMATCH: cached CLI binary tampered at '$cachedBinary': expected $($pin.binarySha256), got $actualCached."
    }
    Write-Output (Resolve-Path -LiteralPath $cachedBinary).Path
    exit 0
}

# 2. Offline mode fails closed if not in cache.
if ($Offline) {
    throw "E_BOOTSTRAP_OFFLINE_MISSING: pinned loop CLI $($pin.version) ($($pin.binarySha256)) is not in local cache '$entryDir' under -Offline mode."
}

# 3. Acquire from explicit local fixture directory or pinned HTTPS URL.
$staging = Join-Path ([IO.Path]::GetTempPath()) ('loop-bootstrap-stage-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $staging -Force | Out-Null
try {
    $acquiredBinary = $null

    if (![string]::IsNullOrWhiteSpace($FixtureDir)) {
        $archiveFile = if ($pin.archiveFile) { [string]$pin.archiveFile } else { 'loop-windows-x86_64.zip' }
        $fixtureArchive = Join-Path $FixtureDir $archiveFile
        $fixtureDirectBin = Join-Path $FixtureDir $binaryName

        if (Test-Path -LiteralPath $fixtureArchive -PathType Leaf) {
            if ($pin.archiveSha256) {
                $actualArchive = Get-FileSha256Tag -Path $fixtureArchive
                if ($actualArchive -ne $pin.archiveSha256) {
                    throw "E_BOOTSTRAP_DIGEST_MISMATCH: archive SHA-256 mismatch for '$fixtureArchive': expected $($pin.archiveSha256), got $actualArchive."
                }
            }
            $extractDir = Join-Path $staging 'extract'
            Expand-Archive -LiteralPath $fixtureArchive -DestinationPath $extractDir -Force
            $acquiredBinary = Join-Path $extractDir $binaryName
        } elseif (Test-Path -LiteralPath $fixtureDirectBin -PathType Leaf) {
            $acquiredBinary = $fixtureDirectBin
        } else {
            throw "E_BOOTSTRAP_SOURCE_MISSING: neither '$fixtureArchive' nor '$fixtureDirectBin' found in fixture dir '$FixtureDir'."
        }
    } elseif (![string]::IsNullOrWhiteSpace([string]$pin.sourceUrl)) {
        $downloadPath = Join-Path $staging 'download.zip'
        Invoke-WebRequest -Uri $pin.sourceUrl -OutFile $downloadPath -UseBasicParsing
        if ($pin.archiveSha256) {
            $actualArchive = Get-FileSha256Tag -Path $downloadPath
            if ($actualArchive -ne $pin.archiveSha256) {
                throw "E_BOOTSTRAP_DIGEST_MISMATCH: downloaded archive SHA-256 mismatch: expected $($pin.archiveSha256), got $actualArchive."
            }
        }
        $extractDir = Join-Path $staging 'extract'
        Expand-Archive -LiteralPath $downloadPath -DestinationPath $extractDir -Force
        $acquiredBinary = Join-Path $extractDir $binaryName
    } else {
        throw "E_BOOTSTRAP_NO_SOURCE: pin file specifies no sourceUrl and no -FixtureDir was provided."
    }

    if (!(Test-Path -LiteralPath $acquiredBinary -PathType Leaf)) {
        throw "E_BOOTSTRAP_BINARY_MISSING: expected '$binaryName' inside acquired artifact."
    }

    # Verify exact binary SHA-256 BEFORE placing into local content-addressed cache.
    $actualBin = Get-FileSha256Tag -Path $acquiredBinary
    if ($actualBin -ne $pin.binarySha256) {
        throw "E_BOOTSTRAP_DIGEST_MISMATCH: CLI binary SHA-256 mismatch: expected $($pin.binarySha256), got $actualBin."
    }

    New-Item -ItemType Directory -Path $entryDir -Force | Out-Null
    # Publish complete bytes only. A concurrent installer may win the race;
    # verify its result below rather than replacing an existing executable.
    $pending = Join-Path $entryDir ([Guid]::NewGuid().ToString('N') + '.partial')
    try {
        Copy-Item -LiteralPath $acquiredBinary -Destination $pending
        if ((Get-FileSha256Tag $pending) -ne $pin.binarySha256) {
            throw 'E_BOOTSTRAP_DIGEST_MISMATCH: binary changed during transfer.'
        }
        try { [IO.File]::Move((Resolve-Path -LiteralPath $pending).Path, $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($cachedBinary)) }
        catch [IO.IOException] { if (!(Test-Path -LiteralPath $cachedBinary -PathType Leaf)) { throw } }
    } finally {
        if (Test-Path -LiteralPath $pending -PathType Leaf) { Remove-Item -LiteralPath $pending }
    }

    # Final verification of cached file before returning path.
    $finalSha = Get-FileSha256Tag -Path $cachedBinary
    if ($finalSha -ne $pin.binarySha256) {
        throw "E_BOOTSTRAP_DIGEST_MISMATCH: post-copy verification failed for '$cachedBinary'."
    }

    Write-Output (Resolve-Path -LiteralPath $cachedBinary).Path
} finally {
    if (Test-Path -LiteralPath $staging) {
        Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
    }
}

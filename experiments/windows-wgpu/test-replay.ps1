#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $ReplayBinary,
    [Parameter(Mandatory)][string] $NativeBinary
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$ReplayBinary = (Resolve-Path -LiteralPath $ReplayBinary).Path
$NativeBinary = (Resolve-Path -LiteralPath $NativeBinary).Path
$fixtures = Join-Path $PSScriptRoot 'fixtures'
$brush = Join-Path $fixtures 'brush.json'
$fullTrace = Join-Path $fixtures 'trace.json'
$prefixTrace = Join-Path $fixtures 'trace-prefix.json'
$suffixTrace = Join-Path $fixtures 'trace-suffix.json'
$brushHash = (Get-FileHash -LiteralPath $brush -Algorithm SHA256).Hash.ToLowerInvariant()
$traceHash = (Get-FileHash -LiteralPath $fullTrace -Algorithm SHA256).Hash.ToLowerInvariant()
$runDir = Join-Path ([System.IO.Path]::GetTempPath()) ("loop-replay-" + [guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Path $runDir)
Write-Host "Receipts and checkpoint: $runDir"

function Invoke-Recorded {
    param([string] $Name, [string] $Binary, [string[]] $Arguments, [bool] $ExpectSuccess, [string] $FailureText)
    $output = @(& $Binary @Arguments 2>&1 | ForEach-Object { "$_" })
    $code = $LASTEXITCODE
    $output | Set-Content -LiteralPath (Join-Path $runDir "$Name.txt") -Encoding utf8
    if (($code -eq 0) -ne $ExpectSuccess) {
        throw "$Name exited $code (expected $(if ($ExpectSuccess) { 'success' } else { 'failure' })). See $runDir\$Name.txt"
    }
    if (!$ExpectSuccess -and ($output -join "`n") -notlike "*$FailureText*") {
        throw "$Name did not report the expected denial: $FailureText"
    }
    return ,$output
}

function Get-Receipt {
    param([string[]] $Lines, [string] $Name, [switch] $Native)
    $receipts = @($Lines | ForEach-Object {
        try { $value = $_ | ConvertFrom-Json -ErrorAction Stop } catch { return }
        if ($null -ne $value.scene -and (!$Native -or $value.kind -ceq 'nativeReplay')) { $value }
    })
    if ($receipts.Count -ne 1) { throw "$Name expected one receipt, found $($receipts.Count)" }
    return $receipts[0]
}

function Assert-Scene {
    param($Actual, $Expected, [string] $Name)
    if ($Actual.scene.phaseMilli -cne $Expected.scene.phaseMilli -or
        $Actual.scene.paused -cne $Expected.scene.paused) { throw "$Name scene mismatch" }
}

$base = @('--scope', 'replay-test', '--brush', $brush, '--brush-sha256', $brushHash)
$checkpoint = Join-Path $runDir 'checkpoint.json'
$deniedSave = Join-Path $runDir 'denied.json'
$native = Get-Receipt (Invoke-Recorded 'native' $NativeBinary @('--smoke') $true) 'native' -Native
$full = Get-Receipt (Invoke-Recorded 'full' $ReplayBinary ($base + @('--trace', $fullTrace)) $true) 'full'
if ($native.scene.phaseMilli -cne 46 -or $native.scene.paused -cne $false -or
    $native.brushSha256 -cne $brushHash -or $native.traceSha256 -cne $traceHash -or
    $full.brushSha256 -cne $brushHash -or $full.traceSha256 -cne $traceHash) {
    throw 'Native or full replay receipt does not match fixture expectations'
}
Assert-Scene $full $native 'full versus native'
$prefix = Get-Receipt (Invoke-Recorded 'prefix' $ReplayBinary ($base + @('--trace', $prefixTrace, '--save', $checkpoint)) $true) 'prefix'
$checkpointHash = (Get-FileHash -LiteralPath $checkpoint -Algorithm SHA256).Hash.ToLowerInvariant()
if ($prefix.savedSha256 -cne $checkpointHash -or $prefix.scene.phaseMilli -ne 30 -or !$prefix.scene.paused) {
    throw 'Prefix did not save the expected paused checkpoint'
}
$suffix = Get-Receipt (Invoke-Recorded 'suffix' $ReplayBinary ($base + @('--trace', $suffixTrace, '--restore', $checkpoint)) $true) 'suffix'
if ($suffix.restoredSha256 -cne $checkpointHash -or $suffix.brushSha256 -cne $brushHash) { throw 'Restored checkpoint digest mismatch' }
Assert-Scene $suffix $full 'prefix plus suffix versus full'
$freshArgs = @('--scope', 'independent', '--brush', $brush, '--brush-sha256', $brushHash, '--trace', $fullTrace)
$fresh = Get-Receipt (Invoke-Recorded 'fresh' $ReplayBinary $freshArgs $true) 'fresh'
Assert-Scene $fresh $full 'fresh scope versus full'
if ($fresh.brushSha256 -cne $brushHash -or $fresh.traceSha256 -cne $traceHash) { throw 'Fresh scope fixture digest mismatch' }

[void](Invoke-Recorded 'wrong-scope' $ReplayBinary (@('--scope', 'wrong', '--brush', $brush, '--brush-sha256', $brushHash, '--trace', $suffixTrace, '--restore', $checkpoint, '--save', $deniedSave)) $false 'checkpoint scope mismatch')
if ((Test-Path -LiteralPath $deniedSave) -or (Get-FileHash -LiteralPath $checkpoint -Algorithm SHA256).Hash.ToLowerInvariant() -cne $checkpointHash) { throw 'Wrong scope mutated checkpoint or created output' }
$wrongHash = if ($brushHash[0] -ceq '0') { '1' + $brushHash.Substring(1) } else { '0' + $brushHash.Substring(1) }
[void](Invoke-Recorded 'wrong-brush' $ReplayBinary (@('--scope', 'replay-test', '--brush', $brush, '--brush-sha256', $wrongHash, '--trace', $suffixTrace, '--restore', $checkpoint, '--save', $deniedSave)) $false 'brush SHA-256 mismatch')
if ((Test-Path -LiteralPath $deniedSave) -or (Get-FileHash -LiteralPath $checkpoint -Algorithm SHA256).Hash.ToLowerInvariant() -cne $checkpointHash) { throw 'Wrong brush digest mutated checkpoint or created output' }
[void](Invoke-Recorded 'existing-checkpoint' $ReplayBinary ($base + @('--trace', $fullTrace, '--save', $checkpoint)) $false 'existing paths are never replaced')
if ((Get-FileHash -LiteralPath $checkpoint -Algorithm SHA256).Hash.ToLowerInvariant() -cne $checkpointHash) { throw 'Existing checkpoint was modified' }
Write-Host 'Replay checks passed.'

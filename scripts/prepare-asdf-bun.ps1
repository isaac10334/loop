#requires -Version 7.2
<#
.SYNOPSIS
Run only the reviewed asdf-bun install hook against a pinned Windows ZIP.
.DESCRIPTION
Requires explicit operator approval for source downloads and script execution.
The upstream download hook does not support Windows. The caller owns the empty
private root and its cleanup. Git for Windows and its utilities run as the user.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Root,
    [Parameter(Mandatory)][string]$Archive,
    [Parameter(Mandatory)][string]$Bash
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-FilePin([string]$Path, [string]$Expected) {
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash -ne $Expected) {
        throw "E_TOOLCHAIN_DIGEST_MISMATCH: $Path"
    }
}

if (!$IsWindows -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
    throw 'The pinned asdf-bun proof requires Windows x64.'
}
foreach ($path in $Root, $Archive, $Bash) {
    if (![IO.Path]::IsPathFullyQualified($path)) { throw "Expected absolute path: $path" }
}
$directory = Get-Item -LiteralPath $Root -Force
if (!$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    (Get-ChildItem -LiteralPath $Root -Force | Select-Object -First 1)) {
    throw 'Expected an empty private directory for the asdf-bun proof.'
}
$Root = $directory.FullName
$Bash = [IO.Path]::GetFullPath($Bash)
$gitRoot = Split-Path (Split-Path $Bash)
if ($Bash -ne (Join-Path $gitRoot 'bin\bash.exe')) {
    throw 'Expected Git for Windows bin\bash.exe.'
}
Assert-FilePin $Bash 'dd68c7036e00f8c5810583a9a65fb4a934f8eda11dc8715f20daeb3e9bdb8ae5'
Assert-FilePin (Join-Path $gitRoot 'usr\bin\bash.exe') 'fc362aae1f217d34d02237d99527839dd6cf85b37c7a0277109400bfa0faa594'
Assert-FilePin $Archive '0a0620930b6675d7ba440e81f4e0e00d3cfbe096c4b140d3fff02205e9e18922'
$binaryPin = '0187f68d843f825a72ada4a7eca60db896ed753759a7f8252edcd31ac1bf1b9c'
foreach ($name in 'bin', 'lib', 'download', 'home', 'tmp') {
    [void][IO.Directory]::CreateDirectory((Join-Path $Root $name))
}
# The hook expects a file named bun, without the Windows suffix.
$payload = Join-Path $Root 'download/bun'
$zip = [IO.Compression.ZipFile]::OpenRead($Archive)
try {
    $entries = @($zip.Entries | Where-Object Name -CEQ 'bun.exe')
    if ($entries.Count -ne 1) { throw 'Expected one bun.exe in the reviewed ZIP.' }
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], $payload)
} finally {
    $zip.Dispose()
}
Assert-FilePin $payload $binaryPin

$revision = '804d9603c473ea616fa078f851fa8380246e2c7a'
$hooks = @{
    'bin/install' = 'c682d025addacc7061daa4b27431593cd60dfc87e538a06f9ca8594510fdc65a'
    'lib/semver.bash' = 'c382c91f8c7f52e8ec9990f6f75d50013b1755ca54fd451dbcdb06b3f614c970'
    'lib/utils.bash' = '7208120dcf24d4ecb08593568baaf81c187e8d24eaa0d6b156a2cefdf26d5fa0'
}
foreach ($file in $hooks.Keys) {
    $dest = Join-Path $Root $file
    Invoke-WebRequest "https://raw.githubusercontent.com/cometkim/asdf-bun/$revision/$file" -OutFile $dest -MaximumRedirection 0
    Assert-FilePin $dest $hooks[$file]
}

# Relative ASDF paths avoid MSYS conversion of Windows paths with spaces.
$start = [Diagnostics.ProcessStartInfo]::new($Bash)
$start.UseShellExecute = $false
$start.WorkingDirectory = $Root
$start.RedirectStandardOutput = $true
$start.Environment.Clear()
$start.Environment['SystemRoot'] = $env:SystemRoot
$start.Environment['PATH'] = Join-Path $gitRoot 'usr\bin'
$start.Environment['HOME'] = Join-Path $Root 'home'
$start.Environment['USERPROFILE'] = Join-Path $Root 'home'
$start.Environment['TMP'] = $start.Environment['TEMP'] = Join-Path $Root 'tmp'
$start.Environment['ASDF_INSTALL_TYPE'] = 'version'
$start.Environment['ASDF_INSTALL_VERSION'] = '1.3.14'
$start.Environment['ASDF_DOWNLOAD_PATH'] = './download'
$start.Environment['ASDF_INSTALL_PATH'] = './install'
foreach ($arg in '--noprofile', '--norc', './bin/install') { $start.ArgumentList.Add($arg) }
$process = [Diagnostics.Process]::Start($start)
try {
    Write-Verbose ($process.StandardOutput.ReadToEnd())
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { throw "asdf-bun install failed with exit $($process.ExitCode)." }
} finally {
    $process.Dispose()
}

$binary = Join-Path $Root 'install/bin/bun.exe'
# MSYS cp may have already supplied the .exe suffix for the PE file.
if (![IO.File]::Exists($binary)) { [IO.File]::Move((Join-Path $Root 'install/bin/bun'), $binary) }
Assert-FilePin $binary $binaryPin
return $binary

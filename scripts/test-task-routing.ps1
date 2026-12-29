#Requires -Version 7.0
# Record actual non-TTY behavior, including failures, outside any checkout.
param([Parameter(Mandatory)][string]$Binary, [Parameter(Mandatory)][string]$OutDir)
$ErrorActionPreference = 'Stop'
$exe = (Resolve-Path -LiteralPath $Binary).Path
$dir = (New-Item -ItemType Directory -Path $OutDir).FullName
$root = Join-Path $dir 'sample'
$previousOffline = $env:CARGO_NET_OFFLINE
$previousAutoInstall = $env:RUSTUP_AUTO_INSTALL
$previousHostSource = $env:LOOP_HOST_SOURCE
$previousTarget = $env:CARGO_TARGET_DIR
try {
    $env:CARGO_NET_OFFLINE = 'true'
    $env:RUSTUP_AUTO_INSTALL = '0'
    $env:LOOP_HOST_SOURCE = $null
    & $exe create $root --template component --language rust --yes
    if ($LASTEXITCODE) { throw 'Cannot create TOML fixture' }
    $env:CARGO_TARGET_DIR = Join-Path $dir 'build cache'
    $hash = (Get-FileHash -LiteralPath $exe).Hash
    foreach ($line in @('', '--help', 'help', 'inspect', 'dev', 'build', 'run --headless')) {
        $info = [Diagnostics.ProcessStartInfo]::new($exe)
        $info.WorkingDirectory = $root
        $info.RedirectStandardInput = $info.RedirectStandardOutput = $info.RedirectStandardError = $true
        if ($line) { foreach ($arg in $line.Split(' ')) { $info.ArgumentList.Add($arg) } }
        $p = [Diagnostics.Process]::Start($info)
        try {
            $p.StandardInput.Close()
            $stdout = $p.StandardOutput.ReadToEndAsync(); $stderr = $p.StandardError.ReadToEndAsync()
            if (!$p.WaitForExit(180000)) { $p.Kill($true); $p.WaitForExit() }
            $record = [ordered]@{ binary=$exe; sha256=$hash; command=$line; exit=$p.ExitCode; stdout=$stdout.Result; stderr=$stderr.Result }
            $record | ConvertTo-Json -Compress | Add-Content -LiteralPath (Join-Path $dir 'transcript.jsonl')
            '{0,-18} {1,3} {2}' -f $line,$p.ExitCode,(($record.stdout + $record.stderr) -split '\r?\n')[0]
        } finally { $p.Dispose() }
    }
} finally {
    $env:CARGO_NET_OFFLINE = $previousOffline
    $env:RUSTUP_AUTO_INSTALL = $previousAutoInstall
    $env:LOOP_HOST_SOURCE = $previousHostSource
    $env:CARGO_TARGET_DIR = $previousTarget
}

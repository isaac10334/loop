#requires -Version 7.2
param([string]$Cache = "$PSScriptRoot/target/tools")
$ErrorActionPreference = 'Stop'
$Cache = [IO.Path]::GetFullPath($Cache, $PWD.Path)
$pins = Get-Content "$PSScriptRoot/pins.json" -Raw | ConvertFrom-Json -AsHashtable
$previousHome = $env:MOON_HOME
function Assert-Pin($file, $hash) {
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $hash) {
        throw "Unexpected SHA256: $file"
    }
}
function Invoke-Checked($exe) {
    & $exe @args
    if ($LASTEXITCODE -ne 0) { throw "$exe failed ($LASTEXITCODE)" }
}
try {
    $env:MOON_HOME = Join-Path $Cache 'moon'
    New-Item -ItemType Directory $Cache | Out-Null
    foreach ($id in 'moon','core','bindings','tools') {
        $pin = $pins.archives[$id]
        $zip = "$Cache/$id.zip"
        Invoke-WebRequest $pin.url -OutFile $zip
        Assert-Pin $zip $pin.sha256
        $dest = switch ($id) { moon { $env:MOON_HOME } core { "$env:MOON_HOME/lib" } default { $Cache } }
        New-Item -ItemType Directory $dest -Force | Out-Null
        Invoke-Checked tar.exe -xf $zip -C $dest
    }
    foreach ($file in $pins.executables.Keys) { Assert-Pin "$Cache/$file" $pins.executables[$file] }
    Invoke-Checked "$env:MOON_HOME/bin/moon.exe" -C "$env:MOON_HOME/lib/core" bundle --warn-list -a --target wasm
} finally {
    $env:MOON_HOME = $previousHome
}

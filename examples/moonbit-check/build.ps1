#requires -Version 7.2
# Windows x64. Use -Fetch once with a fresh, trusted private cache; later runs are offline.
param(
    [switch]$Fetch,
    [string]$Cache = "$PSScriptRoot/target/tools",
    [string]$Loop = (Get-Command loop.exe -CommandType Application).Source
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false # broken guest must exit 1
$Cache = [IO.Path]::GetFullPath($Cache, $PWD.Path)
$Loop = (Resolve-Path -LiteralPath $Loop).Path
$previousHome = $env:MOON_HOME
Push-Location $PSScriptRoot

function Assert-Pin($file, $hash) {
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $hash) {
        throw "Unexpected SHA256: $file"
    }
}
function Invoke-Checked($exe) {
    & $exe @args
    if ($LASTEXITCODE -ne 0) { throw "$exe failed ($LASTEXITCODE)" }
}
function Stage($label, [scriptblock]$action) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    & $action | Out-Host
    $row[$label] = [math]::Round($timer.Elapsed.TotalMilliseconds, 2)
}
function Test-Guest($name) {
    $raw = & $Loop oracle "target/$name.wasm" --project . --cases cases.json --json 2> "target/$name.stderr"
    $code = $LASTEXITCODE
    $raw | Set-Content "target/$name.json"
    $receipt = ($raw | ConvertFrom-Json).receipt
    $broken = $name -eq 'broken'
    if ($code -ne [int]$broken -or $receipt.passed -ne (!$broken) -or
        $receipt.cases.Count -ne 4 -or ($receipt.cases | Where-Object { $_.passed -ne (!$broken) }) -or
        ($broken -and !(Select-String 'E_WIT_MISMATCH' "target/$name.stderr" -Quiet))) {
        throw "Unexpected oracle result for $name (exit $code); see target/$name.json and target/$name.stderr"
    }
    if ($name -ne 'reference' -and ($receipt.casesSha256 -ne $reference.casesSha256 -or
        $receipt.source.witSha256 -ne $reference.source.witSha256)) { throw 'Oracle inputs differ' }
}

try {
    $pins = Get-Content pins.json -Raw | ConvertFrom-Json -AsHashtable
    Assert-Pin $Loop $pins.loop030WindowsX64
    $env:MOON_HOME = Join-Path $Cache 'moon'
    $moon = "$env:MOON_HOME/bin/moon.exe"
    $bind = "$Cache/wit-bindgen-0.64.1-x86_64-windows/wit-bindgen.exe"
    $wasm = "$Cache/wasm-tools-1.263.0-x86_64-windows/wasm-tools.exe"
    if ($Fetch) {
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
    }
    foreach ($file in $pins.executables.Keys) { Assert-Pin "$Cache/$file" $pins.executables[$file] }
    if ($Fetch) { Invoke-Checked $moon -C "$env:MOON_HOME/lib/core" bundle --warn-list -a --target wasm }
    Invoke-Checked $moon version --all
    Invoke-Checked $bind --version
    Invoke-Checked $wasm --version
    Invoke-Checked $Loop --version

    # Separate generated project per run: no stale bindings or prior project build cache.
    $project = "target/build-$([guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory $project | Out-Null
    $core = "$project/_build/wasm/release/build/gen/gen.wasm"
    $impl = "$project/gen/world/validator/check.mbt"
    $wit = 'component/wit/contract.wit'
    $results = foreach ($name in 'reference','good','warm','broken') {
        $row = [ordered]@{ guest = $name; generate = 0; compile = 0; embed = 0; component = 0 }
        if ($name -eq 'reference') {
            Stage component { Invoke-Checked $wasm parse reference.wat -o target/reference.wasm }
        } else {
            if ($name -eq 'good') {
                Stage generate { Invoke-Checked $bind moonbit $wit --out-dir $project; Copy-Item check.mbt $impl }
            } elseif ($name -eq 'broken') {
                # One real edit in the generated workspace; never change the original or cases.
                (Get-Content check.mbt -Raw).Replace('count + 1U','count + 2U') | Set-Content $impl -NoNewline
            }
            Stage compile { Invoke-Checked $moon -C $project build --target wasm --release }
            Stage embed { Invoke-Checked $wasm component embed $wit $core --encoding utf16 -o "target/$name.core.wasm" }
            Stage component { Invoke-Checked $wasm component new "target/$name.core.wasm" -o "target/$name.wasm" }
            $row.coreBytes = (Get-Item $core).Length
            $row.embeddedBytes = (Get-Item "target/$name.core.wasm").Length
        }
        Stage inspect {
            if ($name -ne 'reference') {
                Invoke-Checked $wasm validate --features=-gc $core
                $abi = Invoke-Checked $wasm print $core | Select-String '\((import|export) '
                $abi.Line | Set-Content "target/$name.abi.txt"
                if ($abi -match '\(import ') { throw 'Unexpected core imports' }
            }
            Invoke-Checked $wasm validate --features=-gc "target/$name.wasm"
            $world = Invoke-Checked $wasm component wit "target/$name.wasm"
            $world | Set-Content "target/$name.wit"
            if ($world -match '\bimport\b' -or ($world -match '\bexport\b').Count -ne 1 -or
                !($world -match 'export check: func\(count: u32\) -> u32;')) { throw 'Unexpected world' }
        }
        Stage oracle { Test-Guest $name }
        $receipt = (Get-Content "target/$name.json" -Raw | ConvertFrom-Json).receipt
        if ($name -eq 'reference') { $reference = $receipt }
        if ($name -eq 'good') { $good = $receipt.source.componentSha256 }
        if ($name -eq 'warm' -and $good -ne $receipt.source.componentSha256) { throw 'Warm build changed' }
        $row.componentBytes = (Get-Item "target/$name.wasm").Length
        [pscustomobject]$row
    }
    $results | ConvertTo-Json | Set-Content target/timings-ms.json
    $results | Format-Table guest,generate,compile,embed,component,inspect,oracle,componentBytes
} finally {
    Pop-Location
    $env:MOON_HOME = $previousHome
}

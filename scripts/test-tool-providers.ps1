#requires -Version 7.2
# Operator-only live proof. Review all pins and obtain scoped approval first.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Binary,
    [Parameter(Mandatory)][string]$Proto,
    [Parameter(Mandatory)][string]$Plugin,
    [Parameter(Mandatory)][string]$Bun,
    [Parameter(Mandatory)][string]$GitRoot,
    [switch]$AllowAcquisition
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if (!$AllowAcquisition -or !$IsWindows -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
    throw 'Requires Windows x64 and explicit -AllowAcquisition (network, Wasm and shell scripts).'
}
$Binary = (Get-Item -LiteralPath $Binary).FullName
$Proto = (Get-Item -LiteralPath $Proto).FullName
$Plugin = (Get-Item -LiteralPath $Plugin).FullName
$Bun = (Get-Item -LiteralPath $Bun).FullName
$GitRoot = (Get-Item -LiteralPath $GitRoot).FullName
$git = Join-Path $GitRoot 'bin/git.exe'
$gitPin = 'fec691d80fccc35fcc309fbc9f720536c1d795b8a562ec169f28c9923da9600f'
$protoPin = '72db780c3f5e05a9910ab7a5adc840e131f49003b347503472a445d81dc05ce1'
$pluginPin = '39b9861a89fb2ee94ef98d756e11065d30eee4f0086bf6fd8938df48406ee660'
$bunPin = '0187f68d843f825a72ada4a7eca60db896ed753759a7f8252edcd31ac1bf1b9c'
$zipPin = '0a0620930b6675d7ba440e81f4e0e00d3cfbe096c4b140d3fff02205e9e18922'

function Assert-Pin($File, $Digest) {
    if ((Get-FileHash -LiteralPath $File).Hash -ne $Digest) { throw "Pin mismatch for $File" }
}

function Invoke-Task([bool]$Offline, [string]$Denial) {
    $options = @(if ($Offline) { '--offline' })
    $output = & $Binary toolchain check --manifest $manifest --cache-dir $cache --json @provider @options --run-tool bun -- task.js 2>&1
    if ($Denial) {
        if (!$LASTEXITCODE -or "$output" -notmatch $Denial) { throw "Expected $Denial, got $output" }
        return
    }
    if ($LASTEXITCODE) { throw "$output" }
    $receipt = $output | ConvertFrom-Json
    if ($receipt.result.stdout.Trim() -cne "$route 1.3.14 42" -or $receipt.leases[0].cacheHit -ne $Offline) {
        throw "Unexpected task receipt $output"
    }
    $receipt.leases[0].location
}

Assert-Pin $git $gitPin
Assert-Pin "$GitRoot/bin/bash.exe" 'dd68c7036e00f8c5810583a9a65fb4a934f8eda11dc8715f20daeb3e9bdb8ae5'
Assert-Pin "$GitRoot/usr/bin/bash.exe" 'fc362aae1f217d34d02237d99527839dd6cf85b37c7a0277109400bfa0faa594'
Assert-Pin $Proto $protoPin
Assert-Pin $Plugin $pluginPin
Assert-Pin $Bun $bunPin
$parent = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../target/tool-proof'))
$run = (New-Item -ItemType Directory -Path (Join-Path $parent ([guid]::NewGuid().ToString('N')))).FullName
try {
    $priorTemp = $env:TEMP
    $priorTmp = $env:TMP
    $env:TEMP = $env:TMP = $run
    foreach ($route in 'local','asdf','proto') {
        $project = (New-Item -ItemType Directory -Path (Join-Path $run $route)).FullName
        Push-Location -LiteralPath $project
        try {
            $cache = Join-Path $project 'cache'
            $manifest = Join-Path $project 'tools.json'
            $fixture = Join-Path $project 'sources'
            $pin = @{
                toolId='bun'; version='1.3.14'; platform='windows-x86_64'
                providerId='local-fixture'; binarySha256="sha256:$bunPin"; archiveSha256="sha256:$bunPin"
            }
            $tools = @{ format='loop-toolchain-manifest-v1'; tools=@{ bun=$pin } }
            $provider = @('--fixture-dir',$fixture)
            if ($route -eq 'proto') {
                $pin.providerId = 'proto'
                $provider = @('--proto-bin',$Proto,'--proto-sha256',"sha256:$protoPin",'--git-bin',$git,'--git-sha256',"sha256:$gitPin")
            } elseif ($route -eq 'asdf') {
                $pin.archiveSha256 = "sha256:$zipPin"
                $pin.sourceUri = 'https://github.com/cometkim/asdf-bun/tree/804d9603c473ea616fa078f851fa8380246e2c7a'
            }
            Set-Content input.txt $route
            Set-Content task.js 'console.log((await Bun.file("input.txt").text()).trim(), Bun.version, 6 * 7)'
            $pin.platform = 'linux-x86_64'
            $tools | ConvertTo-Json -Depth 4 | Set-Content $manifest
            Invoke-Task $false 'E_TOOLCHAIN_INVALID_PIN'
            $pin.platform = 'windows-x86_64'
            $tools | ConvertTo-Json -Depth 4 | Set-Content $manifest
            Invoke-Task $false 'E_TOOLCHAIN_UNAPPROVED'
            & $Binary toolchain approve --tool bun --manifest $manifest --cache-dir $cache --json | Out-Null
            if ($LASTEXITCODE) { throw "Approval failed for $route" }
            Invoke-Task $true 'E_TOOLCHAIN_OFFLINE_MISSING'

            if ($route -eq 'proto') {
                $store = (New-Item -ItemType Directory -Path "$cache/toolchains/proto-home").FullName
                Copy-Item -LiteralPath $Plugin -Destination "$store/bun.wasm"
                Assert-Pin "$store/bun.wasm" $pluginPin
                Set-Content "$store/.prototools" @('[plugins.tools]', 'bun = "file://./bun.wasm"')
            } else {
                $package = (New-Item -ItemType Directory -Path "$fixture/bun-1.3.14-windows-x86_64").FullName
                if ($route -eq 'asdf') {
                    $hook = (New-Item -ItemType Directory -Path "$project/hook").FullName
                    Invoke-WebRequest 'https://github.com/oven-sh/bun/releases/download/bun-v1.3.14/bun-windows-x64.zip' -OutFile "$package/archive.bin"
                    $installed = & "$PSScriptRoot/prepare-asdf-bun.ps1" -Root $hook -Archive "$package/archive.bin" -Bash "$GitRoot/bin/bash.exe"
                    Copy-Item -LiteralPath $installed -Destination "$package/bun.exe"
                } else {
                    Copy-Item -LiteralPath $Bun -Destination "$package/bun.exe"
                    Copy-Item -LiteralPath $Bun -Destination "$package/archive.bin"
                }
            }
            $leased = Invoke-Task $false
            $online = $provider
            # Make acquisition impossible while the CLI runs from its verified cache.
            $provider = if ($route -eq 'proto') { @('--proto-bin',"$project/missing.exe",'--proto-sha256',"sha256:$protoPin") }
                        else { @('--fixture-dir',"$project/missing") }
            Invoke-Task $true | Out-Null
            $failed = & $Binary toolchain check --manifest $manifest --cache-dir $cache --offline @provider --run-tool bun -- -e 'process.exit(7)' 2>&1
            if (!$LASTEXITCODE -or "$failed" -notmatch 'tool exited with code 7') { throw 'Tool failure was ignored' }
            $entry = Split-Path ([IO.Path]::GetFullPath($leased))
            if ((Split-Path $entry) -ne "$cache\toolchains\cas" -or (Split-Path $entry -Leaf) -cnotmatch '^[0-9a-f]{64}$') {
                throw 'Unexpected lease path'
            }
            Set-Content -LiteralPath $leased -Value 'corrupt'
            Invoke-Task $true 'E_TOOLCHAIN_DIGEST_MISMATCH'
            $provider = $online
            Invoke-Task $false 'E_TOOLCHAIN_DIGEST_MISMATCH'
            # Operator repair: quarantine exactly the failed entry before reacquiring.
            Move-Item -LiteralPath $entry -Destination "$project/quarantine"
            Invoke-Task $true 'E_TOOLCHAIN_OFFLINE_MISSING'
            Invoke-Task $false | Out-Null
            Invoke-Task $true | Out-Null
            Write-Output "$route passed cold, offline, platform, approval, missing, tamper and repair"
        } finally { Pop-Location }
    }
} finally {
    $env:TEMP = $priorTemp
    $env:TMP = $priorTmp
    if ((Split-Path $run) -eq $parent) { Remove-Item -LiteralPath $run -Recurse -Force }
}

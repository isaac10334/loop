#requires -Version 7.4
# Run in a dedicated pwsh process. Never install or replace a user's CLI.
[CmdletBinding()]
param([switch]$AllowAcquisition, [string]$Scratch = [IO.Path]::GetTempPath())
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (!$AllowAcquisition -or !$IsWindows) { throw 'Review the downloads and trusted scripts before passing -AllowAcquisition on Windows x64.' }
. "$PSScriptRoot/prepare-self-build.ps1"
Import-Module "$PSScriptRoot/repo-dag.psm1" -Force
$repo = Split-Path $PSScriptRoot
$root = (New-Item -ItemType Directory -Path (Join-Path $Scratch "sb-$([guid]::NewGuid().ToString('N'))")).FullName
$src = Join-Path $root src
$target = Join-Path $root target
$cache = Join-Path $root cache
$fixtures = Join-Path $root fixtures
$manifest = Join-Path $root tools.json
$binary = Join-Path $target 'debug/loop.exe'

function Assert-Failure($Exe, $Options, $Pattern) {
    $PSNativeCommandUseErrorActionPreference = $false
    $message = & $Exe @Options 2>&1 | Out-String
    if (!$LASTEXITCODE -or $message -notmatch $Pattern) { throw "Expected $Pattern, got $message" }
    Write-Host "Rejected as expected ($Pattern)"
}

function Get-Inventory {
    $files = Get-ChildItem -File -Recurse -Force -LiteralPath crates,packages/workspace,Cargo.toml,Cargo.lock,package.json,rust-toolchain.toml,.cargo/config.toml
    foreach ($file in $files | Sort-Object FullName) {
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected linked input' }
        "$(Get-RepoPin $file.FullName) $([IO.Path]::GetRelativePath($src,$file.FullName))"
    }
}

function Get-UnrelatedLibrary {
    $libs = Get-ChildItem "$target/debug/deps" -Filter 'libanyhow-*.rlib' | Sort-Object Name
    if (!$libs) { throw 'Missing unrelated dependency' }
    foreach ($lib in $libs) { "$($lib.Name) $($lib.LastWriteTimeUtc.Ticks) $(Get-RepoPin $lib.FullName)" }
}

function Invoke-BuildGraph($Exe, [switch]$Legacy) {
    $options = if ($Legacy) { $legacyArgs } else { $candidateArgs }
    $verify = @('--plan',"$root/plan.json",'--receipt',"$root/receipt.json",'--workspace',$src,'--json')
    if ($Legacy) {
        $inventory = Get-Inventory
        @{attempt=[guid]::NewGuid(); files=$inventory} | ConvertTo-Json | Set-Content loop-attempt.json
        $marker = Get-RepoPin loop-attempt.json
    } else {
        $preview = & $Exe plan @options --inputs | ConvertFrom-Json
        $options += @('--expect-inputs',$preview.inputsDigest)
        $verify += '--current-inputs'
    }
    $receipt = & $Exe dag run @options @runArgs --plan-out "$root/plan.json" --receipt-out "$root/receipt.json" | ConvertFrom-Json
    $checked = & $Exe dag verify @verify | ConvertFrom-Json
    if (!$checked.verified -or $checked.receiptDigest -cne $receipt.receiptDigest -or
        $receipt.plannerSha256 -cne $plannerPin -or ($receipt.tasks.taskId -join ',') -cne 'ts-workspace-conformance,build-cli' -or
        ($receipt.tasks | Where-Object { $_.cacheHit -or $_.cancelled -or $_.exitCode -ne 0 })) { throw 'Expected two freshly executed tasks and verified outputs' }
    if ($Legacy) {
        if ((Get-RepoPin loop-attempt.json) -ne $marker -or (Compare-Object $inventory (Get-Inventory))) { throw 'Seed inputs drifted' }
    } elseif ($receipt.workspaceDigest -cne $preview.inputsDigest) { throw 'Candidate inputs drifted' }
    if ((& $binary --version) -cne "loop $version") { throw 'Expected the workspace CLI' }
    Write-Host "Verified $($receipt.receiptDigest) executable $(Get-RepoPin $binary)"
    $receipt
}

try {
    $env:TEMP = $env:TMP = $root
    $env:CARGO_TARGET_DIR = $target
    $env:CARGO_BUILD_JOBS = '3'
    $seed = & "$PSScriptRoot/bootstrap-loop.ps1" -CacheDir $cache
    $pin = Get-Content "$PSScriptRoot/cli-pin.json" -Raw | ConvertFrom-Json
    if ((Get-RepoPin $seed) -ne $pin.binarySha256 -or (& $seed --version) -cne "loop $($pin.version)") { throw 'Wrong seed' }
    $revision = git -C $repo rev-parse --verify HEAD
    Write-Host "Source $revision, seed $seed $($pin.binarySha256)"
    New-Item -ItemType Directory $src | Out-Null
    git -C $repo archive --format=tar --output="$root/src.tar" $revision
    tar.exe -xf "$root/src.tar" -C $src
    $tools = Initialize-SelfBuildTools (New-Item -ItemType Directory "$root/tools").FullName
    $bun = $tools.Bun
    $cargo = $tools.Cargo

    Push-Location $src
    try {
        # Native task environments omit CARGO_TARGET_DIR and CARGO_BUILD_JOBS.
        New-Item -ItemType Directory .cargo -Force | Out-Null
        if (Test-Path .cargo/config.toml) { throw 'Review repository Cargo settings before overriding them' }
        @("[build]", "jobs = 3", "target-dir = $(ConvertTo-Json $target)") | Set-Content .cargo/config.toml
        & $bun install --frozen-lockfile
        & $bun --bun run build
        & $bun tooling/host-kit-assets.ts
        & $cargo build --locked --manifest-path contracts/workspace-dag/repo-dag-planner/Cargo.toml --release --target wasm32-wasip2
        $planner = "$target/wasm32-wasip2/release/loop_repo_dag_planner.wasm"
        $plannerPin = Get-RepoPin $planner
        # Precompile dependencies outside the seed's five-minute action limit.
        & $cargo test --locked -p loop-cli --bin loop --no-run
        if (Test-Path $binary) { throw 'Seed requires a vacant output' }
        $meta = & $cargo metadata --frozen --format-version 1 --no-deps | ConvertFrom-Json
        $version = ($meta.packages | Where-Object name -EQ loop-cli).version
        $env:CARGO_NET_OFFLINE = 'true'
        & $bun test packages/workspace
        & $cargo test --frozen -p loop-core --lib

        $pins = @{
            bun = New-RepoFixture $fixtures bun 1.3.14 $bun
            cargo = New-RepoFixture $fixtures cargo 1.98.0 $cargo
        }
        @{format='loop-toolchain-manifest-v1';tools=$pins} | ConvertTo-Json -Depth 5 | Set-Content $manifest
        $scope = @('--manifest',$manifest,'--cache-dir',$cache,'--json')
        foreach ($id in $pins.Keys) { & $seed toolchain approve @scope --tool $id | Out-Null }
        & $seed toolchain check @scope --fixture-dir $fixtures | Out-Null
        $common = @('--planner',$planner,'--planner-sha256',$plannerPin,'--workspace',$src,'--js-runtime')
        $legacyArgs = $common + @('bun-cli-legacy','--json')
        $candidateArgs = $common + @('bun-cli','--json')
        $runArgs = @('--manifest',$manifest,'--cache-dir',$cache,'--offline')
        Invoke-BuildGraph $seed -Legacy | Out-Null
        $candidate = Join-Path (New-Item -ItemType Directory "$root/relocated").FullName loop.exe
        Copy-Item -LiteralPath $binary -Destination $candidate
        $candidatePin = Get-RepoPin $candidate
        Move-Item -LiteralPath out -Destination "$root/seed-out"
        & $cargo clean --frozen -p loop-cli
        if (Test-Path $binary) { throw 'Successor requires a vacant output' }
        $first = Invoke-BuildGraph $candidate
        $successorPin = Get-RepoPin $binary
        $plan = & $candidate plan @candidateArgs --inputs | Out-String
        $successorPlan = & $binary plan @candidateArgs --inputs | Out-String
        if ($plan -cne $successorPlan -or ($plan | ConvertFrom-Json).inputsDigest -ne $first.workspaceDigest) {
            throw 'Successor disagrees with the relocated candidate on the verified inputs'
        }
        Write-Host "Candidate $candidate $candidatePin, successor $binary $successorPin, equal bytes $($candidatePin -eq $successorPin), identical plan $($first.graphDigest)"
        # Ask Cargo directly whether it recognizes the graph's CLI and dependencies.
        $messages = & $cargo build --frozen -p loop-cli --bin loop --message-format=json-render-diagnostics
        $artifacts = $messages | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object reason -EQ compiler-artifact
        $cli = $artifacts | Where-Object { $_.target.name -eq 'loop' -and $_.executable }
        if (!$cli.fresh -or $cli.executable -ne $binary) { throw 'Direct Cargo disagrees with the successor build' }
        $warm = Invoke-BuildGraph $candidate
        if ($first.tasks[0].cacheKey -ne $warm.tasks[0].cacheKey) { throw 'Unexpected change in Bun inputs' }
        $baseline = $warm.workspaceDigest
        $unrelated = Get-UnrelatedLibrary
        $js = "packages/workspace/test/$([guid]::NewGuid()).test.js"
        'import {test} from "bun:test"; test("unlisted",()=>{throw Error("UNLISTED_JS_FAILURE")})' | Set-Content $js
        $leaf = 'crates/loop-core/src/host_plan/bindings/resolve.rs'
        $original = [IO.File]::ReadAllBytes((Resolve-Path $leaf))
        $run = @('dag','run') + $candidateArgs + $runArgs + '--expect-inputs'
        foreach ($file in $js,$leaf) {
            $failure = if ($file -eq $js) { 'UNLISTED_JS_FAILURE' } else {
                Add-Content $leaf 'compile_error!("TRANSITIVE_RUST_FAILURE");'
                'TRANSITIVE_RUST_FAILURE'
            }
            $review = & $candidate plan @candidateArgs --inputs --changed $file | ConvertFrom-Json
            Assert-Failure $candidate ($run + $baseline) 'E_DAG_STALE_INPUT'
            Assert-Failure $candidate ($run + $review.inputsDigest) "(?s)E_DAG_TASK_FAILED.*$failure"
            if ($file -eq $js) {
                Assert-Failure $bun @('test','packages/workspace') $failure
                Remove-Item -LiteralPath $js
            } else {
                Assert-Failure $cargo @('build','--frozen','-p','loop-cli','--bin','loop') $failure
                [IO.File]::WriteAllBytes((Resolve-Path $leaf),$original)
                Add-Content $leaf '// valid transitive change'
            }
        }
        $edited = Invoke-BuildGraph $candidate
        if ($edited.tasks[1].cacheKey -eq $warm.tasks[1].cacheKey -or $edited.tasks[0].cacheKey -ne $warm.tasks[0].cacheKey) { throw 'Expected only Rust inputs to change' }
        if (Compare-Object $unrelated (Get-UnrelatedLibrary)) { throw 'Unrelated anyhow artifacts changed' }
        Write-Host "Rust key $($warm.tasks[1].cacheKey) -> $($edited.tasks[1].cacheKey), unchanged Bun key and anyhow artifacts."
        # The standalone checker registers this provider only with --fixture-dir.
        # Give it an absent source so the lease must come from the verified cache.
        $check = @('toolchain','check','--offline','--fixture-dir',"$root/missing") + $scope
        $leases = (& $candidate @check | ConvertFrom-Json).leases
        if ($leases.Count -ne 2 -or ($leases | Where-Object { !$_.cacheHit -or !$_.offlineVerified })) { throw 'Expected warm tools' }
        $leased = ($leases | Where-Object toolId -EQ bun).location
        $entry = Split-Path $leased
        if ((Split-Path $entry) -ne "$cache\toolchains\cas" -or (Split-Path $entry -Leaf) -cnotmatch '^[a-f0-9]{64}$' -or
            (Get-RepoPin $leased) -ne $pins.bun.binarySha256) { throw 'Unexpected cached Bun' }
        Set-Content -LiteralPath $leased -Value corrupt
        Assert-Failure $candidate ($run + $edited.workspaceDigest) 'E_TOOLCHAIN_DIGEST_MISMATCH'
        Assert-Failure $candidate $check 'E_TOOLCHAIN_DIGEST_MISMATCH'
        Move-Item -LiteralPath $entry -Destination "$root/quarantine"
        Assert-Failure $candidate $check 'E_TOOLCHAIN_OFFLINE_MISSING'
        & $candidate toolchain check @scope --fixture-dir $fixtures | Out-Null
        Invoke-BuildGraph $candidate | Out-Null
        if ((Get-RepoPin $candidate) -ne $candidatePin -or (& "$PSScriptRoot/bootstrap-loop.ps1" -CacheDir $cache -Offline) -ne $seed) { throw 'Runner changed' }
        Write-Host "Verified seed $($pin.binarySha256), relocated candidate $candidatePin, offline successor, mutations and repair."
    } finally { Pop-Location }
} finally {
    if ((Get-Item -LiteralPath $root -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Scratch directory replaced' }
    Remove-Item -LiteralPath $root -Recurse -Force
}

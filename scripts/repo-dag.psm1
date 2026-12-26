# Windows test preparation only. Callers choose the tools and own approval.
$ErrorActionPreference = 'Stop'
function Get-RepoPin($Path) {
    'sha256:' + (Get-FileHash -LiteralPath $Path).Hash.ToLowerInvariant()
}

function Build-RepoPlanner {
    $guest = Join-Path $PSScriptRoot '../contracts/workspace-dag/repo-dag-planner'
    # The parity test reads this fixed path, even with a shared host target.
    $target = Join-Path $guest 'target'
    & cargo build --locked --manifest-path (Join-Path $guest 'Cargo.toml') --target-dir $target --target wasm32-wasip2 --release | Out-Host
    if ($LASTEXITCODE) { throw 'Failed to compile repo-dag-planner Wasm Component.' }
    (Resolve-Path -LiteralPath (Join-Path $target 'wasm32-wasip2/release/loop_repo_dag_planner.wasm')).Path
}

function New-RepoFixture($Root, $Id, $Version, $Binary, [ValidateSet('derived-cargo-check-ok','derived-bun-test-ok')]$Stub) {
    $dir = Join-Path $Root "$Id-$Version-windows-x86_64"
    New-Item -ItemType Directory -Path $dir | Out-Null
    $archive = Join-Path $dir 'archive.bin'
    if ($Stub) {
        $file = Join-Path $dir "$Id.cmd"
        [IO.File]::WriteAllText($archive, "derived-$Id-archive")
        [IO.File]::WriteAllText($file, "@echo off`r`necho $Stub`r`n")
        $pin = Get-RepoPin $file
    } else {
        $pin = Get-RepoPin $Binary
        foreach ($path in (Join-Path $dir "$Id.exe"), $archive) { Copy-Item -LiteralPath $Binary -Destination $path }
    }
    @{
        toolId=$Id; version=$Version; platform='windows-x86_64'; providerId='local-fixture'
        binarySha256=$pin; archiveSha256=if ($Stub) { Get-RepoPin $archive } else { $pin }
    }
}

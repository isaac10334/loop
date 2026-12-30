#requires -Version 7.4
# Dot-source only in the opted-in proof process. Its caller owns the private
# directory, process environment and cleanup.
function Initialize-SelfBuildTools([Parameter(Mandatory)][string]$Root) {
    $ErrorActionPreference = 'Stop'
    $dir = Get-Item -LiteralPath $Root -Force
    if (!$IsWindows -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64' -or
        !$dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Get-ChildItem -LiteralPath $Root -Force | Select-Object -First 1)) {
        throw 'Expected Windows x64 and an empty private tools directory.'
    }
    $Root = $dir.FullName
    $env:CARGO_HOME = Join-Path $Root 'cargo'
    $env:RUSTUP_HOME = Join-Path $Root 'rustup'
    $env:RUSTUP_DIST_SERVER = 'https://static.rust-lang.org'
    $env:RUSTUP_TOOLCHAIN = '1.98.0'
    $env:BUN_INSTALL = Join-Path $Root 'bun'
    $env:BUN_INSTALL_CACHE_DIR = Join-Path $env:BUN_INSTALL 'cache'
    $bin = [IO.Directory]::CreateDirectory("$env:CARGO_HOME/bin").FullName
    $bunBin = [IO.Directory]::CreateDirectory("$env:BUN_INSTALL/bin").FullName
    $env:PATH = "$bunBin;$bin;$env:SystemRoot\System32;$env:SystemRoot"
    $env:NODE_OPTIONS = $env:BUN_OPTIONS = $env:NODE_PATH = $null
    if (Get-Command node.exe,loop.exe -CommandType Application -ErrorAction SilentlyContinue) {
        throw 'Unexpected ambient Node or Loop on the private build path'
    }

    $archive = Join-Path $Root 'bun.zip'
    $bun = Join-Path $bunBin 'bun.exe'
    Invoke-WebRequest 'https://github.com/oven-sh/bun/releases/download/bun-v1.3.14/bun-windows-x64.zip' -OutFile $archive
    if ((Get-FileHash -LiteralPath $archive).Hash -ne '0a0620930b6675d7ba440e81f4e0e00d3cfbe096c4b140d3fff02205e9e18922') {
        throw 'Bun archive pin mismatch.'
    }
    $zip = [IO.Compression.ZipFile]::OpenRead($archive)
    try {
        $entries = @($zip.Entries | Where-Object Name -CEQ 'bun.exe')
        if ($entries.Count -ne 1) { throw 'Expected one Bun executable.' }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], $bun)
    } finally { $zip.Dispose() }
    if ((Get-FileHash -LiteralPath $bun).Hash -ne '0187f68d843f825a72ada4a7eca60db896ed753759a7f8252edcd31ac1bf1b9c') {
        throw 'Bun executable pin mismatch.'
    }

    # Rustup is a multicall executable. Use its CLI and proxies directly to
    # avoid the Windows installer, user registration and persistent PATH edits.
    $url = 'https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe'
    $rustup = Join-Path $bin 'rustup.exe'
    Invoke-WebRequest "$url.sha256" -OutFile "$rustup.sha256"
    $digest = ((Get-Content -LiteralPath "$rustup.sha256" -Raw).Trim() -split '\s+')[0]
    Invoke-WebRequest $url -OutFile $rustup
    if ($digest -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $rustup).Hash -ne $digest) {
        throw 'Rustup download failed upstream checksum verification.'
    }
    foreach ($proxy in 'cargo','rustc','rustdoc') {
        Copy-Item -LiteralPath $rustup -Destination (Join-Path $bin "$proxy.exe")
    }
    & $rustup toolchain install 1.98.0 --profile minimal --component rustfmt,clippy --target wasm32-wasip2 --no-self-update | Out-Host
    if ($LASTEXITCODE) { throw 'Private Rust toolchain installation failed.' }
    $env:RUSTUP_AUTO_INSTALL = '0'
    $cargo = Join-Path $bin 'cargo.exe'
    if ((& $cargo --version) -cnotmatch '^cargo 1\.98\.0 ' -or $LASTEXITCODE) { throw 'Unexpected Cargo version.' }
    if ((& $bun --version) -cne '1.3.14' -or $LASTEXITCODE) { throw 'Unexpected Bun version.' }
    [pscustomobject]@{ Bun = $bun; Cargo = $cargo }
}

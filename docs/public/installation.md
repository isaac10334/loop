# Installation and release status

Use the Windows CLI to create and run a project. If you only need the TypeScript SDK, [install the npm packages](#published-packages-versus-cli-channel) directly. Neither route needs a Loop checkout.

## Current public Windows CLI

[Loop v0.3.0](https://github.com/isaac10334/loop/releases/tag/v0.3.0) is a Windows x64 developer preview, released December 21, 2026. There are no macOS, Linux or ARM CLI downloads for this release.

**Managed install (latest).** [Read the PowerShell installer](https://isaac10334.github.io/loop/install.ps1) first. This command downloads and immediately runs the script as your user. If you trust it, run it from any folder. To get exactly v0.3.0 instead, [save and review the script](#save-and-review-the-installer) or [use the portable ZIP](#portable-zip).

```powershell
powershell -c "irm https://isaac10334.github.io/loop/install.ps1 | iex"
```

The installer selects the latest GitHub release, checks the ZIP's SHA-256, installs `loop.exe` in `%LOCALAPPDATA%\Loop\bin`, updates your user PATH and registers Loop CLI in Windows Settings. It installs rustup if needed and prepares the release's Rust toolchain and `wasm32-wasip2` target without changing an existing default toolchain.

Open a **new terminal** so it picks up PATH, then check the installed CLI and tools:

```powershell
loop --version
loop --help
loop doctor
```

The [quickstart](quickstart.md) uses `loop 0.3.0`. The latest release can change. Only managed installs support `loop upgrade` and `loop uninstall`.

### Save and review the installer

To pin the managed CLI to v0.3.0, save the script in an empty folder and open it for review in PowerShell:

```powershell
Invoke-WebRequest -UseBasicParsing -Uri https://isaac10334.github.io/loop/install.ps1 -OutFile .\install.ps1 -ErrorAction Stop
notepad .\install.ps1
```

If you trust the saved copy, run it from the same folder. `-Version` selects the CLI release, not the installer script. Add `-SkipRust` if you only want the CLI.

```powershell
.\install.ps1 -Version 0.3.0
```

Open a new terminal, check `loop --version` and run `loop doctor`. If your PowerShell policy blocks saved scripts, use the ZIP instead.

### Portable ZIP

Skip the installer entirely. Download the [Windows x64 ZIP](https://github.com/isaac10334/loop/releases/download/v0.3.0/loop-windows-x64.zip) and its [SHA-256 file](https://github.com/isaac10334/loop/releases/download/v0.3.0/loop-windows-x64.zip.sha256) into a new folder. In PowerShell there, verify the archive before extracting it:

```powershell
& {
    $ErrorActionPreference = 'Stop'
    $zip = 'loop-windows-x64.zip'
    $expected = ((Get-Content "$zip.sha256" -Raw).Trim() -split '\s+')[0]
    if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $expected) { throw 'ZIP checksum mismatch' }
    Expand-Archive $zip -DestinationPath .\loop-bin
    .\loop-bin\loop.exe --version
    .\loop-bin\loop.exe doctor --json
}
```

Expect `loop 0.3.0`. The ZIP doesn't install Rust or change PATH. Use the full path to `loop.exe` in place of `loop` in the [quickstart](quickstart.md), including in a second terminal, or add its folder to PATH for this PowerShell session:

```powershell
$env:Path = (Resolve-Path .\loop-bin).Path + ';' + $env:Path
```

### Choose tools for your project

`loop doctor` checks several toolchains. It can report `MISSING` for Bun or Node and still exit successfully. Neither is needed for the Rust game. It can fail if `rustup` is missing, even for a TypeScript project. For a tool inventory without rustup, use `loop doctor --json` (portable: `.\loop-bin\loop.exe doctor --json`).

- **Rust game or desktop app:** v0.3.0 uses Rust `1.98.0` with `wasm32-wasip2`. For a portable install with [rustup](https://rustup.rs/), run `rustup toolchain install 1.98.0 --profile minimal --target wasm32-wasip2`. For either install, supply [MSVC C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) with **Desktop development with C++** and the Windows SDK. A desktop webview needs WebView2; a native game window needs hardware Vulkan. Headless game replay needs neither.
- **TypeScript browser app or service:** install [Bun](https://bun.sh/) (the examples use 1.3.14). You don't need Rust. Follow the [quickstart](quickstart.md) to install the SDK versions in the generated `package.json`.

Review tools and projects before building. Guest restrictions do not sandbox Cargo build scripts or JavaScript tooling.

## Published packages versus CLI channel

**TypeScript SDK, no CLI required.** In your own project, use [Bun](https://bun.sh/) (tested with 1.3.14) to install the host and capability packages:

```sh
bun add --exact @loop-kit/host@0.1.3 @loop-kit/capabilities@0.1.3
```

Next, [build two counters and choose whether they share state](providers.md). Generated starters already list their dependencies in `package.json`. The browser starter adds UI and the browser adapter; it does not install the Component engine. The generated Rust desktop host uses `loop-host`, while games use the CLI's embedded host.

| Package | Published version | Used for |
| --- | --- | --- |
| `@loop-kit/capabilities` | [0.1.3](https://registry.npmjs.org/@loop-kit/capabilities/0.1.3) | Capability identities |
| `@loop-kit/host` | [0.1.3](https://registry.npmjs.org/@loop-kit/host/0.1.3) | Headless and browser starters |
| `@loop-kit/ui` | [0.2.0](https://registry.npmjs.org/@loop-kit/ui/0.2.0) | Semantic UI |
| `@loop-kit/host-browser` | [0.3.0](https://registry.npmjs.org/@loop-kit/host-browser/0.3.0) | Browser adapter |
| `@loop-kit/component-polyengine` | [0.1.3](https://registry.npmjs.org/@loop-kit/component-polyengine/0.1.3) | Separate Component adapter |
| `loop-host` | [0.3.0](https://crates.io/crates/loop-host/0.3.0) | Rust host |
| `loop-core` | [0.2.0](https://crates.io/crates/loop-core/0.2.0) | Portable Rust core |
| `loop-captp` | [0.1.1](https://crates.io/crates/loop-captp/0.1.1) | Capability RPC |

The crate named `loop-cli` is unrelated. The TypeScript packages `@loop-kit/host-native`, `@loop-kit/scripting` and `@loop-kit/workspace` are private. See [language and runtime support](compatibility.md) before choosing a host.

## Upgrade or roll back

The v0.1.1 CLI includes `--kit` and the original `game-app` starter, not the `authored-game` world. Its headless and browser starters pin `0.1.0` even though the five SDKs also shipped `0.1.1`; generated desktop hosts pin `loop-host` at `0.1.1`. Keep existing project identities, manifests, locks and checkpoints. Test upgrades on a copy. Don't replace a missing pin with a workspace link.

The v0.2.0 Windows starters pin `loop-host` 0.2.0 for desktop, `@loop-kit/host` and `@loop-kit/capabilities` 0.1.2 for TypeScript, and `@loop-kit/ui` 0.1.2 and `@loop-kit/host-browser` 0.2.0 for browsers. Existing projects keep their saved pins. Back up your work and review named profile approvals before changing binaries.

In v0.3.0, omit `--host` and `--host-source` for games. Review the resolved Cargo and rustc hashes with `loop inspect <project> --json`. If you previously approved rustup shims, archive `.loop/tool-approvals.json` outside the project before approving the new binaries. See the [CLI reference](cli.md) for authored scenes and custom WIT.

For a managed rollback, verify the previous ZIP against its adjacent `.sha256` file, then run the installed `manage.ps1 -Action Upgrade -ArchivePath <previous-zip>` with the same installation directory and options. Restore matching project files and data together. Returning to v0.1.1 requires `game-app`. A CLI rollback cannot downgrade a registry schema: back up the database and blobs together before upgrading and restore both with the old binary.

## Current host-kit development route

Only build from source to try checkout changes. With Bun and the pinned Rust toolchain, run from the checkout root:

```powershell
bun install --frozen-lockfile
$cli = .\scripts\build-cli.ps1
& $cli --version
& $cli --help
.\scripts\test-cli.ps1 -Binary $cli
```

A matching version string does not prove a local build is the published binary. Compare the [tagged source](https://github.com/isaac10334/loop/tree/v0.3.0) or use the verified ZIP above.

# Installation and release status

Use the Windows CLI to create and run a project. If you only need the TypeScript SDK, [install the npm packages](#published-packages-versus-cli-channel) directly. Neither route needs a Loop checkout.

## Current public Windows CLI

[Loop v0.2.0](https://github.com/isaac10334/loop/releases/tag/v0.2.0) is a Windows x64 developer preview, released December 17, 2026. There are no macOS, Linux or ARM CLI downloads for this release.

**Portable ZIP.** Download the [Windows x64 ZIP](https://github.com/isaac10334/loop/releases/download/v0.2.0/loop-windows-x64.zip) and its [SHA-256 file](https://github.com/isaac10334/loop/releases/download/v0.2.0/loop-windows-x64.zip.sha256) into a new folder. In PowerShell there, verify the archive before extracting it:

```powershell
$zip = 'loop-windows-x64.zip'
$expected = ((Get-Content "$zip.sha256" -Raw).Trim() -split '\s+')[0]
if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $expected) { throw 'ZIP checksum mismatch' }
Expand-Archive $zip -DestinationPath .\loop-bin
.\loop-bin\loop.exe --version
```

Expect `loop 0.2.0`. The ZIP does not change PATH. Use the full path to `loop.exe` in place of `loop` in the [quickstart](quickstart.md), or add its folder to PATH for this PowerShell session:

```powershell
$env:Path = (Resolve-Path .\loop-bin).Path + ';' + $env:Path
```

**Managed installation.** Download and review the [PowerShell installer](https://isaac10334.github.io/loop/install.ps1). From the directory containing the reviewed file, run:

```powershell
.\install.ps1 -Version 0.2.0
```

Without `-Version`, the installer follows the latest GitHub release. It checks the ZIP, installs under `%LOCALAPPDATA%\Loop`, updates your user PATH and prepares Rust `1.98.0` and `wasm32-wasip2` unless you pass `-SkipRust`. Open a new terminal and check `loop --version`, `loop --help` and `loop doctor`. Only managed copies support `loop upgrade` and `loop uninstall`.

For Rust development, supply MSVC C++ Build Tools and the Windows SDK. WebView2 is for desktop webviews; a native game window uses hardware Vulkan instead. Headless game replay needs neither. Review the tools and project before building: guest restrictions do not sandbox Cargo build scripts or JavaScript tooling.

## Published packages versus CLI channel

To try the TypeScript API with Bun, run this in a new project:

```sh
bun add --exact @loop-kit/host@0.1.2 @loop-kit/capabilities@0.1.2
```

These are separate releases. The browser starter adds UI and the browser adapter; it does not install the Component engine. The generated Rust desktop host uses `loop-host`, while games use the CLI's embedded host.

| Package | Published version | Used for |
| --- | --- | --- |
| `@loop-kit/capabilities` | [0.1.2](https://registry.npmjs.org/@loop-kit/capabilities/0.1.2) | Capability identities |
| `@loop-kit/host` | [0.1.2](https://registry.npmjs.org/@loop-kit/host/0.1.2) | Headless and browser starters |
| `@loop-kit/ui` | [0.1.2](https://registry.npmjs.org/@loop-kit/ui/0.1.2) | Semantic UI |
| `@loop-kit/host-browser` | [0.2.0](https://registry.npmjs.org/@loop-kit/host-browser/0.2.0) | Browser adapter |
| `@loop-kit/component-polyengine` | [0.1.2](https://registry.npmjs.org/@loop-kit/component-polyengine/0.1.2) | Separate Component adapter |
| `loop-host` | [0.2.0](https://crates.io/crates/loop-host/0.2.0) | Rust host |
| `loop-core` | [0.1.1](https://crates.io/crates/loop-core/0.1.1) | Portable Rust core |
| `loop-captp` | [0.1.1](https://crates.io/crates/loop-captp/0.1.1) | Capability RPC |

The crate named `loop-cli` is unrelated. The TypeScript packages `@loop-kit/host-native`, `@loop-kit/scripting` and `@loop-kit/workspace` are private. See [language and runtime support](compatibility.md) before choosing a host.

## Upgrade or roll back

The v0.1.1 CLI includes `--kit` and the original `game-app` starter, not the `authored-game` world. Its headless and browser starters pin `0.1.0` even though the five SDKs also shipped `0.1.1`; generated desktop hosts pin `loop-host` at `0.1.1`. Keep existing project identities, manifests, locks and checkpoints. Test upgrades on a copy. Don't replace a missing pin with a workspace link.

In v0.2.0, omit `--host` and `--host-source` for games. Review the resolved Cargo and rustc hashes with `loop inspect <project> --json`. If you previously approved rustup shims, archive `.loop/tool-approvals.json` outside the project before approving the new binaries. See the [CLI reference](cli.md) for authored scenes and custom WIT.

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

A matching version string does not prove a local build is the published binary. Compare the [tagged source](https://github.com/isaac10334/loop/tree/v0.2.0) or use the verified ZIP above.

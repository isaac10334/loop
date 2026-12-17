# Installation and release status

Loop Kit is a developer preview. Choose a route explicitly; source availability, a locally installed binary and a published release are different claims.

## Current public Windows CLI

As of December 17, 2026 the published Windows CLI is **v0.1.1**. Check [GitHub Releases](https://github.com/isaac10334/loop/releases) for the Windows x64 ZIP and its checksum. Verify the version you actually run. There are no advertised macOS, Linux or ARM CLI artifacts.

[Download the Windows ZIP](https://github.com/isaac10334/loop/releases/latest/download/loop-windows-x64.zip) or review the [PowerShell installer](https://isaac10334.github.io/loop/install.ps1) before running it:

```powershell
powershell -c "irm https://isaac10334.github.io/loop/install.ps1 | iex"
loop --version
loop --help
loop doctor
```

The installer verifies the release checksum, installs under the user's local application directory and updates user PATH. It can prepare Rust 1.98.0 and `wasm32-wasip2`; CLI-only installation supports `-SkipRust`. It does not install Microsoft C++ Build Tools, the Windows SDK or WebView2. Native development needs those prerequisites. Review all downloaded build tools; guest restrictions do not sandbox Cargo build scripts or JavaScript tooling.

The v0.1.1 CLI includes `--kit` and the original `game-app` starter, not the `authored-game` world. For authored scenes, use the v0.2.0 ZIP **once published**. Until then the source build below is a preview, not an official installation. `loop upgrade` and `loop uninstall` apply to installer-managed copies, not arbitrary extracted ZIPs.

## Current host-kit development route

Use the selected checkout with Bun and the pinned Rust toolchain. Install workspace dependencies, then build the CLI:

```powershell
bun install --frozen-lockfile
# Build SDK output and embedded assets, then Cargo with --locked.
$cli = .\scripts\build-cli.ps1
& $cli --version
& $cli --help
.\scripts\test-cli.ps1 -Binary $cli
```

Rust compilation on Windows requires MSVC/Windows SDK; native windows require WebView2. Browser execution uses the browser kit and a local browser, not Tao/Wry. The [quick start](quickstart.md) documents reviewed packed dependencies and an outside-checkout consumer.

## Published packages versus CLI channel

The verified public baseline on December 17, 2026 was:

- **npm (`0.1.1`)**: `@loop-kit/capabilities`, `@loop-kit/host`, `@loop-kit/ui`, `@loop-kit/host-browser` and `@loop-kit/component-polyengine`.
- **crates.io (`0.1.1`)**: `loop-core`, `loop-captp` and `loop-host`. The crate named `loop-cli` is unrelated.

Check each channel separately. The table lists starter pins, not a promise that a candidate has shipped:

| Windows CLI | Headless and browser npm starters | Generated Rust desktop host |
| --- | --- | --- |
| v0.1.1 | Keep the generated `0.1.0` pins even though the five public SDKs also shipped `0.1.1`. | `loop-host = 0.1.1` |
| v0.2.0 candidate | `@loop-kit/capabilities` and `@loop-kit/host` `0.1.2`. Browser adds `@loop-kit/ui` `0.1.2` and `@loop-kit/host-browser` `0.2.0`. | `loop-host = 0.2.0` |

`@loop-kit/component-polyengine` is separate from these starters (candidate `0.1.2`). `loop-core` and `loop-captp` stay at `0.1.1`. The private `@loop-kit/host-native` is not available on public npm.

Keep existing application locks and project identities on upgrade. Test on a copy before changing pins. If a pin is unavailable, keep the previous ZIP and matching project lock instead of using a workspace link. To roll back a managed installation, verify the previous ZIP and its adjacent `.sha256` file, then run the installed `manage.ps1 -Action Upgrade -ArchivePath <previous-zip>` with the same installation directory and options. Restore the corresponding application manifests, locks and data backup together. A CLI rollback does not downgrade a registry schema.

See [language and runtime support](compatibility.md) for guest/host distinctions, [quick start](quickstart.md) for the exact external Rust game host commands, and [CLI/config reference](cli.md) for command details.

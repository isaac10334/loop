# Installation and release status

Loop Kit is a developer preview. Choose a route explicitly; source availability, a locally installed binary and a published release are different claims.

## Current public Windows CLI

The published Windows CLI is **v0.1.0**, available as a Windows x64 ZIP from [GitHub Releases](https://github.com/isaac10334/loop/releases). There are no advertised macOS, Linux or ARM CLI artifacts.

[Download the Windows ZIP](https://github.com/isaac10334/loop/releases/latest/download/loop-windows-x64.zip) or review the [PowerShell installer](https://isaac10334.github.io/loop/install.ps1) before running it:

```powershell
powershell -c "irm https://isaac10334.github.io/loop/install.ps1 | iex"
loop --version
loop --help
loop doctor
```

The installer verifies the release checksum, installs under the user's local application directory and updates user PATH. It can prepare Rust 1.98.0 and `wasm32-wasip2`; CLI-only installation supports `-SkipRust`. It does not install Microsoft C++ Build Tools, the Windows SDK or WebView2. Native development needs those prerequisites. Review all downloaded build tools; guest restrictions do not sandbox Cargo build scripts or JavaScript tooling.

The installer/ZIP route is preserved for the existing release. **Do not assume v0.1.0 contains the new host-kit/config implementation.** Check help on your chosen binary. `loop upgrade` and `loop uninstall` apply to installer-managed copies, not arbitrary extracted ZIPs.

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

Three separate publication facts apply today:

- **npm (`0.1.0`)**: `@loop-kit/capabilities`, `@loop-kit/host`, `@loop-kit/ui`, `@loop-kit/host-browser`, and `@loop-kit/component-polyengine` are published at `0.1.0`.
- **crates.io (`0.1.1`)**: `loop-core`, `loop-captp`, and `loop-host` are published at `0.1.1`. (`loop-cli` on crates.io is an unrelated crate; Loop's CLI is `publish = false`.)
- **GitHub Releases (`v0.1.0`)**: The latest published Windows CLI ZIP is still `v0.1.0`, which predates `--template game` (native `wgpu` game host) and `--kit` host-kit commands. Use the `0.1.1` source build above (`scripts/build-cli.ps1` or `scripts/install-dev.ps1`) until a `v0.1.1` CLI release is published.

See [language and runtime support](compatibility.md) for guest/host distinctions, [quick start](quickstart.md) for the exact external Rust game host commands, and [CLI/config reference](cli.md) for command details.

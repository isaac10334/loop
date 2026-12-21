Loop 0.3.0 Windows x64 preview

- Run a linked WebAssembly Component application with explicit GPU and lookup
  grants. Use `loop profile preview` to inspect the exact launch, then
  `loop profile approve` to save it locally. `loop run --named NAME` reuses
  that approval offline. Inspect or revoke it with `loop profile inspect NAME`
  or `loop profile revoke NAME`.
- Try shader changes or a staged root Component in the same Vulkan window
  with `loop profile develop`. Development needs separate consent. A staged
  Component must use the same bindings and a compatible state format. This
  does not reapprove the changed application for ordinary runs.
- Review a kit with `loop assembly` and fetch curated packages from an operator's
  Registry with `loop cloud kits --url ORIGIN`. Downloading does not activate
  anything. Verify the expected pins independently before running native code.
- Use `loop plan --inputs` and `loop dag verify --current-inputs` to compare
  declared workspace inputs with a run. An offline check reuses approved tools,
  not prior results. It does not sandbox native commands.
- Rust embedders can use `loop-host` 0.3.0 with `loop-core` 0.2.0. The optional
  `loop-gpu` feature exposes `loop_host::runtime::graphics` without requiring
  a window. Existing game WIT identities are unchanged.

## Upgrade from 0.2.0

Keep a copy of your project, locks, checkpoints and any local registry database
and blobs before upgrading. Check project CLI requirements and review tool and
profile pins again after changing binaries. Existing desktop projects retain
their host version. New desktop starters select `loop-host` 0.3.0. To roll back,
use the previous ZIP and matching project and data backups. Do not downgrade a
migrated database in place or expect 0.2.0 to read new profile approvals.

The portable ZIP has an adjacent SHA-256 checksum. Use the [PowerShell installer](https://isaac10334.github.io/loop/)
for managed upgrade and uninstall. Rust builds require MSVC Build Tools, the
Windows SDK and Rust 1.98.0 with `wasm32-wasip2`. Desktop webviews need WebView2.
Native GPU execution requires Vulkan. See the [CLI guide](https://github.com/isaac10334/loop/blob/v0.3.0/docs/public/cli.md)
for command examples and limits.

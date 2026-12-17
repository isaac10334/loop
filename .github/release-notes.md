Loop 0.2.0 Windows x64 preview

- Rust Components can provide a camera, lighting and a bounded indexed mesh through
  `loopkit:game/authored-game@0.1.0`. Generate a fresh game starter, select that
  binding in `loop.toml` and the `authored-game` world in `wit_bindgen`, then
  implement both simulation and viewport. Existing `game-app` projects keep their
  sample renderer; no WIT package rename is required.
- Games use the embedded host. Omit `--host` and `--host-source`. Invalid manifests
  now fail inspection. Review the resolved Cargo and rustc hashes before building;
  archive any prior shim approvals outside the project and approve the new pins.
- Guest calls now have fuel and memory limits. See the [Windows guide](https://github.com/isaac10334/loop/blob/v0.2.0/crates/loop-cli/WINDOWS.md)
  for exact budgets and offline prerequisites. Preserve original project locks and
  checkpoints before upgrading. Rollback to v0.1.1 requires the old `game-app` world.

- Capture authored replays offscreen, record interactions in a native window and
  profile frame timing. Capture, readback and PNG encoding add work. Compare
  uncaptured runs separately. A recorded trace is not a video or an input device.
- Call grant-free custom WIT worlds with typed JSON and compare independent
  examples with `loop oracle --project … --cases …`. Trust the local project and
  candidate. Wasmtime fuel is not a process memory or wall-clock limit.
- The local registry distinguishes release IDs from byte digests. Back up the
  database and blob directory together before first startup. To roll back,
  restore both backups with the old binary. Reissue credentials after importing
  into a fresh registry. Do not downgrade a migrated database in place.
- Create a Rust game with `loop create demo --template game --language rust --yes`.
  Review `loop inspect demo --json`, then `loop build demo --approve-tools`.
  Use `loop run demo --headless` for replay or `loop run demo` for a Vulkan window.
  This starter uses a fixed simulation contract and built-in renderer, not arbitrary scenes.
- Discover tasks with `loop task list --root demo`. Direct `build` and `run` remain available.
- Create, run, and package Rust component applications.
- Install from https://isaac10334.github.io/loop/.
- Upgrade with `loop upgrade`; remove with `loop uninstall` or Windows Settings.
- Generated native hosts use the published `loop-host` crate.

Building applications requires MSVC Build Tools and the Windows SDK.
Desktop windows require WebView2. APIs may change. TypeScript remains experimental.

The ZIP contains a portable CLI. Use the PowerShell installer for managed
upgrade and uninstall. The adjacent SHA-256 file verifies the ZIP.

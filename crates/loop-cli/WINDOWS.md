# Windows setup

Loop currently ships for Windows 11 x64.

## Install

[Read the PowerShell installer](https://isaac10334.github.io/loop/install.ps1).
This command downloads and runs it as your user. To install the latest GitHub
release, run it from any folder:

```powershell
powershell -c "irm https://isaac10334.github.io/loop/install.ps1 | iex"
```

The installer checks the release SHA-256 checksum, installs the CLI into
`%LOCALAPPDATA%\Loop\bin`, adds that directory to your user PATH and registers
Loop CLI in Windows Settings. It also installs rustup if missing and prepares
the release's Rust toolchain (1.98.0 for v0.3.0) and `wasm32-wasip2`. Existing
default toolchains stay unchanged. It never modifies system PATH.

Open a new terminal after installation, then run `loop doctor`.

To pin v0.3.0 or skip Rust with `-SkipRust`, [save and review the installer](../../docs/public/installation.md#save-and-review-the-installer)
instead. To avoid installation and PATH changes, use the [portable ZIP](../../docs/public/installation.md#portable-zip).

> [!IMPORTANT]
> For Rust builds, install [Microsoft C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)
> with **Desktop development with C++**, including MSVC and the Windows SDK.
> Desktop webviews also need [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/).
> The game window needs hardware Vulkan instead. Headless game replay needs neither.
> The installer does not install these system components. Rust compilation may
> require substantial disk space and time on the first build.

An older Rust installation is fine: Loop installs its pinned toolchain alongside
it. If another `loop` command exists, the installer stops and identifies it.
For the old checkout installer, remove only its `loop.exe` and
`loop-install-source.txt` from your Cargo bin directory before switching. Keep
Cargo's shared PATH entry.

## Create and run

### Native wgpu Rust game host (recommended, no JS prerequisite)

```powershell
loop create my-game --template game --language rust --yes
loop inspect my-game --json
```

Review the project and the resolved Cargo and rustc paths and hashes. If you
trust them, approve the tools, build and replay the game without a window:

```powershell
loop build my-game --approve-tools
loop run my-game --headless --scope run-1
loop run my-game --offline --headless --scope run-1
```

To play instead, run `loop run my-game`. While the window is open, you can
stop it from another terminal in the same parent directory with
`loop stop native --root my-game --json`.

`--template game --language rust` creates an external fixed-step Rust Wasm Component with two independently disposable modes: a real native `wgpu` viewport with keyboard-accessible semantic Loop UI (right-click to capture pointer, `Escape` or focus loss to release, `Tab` for HUD controls), and deterministic headless replay from scoped checkpoints. It never falls back to a web window and requires no JavaScript tooling or `--host-source` override.

#### Supply your own game scene

The [v0.3.0 ZIP](https://github.com/isaac10334/loop/releases/tag/v0.3.0) includes the `authored-game` world. The [v0.1.1 ZIP](https://github.com/isaac10334/loop/releases/tag/v0.1.1) predates it. Generate the starter with the same compatible CLI you use to run it.

Use the `game` starter and keep `host = "embedded"`. Set `bindings = "loopkit:game/authored-game@0.1.0"` in `loop.toml` and select `world: "authored-game"` in `wit_bindgen::generate!`. Implement both `simulation::Guest` and `viewport::Guest` in the same Component. See the [WIT contract](../../contracts/game/wit/game.wit) and [external fixture](../../tests/fixtures/authored-game/lib.rs). The original `game-app` world still uses the sample workload. A mismatch between world and viewport export fails the build.

`render(resident)` returns the current simulation tick, camera, lighting and mesh revision. Return a complete mesh for the initial frame or a newer revision, and `none` for an unchanged revision. A new viewport or restart has no resident resources. The host validates before upload and releases the buffers with that viewport. It rejects decreasing ticks or revisions, invalid indices, non-finite values, degenerate cameras and oversized meshes. Use 3–200,000 vertices and 3–600,000 indices in triangles; coordinates within ±1,000,000, unit normals and sun direction, linear RGB in 0–1 and vertical FOV in 0.25–2.6 radians. `meshBytes` reports the packed resident mesh size (at most 9,600,000 bytes per revision), not driver allocations or measured transfer traffic. The guest has no device access.

For partial updates, use the [resident surface example](../../examples/resident-surface/README.md). `resident-game` adds the `stream-v1` export alongside the original two interfaces. The older 0.2.0 ZIP does not support that world. Existing projects need no conversion to continue on the full-mesh path.

For a fixed compute package, try [field pages](../../examples/field-pages/README.md). The `field-game` world supplies a sorted table of bounded tile parameters instead of generated vertices. The host can use its native compute pipeline or the Component's CPU mesh reference. Neither path grants shader, filesystem or device access. The field example also restores logical edits in version 2 checkpoints. Older worlds still write version 1.

For a rolled camera, pole crossing and origin shifts, try [Orbit Yard](../../examples/orbit-yard/README.md) or [Sparse window](../../examples/sparse-window/README.md). `spatial-game` combines the resident stream, version 2 logical checkpoints and a required `camera-v1` pose. It uses one guest instance. Echo the requested tick and revision. The ordinary viewport camera must remain valid, but `authoredScene.camera` is the authoritative pose for this world. A view-only change can reuse geometry. Use a patch or replacement when moving the anchor changes local geometry. An older CLI cannot run this new world.

`eye` and `anchor` are absolute f64 triples, each component within ±2⁴⁰ scene units. The host subtracts them before narrowing, with a local bound of ±8192 per axis. Keep vertices within radius 2048 of the placement origin and placement translations within ±4096 per axis of the anchor. Use small local meshes near the viewer. The shader subtracts the local eye from a placement before adding rotated vertices. Precision already lost in a guest's absolute coordinates or local f32 values cannot be recovered.

Supply a direction and an up hint with lengths from 10⁻¹² to 10¹² and a sine of the angle between them of at least 0.0001. The host normalizes in f64 and forms right = up × forward, then up = forward × right. Depth is positive along forward. Vertical FOV is 0.25–2.6 radians, near ≥ 0.01, far ≤ 8192, and far/near must be 1.001–100,000. The host owns aspect and resize. Invalid poses stop the run before publishing the proposed geometry.

For a native view of a shared field, see [Spillway](../../examples/spillway/README.md). Its `linked-field` world adds `replica-v1`. Only a trusted supervisor should run `loop run . --offline --replica-stdio --json`, after a separate reviewed build. Use pipes, not an interactive terminal. The supervisor owns credentials, validates guest intents and commits edits outside the viewport. A presentation event is not a commit receipt.

The parent writes newline-delimited JSON (18 KiB per line including LF). Start with `{"kind":"snapshot","revision":0,"payload":[1]}` using an application-defined payload of 1–4,096 bytes, not necessarily this sample. Later snapshots must advance the revision. Send `{"kind":"ping"}` while idle, well inside the ten-second lease. An optional `input` message carries `base` equal to the displayed revision and `input` in the same format as [recorded input](#verify-a-native-interaction-against-submitted-pixels). Read stdout continuously. Each `presented` event identifies the snapshot or injected input, revision, payload digest, scene, upload and CPU work. An `intent` event contains the base and up to 256 opaque bytes. The guest has no access to the pipes. End stdin, drain through the final JSON and check the exit status and stop receipt. Invalid frames, stalled output and expired leases fail closed. Stop and reconnect with a new grant rather than replaying an unconfirmed edit.

All game worlds limit Component input to 64 MiB, linear memory to two memories of at most 64 MiB each, core instances to 32 and tables to eight of at most 65,536 elements. Simulation `init` and `step` get 8 billion Wasmtime fuel units each. `restore` gets 8 billion for `game-app` and 10 billion for authored viewports, where a fresh guest may rebuild both the base scene and edited geometry. Instantiation and other operations get 500 million per call. Logical save, load and scalar verification share the enclosing operation’s fuel budget. This bounds guest instructions, not compilation time or blocking host calls. HUD strings are checked after lifting (256 KiB); checkpoints allow 64 KiB. A rejected frame aborts that run. Restore a previously saved checkpoint to resume.

Headless receipts report `peakStepFuel`, the most fuel any single `step` used, including its logical save and verification (zero for an empty trace). It excludes initialization, restore, rendering and host work. `restoreFuel` counts the restore operation, including logical load and round-trip checks for version 2, and is zero when starting without a checkpoint. Before saving, the host parses the final HUD as JSON. Invalid JSON (`E_HUD_JSON`) or an interrupted replay (`E_REPLAY_INTERRUPTED`) leaves no new checkpoint. Stop is cooperative: the host checks between steps and before committing, not inside a running guest call. A stop during the optional post-replay hold leaves the completed checkpoint intact.

Omit `--host` for games. Review `inspect --json` before approving the selected Cargo and rustc binaries. `hostVersion` is the manifest declaration; `embeddedHostVersion` identifies the running build's version. Tool consent saved for rustup shims does not match the resolved binaries. After reviewing the new hashes, archive the old `.loop/tool-approvals.json` outside the project and run `loop build . --offline --approve-tools` with the locked dependencies cached. Building executes trusted local Cargo code; approval is not a sandbox.

Click the viewport or press Enter to capture. Escape and blur clear input. Before each live `advance(0)`, `set-input` receives held keys, press edges, relative pointer deltas (±4096) and elapsed milliseconds (0–100). Released input is all zero. Trace playback sends simulation commands instead of live input. Both modes validate scene updates and report `authoredScene` with camera, lighting, revision and mesh SHA-256. Use `--headless --save-checkpoint <file>` and restore in either mode with `--checkpoint <file>` and the same scope, brush and Component. The scoped checkpoint stores simulation state, not buffers; regenerate the mesh on restore.

### Capture authored frames without opening a window

Use a source-built CLI with an `authored-game` project and approved tools. For the external fixture, this trace starts at tick 0 and moves a foreground triangle on tick 1. Run from the project directory; choose a new output directory each time.

```powershell
Set-Content -Encoding ascii edit.json '[{"nudgeMarker":125}]'
$pin = (Get-FileHash edit.json -Algorithm SHA256).Hash
loop run . --headless --offline --trace edit.json --trace-sha256 $pin --offscreen frames --capture-ticks '0,1@800x480' --capture-hud --json
```

`--headless` alone verifies state and guest frame data, not pixels. With `--offscreen`, the host uses a hardware Vulkan device, the native scene pipeline and optional non-interactive Loop HUD at 1× scale. It creates no window or surface. Missing hardware, software adapters, mismatched trace bytes, unsupported worlds, skipped or ambiguous selected ticks and uniform pre-HUD renders fail rather than substituting a screenshot. A uniform-color scene is intentionally outside this visual check. A stationary scene may legitimately yield identical images.

Select up to 32 strictly increasing **absolute simulation ticks**, including the initial or restored tick. Specify each as `tick` (960×540) or `tick@WIDTHxHEIGHT` (64×64 through 1920×1080, at most 33,554,432 total pixels). Use `--checkpoint` for scoped restore. Capture runs cannot also save a checkpoint, hold, benchmark, run smoke or request a window screenshot. Readback is synchronous, one target at a time; do not treat capture throughput as frame pacing.

The host stages `tick-<n>.png` and `frames.json` beside the requested new directory, then publishes them together after validating the replay. The parent must exist outside `.loop`. `E_CAPTURE_COMMITTED` means publication succeeded but writing the instance stop receipt failed; inspect the existing files before retrying. The optional HUD must draw visible pixels. Exported render functions should not mutate simulation state: the host checks the snapshot at captured ticks, not arbitrary private guest state. Compare the manifest's trace, initial state, Component and brush hashes before comparing images. Each frame records its request index, command step, tick, viewport, camera, mesh, state, raw scene and final RGBA and PNG digests. Dropped and skipped lists are empty on success; missing frames abort the batch. Keep the trace and checkpoint for replay. To roll back, discard the generated directory and omit the capture options.

For an independent window comparison, run the same trace with `--smoke --screenshot native.png` **instead of** the headless and capture options. This explicitly opens real test windows. Add `--screenshot-after-resize` to compare at 800×480. Require `surfaceCopied: true` for parity evidence; otherwise the native screenshot is a second render, not a copy of the submitted surface. Compare the same adapter, size, 1× display scale and HUD selection. For the triangle fixture, require exact scene pixels and allow a difference of one level per channel on at most 128 HUD pixels (text blending). This is not a cross-driver pixel guarantee or a measurement of display latency.

### Verify a native interaction against submitted pixels

Use the v0.3.0 CLI or a compatible source build with an external `authored-game` project, approved tools and a hardware Vulkan adapter. For a reproducible first run, the [triangle guest](../../tests/fixtures/authored-game/lib.rs) moves the camera with D, changes the occluder with E and returns with A. Run in PowerShell from the project directory. Use a new output name for every recording.

```powershell
@'
[
  {"held":8,"pressed":8,"dx":15.5,"dy":0,"elapsedMs":80},
  {"held":0,"pressed":64,"dx":0,"dy":0,"elapsedMs":100},
  {"held":2,"pressed":2,"dx":-16,"dy":0,"elapsedMs":80}
]
'@ | Set-Content -Encoding ascii inputs.json
$run = loop run . --offline --scope view --record-interaction take --record-frames 3 --input-script inputs.json --json | ConvertFrom-Json
$pin = $run.interaction.manifestSha256
loop run . --offline --scope view --headless --replay-interaction take --interaction-sha256 $pin --json
```

Expect `surfaceCopied: true`, three verified frames, three verified samples and the original `stateSha256`. Inspect `frame-0000.png` and `frame-0001.png`: the colored foreground should expose the yellow triangle. Matching replay proves repeatability, not that the scene looks right. Keep the original manifest digest separately. Without a pin, replay compares the supplied files to each other and to a new render; it cannot establish their provenance.

For live input, omit `--input-script`. Try `--record-frames 240 --sample-every 10`. Click or press Enter in the viewport to start. Escape or loss of focus releases the cursor and subsequent uncaptured steps send empty input. The host records the snapshots sent to the guest, not individual OS events. For a script, provide one object per frame (512 KiB maximum). `held` and `pressed` are 12-bit masks in [input adapter order](../loop-replay/src/game_host/input.rs), `dx` and `dy` are relative motion in ±4096, and `elapsedMs` is 0–100. Each snapshot precedes one `Advance(0)`; the guest must advance the tick. Scripted time drives simulation, not wall-clock pacing.

The host samples frame 0, every Nth frame and the last frame. The initial view is presented separately. Use 1–2048 steps and at most 32 samples. The 90-second recording budget includes waiting for capture, with checks between calls. The 960×540 scene must be nonuniform on sampled frames. The host copies the submitted BGRA sRGB surface before presentation, never the desktop. The HUD is off. Review scene content before sharing any pixels. Keep the project, brush, scope and rendering environment fixed. Exact PNG comparisons can fail across drivers; different adapter names fail explicitly.

`interaction.json` contains the initial checkpoint, per-frame input time, cumulative simulated milliseconds, state digest, camera, mesh revision, lighting and sampled PNG digests. `inputToPresentUs` runs from taking the input snapshot to return from the CPU present call. It includes acquisition, encoding and submission, and synchronous readback and PNG writing when sampled. The nested `timing` fields report those phases in microseconds. These are neither GPU timestamps nor display latency. Verification replays state and scene data on every step and renders the selected ticks without a window. It does not reproduce the timings.

Use `--checkpoint` to begin from an existing scoped state. `final.json` is directly usable as a new checkpoint. A missed presentation, stop or rendering failure before publication leaves no completed directory. The parent must exist outside `.loop`. `E_INTERACTION_COMMITTED` means the directory was published but instance disposal failed. Inspect the output before retrying. To return to ordinary play, omit the recording flags.

### Profile a moving authored scene

Use the same script and starting state twice to see what capturing pixels costs. `--measure direct` and `--measure hud` run a separate 1080p benchmark without authored input. A rising tick there does not necessarily mean that anything moved. For authored scenes, read `gpu_authored_scene_ms` and `gpu_authored_through_hud_ms`. The older compute-through-marker and HUD keys remain aliases for compatibility.

Start with the triangle project above. This PowerShell example generates 32 steps: D moves the camera without replacing geometry, W slides the foreground triangle, E edits its position, and A returns the camera. The control sends the same elapsed time without any keys. Use fresh output names.

```powershell
$moving = foreach ($i in 0..31) {
    $key = if ($i -lt 8) { 8 } elseif ($i -lt 16) { 1 } elseif ($i -ge 24) { 2 } else { 0 }
    $edge = if ($i -eq 16) { 64 } else { 0 }
    @{ held=$key; pressed=$edge; dx=0; dy=0; elapsedMs=16 }
}
$moving | ConvertTo-Json | Set-Content -Encoding ascii moving.json
$moving | ForEach-Object { @{ held=0; pressed=0; dx=0; dy=0; elapsedMs=16 } } | ConvertTo-Json | Set-Content -Encoding ascii still.json
'[]' | Set-Content -Encoding ascii empty.json
loop run . --offline --scope view --headless --trace empty.json --save-checkpoint start.json
$base = 'run', '.', '--offline', '--scope', 'view', '--checkpoint', 'start.json', '--record-frames', '32', '--json'
loop @base --input-script still.json --record-interaction control --profile-authored no-capture
loop @base --input-script moving.json --record-interaction motion --profile-authored no-capture
loop @base --input-script moving.json --record-interaction pictures --profile-authored capture
```

Compare `profile.json` and `frames.jsonl` in the three directories. Match `frameId`, input, tick, camera, state and mesh digests between the moving runs before comparing timing. Expect nine geometry updates (2,160 bytes) in each moving run and none in the control. Each run uploads 112 uniform bytes per step. `initialUpload` counts the restored mesh separately. `capture` also produces the replayable recording above. `no-capture` skips surface copies and PNG work, so it has no interaction manifest and rejects `--sample-every`. GPU timing queries and an optional field validation sample are resolved only after the last present. Both save `final.json` for restore.

- The report gives nearest-rank p50, p95, p99 and worst in milliseconds, excluding initialization. Use longer scripts for tail measurements. Above 32 frames, use a capture stride that keeps the total at or below 32 samples. `copyPng` includes zero cost on uncaptured frames. `copyPngSampled` includes only the `capturedFrames` samples and is null without capture.
- `work` reports CPU intervals in nanoseconds. `renderLiftNs` includes the guest render and WIT conversion together. `witMeshPayloadBytes` counts logical vertex and index data, excluding ABI metadata. `upload` counts bytes supplied to wgpu and geometry buffers created by each scene update. It excludes resize or surface reconfiguration writes, readback buffers and driver traffic. `submit` is part of `encodeSubmit`. `postPresent` includes state checks and sample hashing after CPU present returns. `betweenInputs` includes host pacing.
- `gpuSceneMs` uses timestamp pairs around the authored pass. Unsupported or invalid samples are null and excluded from percentiles. Check `timestampQueries` and `missingGpuSamples`. Missed CPU presentations abort the recording. The display's dropped frames and input-to-photon time are unknown. `peakWorkingSetBytes` is the largest process sample after a step. `guestLinearPeakBytes` tracks the largest single guest linear memory, not total RAM or GPU usage.

For a scripted profile on a source build, add `--pace-120hz` to schedule one input every 8⅓ ms from the first input. Earlier window setup is reported separately. Slow steps do not shift subsequent deadlines. Add `--profile-1080p` for a 1920×1080 borderless surface on a matching display (at most 16 samples). Recording fails if the requested client size or copyable format is unavailable. The default remains 960×540. Keep capture and no-capture measurements separate.

`cpuBudget120Hz` reports input-to-CPU-present times over budget, adjacent return intervals over budget, the longest such streak and, when paced, how many CPU presents returned after the next scheduled input. These are different tests: an early return followed by a longer interval can still meet both deadlines. `refreshMillihertz` describes the monitor mode, not achieved frame rate. The host uses FIFO. There is no scanout measurement.

For `stream-v1`, `resident` totals logical mesh and placement values lifted across WIT, CPU shadow copies, GPU instance writes and buffer capacities. `shadowCopyBytes` counts explicit copies into the shadow and live contents at capacity growth, not allocator traffic, hashing, ABI lifting or driver staging. The high-water figures cover retained geometry and placements, excluding hash metadata, uniform, pipelines, targets and transient staging. Geometry stays split into position/normal, color and index buffers. Each placement sends 56 bytes across WIT, of which 48 go to the GPU; the host uses the remaining two integers for draw ranges. `gpuBufferWrites` includes camera updates. See the [surface comparison](../../examples/resident-surface/README.md) for an executable reference.

### WebView2 desktop starter (`--template desktop`)

```powershell
loop create hello --template desktop --language rust --yes
loop run hello
loop run hello --headless --actions refresh,increment,delayed-increment
loop build hello
.\hello\dist\hello\hello.exe
```

Keep the packaged executable and `component.wasm` together. `loop build --release`
requests optimized builds. Move the old bundle before building another one.

### Headless Component (candidate CLI, Windows x64)

Check `loop create --help` for `moonbit` first. The released 0.3.0 CLI can
judge a prepared Component but cannot build this language. With the candidate,
`--template component` and `add component` default to MoonBit. The interactive
Component picker uses the same default. Desktop and game selection is unchanged.
Use `--language rust` or `--language typescript` for the application ABI.

```powershell
loop create validator --template component --yes
Set-Location validator
loop inspect . --json
# Review prepare.ps1 and pins.json before the one-time native SDK download.
./prepare.ps1
$env:LOOP_MOONBIT_TOOLS = (Resolve-Path target/tools).Path
$plan = loop task plan build --json -- --offline --check-cases | ConvertFrom-Json
loop task run build --expect $plan.digest -- --offline --check-cases
loop run . --offline --headless --wit-input call.json --json
loop oracle target/component.wasm --project . --cases cases.json --json
```

Expect `42` and four passing cases for `example:checks/validator@1.0.0`.
`--check-cases` requires `--offline` and a regular project `cases.json` (64 KiB
maximum). The preview includes the cases. The build checks the staged Component
and rechecks its inputs before replacing `target/component.wasm`. On mismatch,
fix the source or review changed expectations, then plan again. The prior
artifact stays in place. The standalone oracle never builds. A plain build or
single-call `run` rebuilds without this gate.
For a task diagnostic, use `--template panel` instead and edit
`component/src/panel.mbt`. The [panel world](../../contracts/task-panel/wit/panel.wit)
receives three counts and returns a single line. Both worlds are synchronous
and import-free. Each invocation stages fresh bindings and
builds optimized non-GC Wasm; Rust embeds UTF-16 metadata and validates the
Component before replacing the output. Set `LOOP_BUILD_TIMINGS=1` for timings.
No Cargo, JS runtime, PATH change or browser compiler is required for this build.
The host checks compiler and binding generator identities against embedded pins.
Use a private cache: the SDK, its helpers and prebuilt library are trusted local
inputs. `--offline` does not sandbox them. These guests run with no grants.

Use `--template panel-group` for the [task inspector](../../tooling/task-inspector/README.md#delegate-a-child-slot).
Build offline as above. Only the inspector's dedicated parent adapter supplies
the extension resource. The grant-free headless runner and oracle reject this world.

### Rust builds without dependency downloads

Use `--template desktop --language rust` for the Rust Component desktop starter
(WebView2). `--kit native` selects a TypeScript host and is not a Rust starter.

```powershell
loop create counter --template component --language rust --yes
loop inspect counter --json
loop build counter --offline
loop run counter --offline --headless --actions refresh,increment,delayed-increment
```

New Rust starters include a Component `Cargo.lock` and the `loopkit:app` WIT
source. `--offline` passes `--frozen` to Cargo and disables rustup's automatic
toolchain installation. It requires the pinned Rust toolchain, the relevant
target, and the locked dependencies in a local Cargo cache or vendor directory.
On a connected preparation machine, install the target with
`rustup toolchain install 1.98.0 --target wasm32-wasip2` and prepare dependencies
with `cargo +1.98.0 fetch --locked --target wasm32-wasip2 --manifest-path counter/component/Cargo.toml`
or [Cargo vendoring](https://doc.rust-lang.org/cargo/commands/cargo-vendor.html).
No Bun or Node is needed for these Rust commands.

A generated desktop host packaged by `loop build` also needs its own locked
native dependencies and native build tools. Prepare that lock and cache with a
successful connected build using the matching `loop-host` crate, then carry
`.loop/host/Cargo.lock` and the dependencies to the offline machine. For a
user-owned host the lock lives at `host/Cargo.lock`. A normal window or headless
run of a generated-host project uses the host already embedded in the CLI.
This is not a dependency installer or a network sandbox for trusted builds.

> [!WARNING]
> Only build projects you trust. Cargo build scripts and JavaScript tooling run
> native code on your computer; component capability restrictions do not sandbox
> the development tools.

New desktop projects from CLI 0.3.0 pin `loop-host = 0.3.0` exactly. Packaging and user-host builds require that version on crates.io. Use the published crate for portable projects. The optional `--host-source <checkout>` override at project creation is for local testing only. Generated-host runs use the embedded runtime; existing projects retain their saved host versions. User-owned hosts live in `host/`; generated hosts live in `.loop/host/`.

## Upgrade and uninstall

```powershell
loop upgrade
loop uninstall
```

These commands start a PowerShell manager, then exit so Windows can replace or
remove the executable. Wait for its completion message. Close other running Loop
processes before upgrading or uninstalling. Rerunning the installer also upgrades.

Windows Settings → Apps → **Loop CLI** offers the same uninstall. Uninstall
removes only installer-owned files and its own PATH entry. It keeps projects,
Rust toolchains, and Cargo's shared PATH entry. A direct ZIP download is portable;
managed upgrade/uninstall commands apply only to installer-managed copies.

## Development checkout (no installed Loop required)

Repository development uses Bun and Cargo directly, not `loop`. Install the
prerequisites above and the toolchain in `rust-toolchain.toml`; do not change your
Rust default. From the checkout:

```powershell
bun install --frozen-lockfile
# Build SDK output, regenerate embedded tools/templates, then build the Rust CLI.
$cli = .\scripts\build-cli.ps1
& $cli --version
.\scripts\test-cli.ps1 -Binary $cli
# Optional persistent development command; rerun after editing to update.
.\scripts\install-dev.ps1
loop-dev --version  # -V also works
loop-dev --help     # -h or `help` also works
loop-dev help create
```

The build script uses the checkout's pinned Rust toolchain and Cargo's reported
artifact path (including `CARGO_TARGET_DIR`). `-Release` selects the release
profile. It never invokes an installed `loop` or installs dependencies. Running
Cargo alone does not regenerate the embedded Bun worker and asset inventory.

The development installer always rebuilds and copies to `loop-dev.exe` in
`$CARGO_HOME\bin` (default `%USERPROFILE%\.cargo\bin`). It records checkout,
version and SHA-256 in `loop-dev-install.json`, refuses unrecognized/modified
copies or another owning checkout, and leaves `loop.exe` alone. There is no
`-SkipBuild` shortcut. Use `-InstallDir <directory> -NoPath` for an isolated copy
without persistent PATH changes. Without `-NoPath`, it adds the development bin
to user and current-session PATH if needed. Reopen PowerShell to refresh other
sessions, then check `Get-Command loop,loop-dev -All`.

Use `loop` for an installed stable release and `loop-dev` for local source. Their
version numbers alone may match; inspect command paths and the development marker.
`loop-dev upgrade`/`uninstall` refuse unmanaged copies: update by rerunning the
script. To remove development installation, inspect its marker and remove only
its `loop-dev.exe` and `loop-dev-install.json`; keep Cargo's shared PATH entry.
The old installer used `loop.exe` plus `loop-install-source.txt`; those are legacy
development files, not evidence of a stable release. Inspect them before removing
only those two files to switch to the stable installer. No automatic migration
or replacement of a legacy `loop.exe` occurs.

In this source build, run `loop-dev task list --root hello --json` to see
available tasks without evaluating host code. See [task discovery and execution](../../docs/cli.md#discover-and-run-a-workspace-task-source-build)
for terminal controls and scripted use. To compare binaries without replacing
an installation, run `scripts/test-task-routing.ps1 -Binary <absolute-exe> -OutDir <new-directory>`
from a fresh PowerShell process. It creates an external Rust project and records
noninteractive transcripts, including expected failures. Use a prepared Cargo
cache. The script sets offline environment variables for that process.

To test a local desktop host, start at the checkout root and choose an unused
destination outside the checkout.

```powershell
$demo = Join-Path $env:TEMP 'loop-desktop-demo'
loop-dev create $demo --template desktop --language rust --host-source (Get-Location).Path --yes
```

`test-cli.ps1` copies the supplied binary to a temporary directory outside the
repository and tests PATH resolution, version/help/doctor, embedded Rust scaffolding
and managed-upgrade refusal with repository/tool directories absent from PATH.
It leaves its evidence directory. `scripts/test-dev-install.ps1` additionally
runs real isolated install/repeat-update checks, stable-file preservation, and
modified/unmanaged executable rejection without changing user PATH.
These checks do not prove application compilation or native-window execution. For the stronger published-host gate, run
`scripts/test-release.ps1 -Binary <absolute-cli-path>`; it requires the matching
published host, Rust target, MSVC and network access. See
[release prerequisites](../../RELEASING.md#published-versus-prepared).

## TypeScript preview

TypeScript additionally requires Node and Bun. Its starter uses a synchronous
component ABI; upstream P3 async generation is not supported in the pinned tools.
The isolated async WIT probe and its JavaScript limitation are documented in [experiments/wasip3](../../experiments/wasip3/README.md).

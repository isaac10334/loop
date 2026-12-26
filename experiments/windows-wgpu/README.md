# Direct wgpu workload for Windows

Use this experiment to measure a fixed workload before comparing a native Loop host.
Run it from a checkout. The default binary has no Loop crate, window or guest
dependency. It compiles the replay host's [grid passes](../../crates/loop-replay/src/game_host/workload.rs)
and [buffer readback](../../crates/loop-replay/src/game_host/gpu_buffer.rs) directly.
The window modes also share HUD rendering and timestamp collection. The experiment
has its own Cargo workspace and lockfile and is not a release artifact.

The [synthetic shader](src/workload.wgsl) keeps its black background and fixed
marker with no marker uniform. The fixture owns its pixel checks, unrounded timing
reports, input handling, window lifecycle and replay state. The results compare
execution paths, not independently implemented graphics drivers. Offscreen timing
requires strictly increasing pairs. Window timing accepts equal nonzero stamps
for intervals below clock resolution and rejects unwritten or reversed pairs.

On Windows x64 with Rust 1.98.0, MSVC and a Vulkan-capable hardware driver:

```powershell
cargo run --locked --release --manifest-path experiments/windows-wgpu/Cargo.toml
```

Once Cargo dependencies are prepared, add `--offline` to repeat without downloading dependencies.

The 1920×1080 offscreen workload updates a 192×192 vertex grid on the GPU, draws 72,962 indexed triangles, then draws a marker against the first pass's depth. The geometry, index and uniform buffers and both attachments stay resident across frames. Each frame uploads a 16-byte time value. A final color readback checks that the background, terrain and marker were rendered; it is outside the timing interval.

The runner discards 60 warm-up frames and samples 600 frames in batches of three. It reports p50, p95, p99 and worst for CPU encode/submit, the GPU interval from compute start through marker end (if the adapter supports timestamps), and completed batch wall time amortized over the three frames. The latter is a throughput estimate, not per-frame latency. Requested resource bytes exclude driver allocations, pipeline memory and measurement buffers. Window acquisition, present, vsync, resize, input, and loss or restart are not measured here. An offscreen result below 8.33 ms does not qualify Windows frame pacing.

## Proposed next experiment: reusable trusted renderer

**Status: proposal, not implemented or verified.** A renderer author should be able
to run a fixed scene, replace its shader while frames continue, and compare timing
and image evidence without embedding a particular application's scene or policy.
Keep this as a trusted-host experiment; it does not define a guest GPU interface,
rendering engine, or simulation-authority determinism contract. The existing
[bird's-eye GPU direction](../../docs/public/roadmap.md#gpu-integration-direction)
and [browser session ownership](../../packages/host-browser/README.md) describe distinct boundaries.

- **Inputs and ownership:** Pin the fixture, dimensions, format, seed, frame/time
  inputs, shader source and toolchain. A trusted renderer instance owns its device,
  queue, pipelines, attachments and persistent geometry/uniform resources; retain
  them across frames, upload only changed data, and report allocations and uploaded
  bytes. Resize replaces size-dependent attachments only after safe retirement of
  work using the old ones. On failure, loss or stop, reject new work and release
  owned resources after in-flight use is safely resolved; never dispose a sibling's.
- **Shader replacement:** Compile and validate a candidate asynchronously without
  blocking the active pipeline. Associate each request with an instance generation
  and monotonically increasing revision. Publish the newest successful compatible
  pipeline at a frame boundary only if the instance is still active and the request
  remains current; failed, stale or post-disposal completions cannot replace it.
  Keep the last good pipeline on errors and retire superseded resources only after
  submitted work no longer uses them. Begin with WGSL; evaluate WESL only when shared
  shader modules justify its extra build dependency, with pinned compiler and output.
- **Measurements:** Report separate CPU encode/submit and GPU pass intervals for
  compute, scene and overlay when timestamp queries are supported, alongside warm-up,
  sample count, backend, adapter and percentile distributions. If unavailable,
  label GPU intervals unavailable and report CPU and completed-work wall time
  separately; neither is a substitute GPU timestamp nor a presentation latency claim.
- **Image evidence:** Render an offscreen fixed frame and preserve its image, shader
  and fixture digests, adapter/backend/driver, dimensions, format and color-space
  metadata. Repeat on the same pinned environment and compare against an explicit
  golden with a declared per-channel tolerance and allowed differing-pixel count;
  fail on mismatch and retain a difference image. Cross-device floating-point and
  rasterization variation requires separately reviewed baselines or tolerances, not
  an assumption of bit-identical output. Readback and comparison stay outside the
  timed interval.

Acceptance must exercise persistent-resource reuse, a successful replacement, a
failed compile, reversed completion order, and completion after stop or device loss;
verify the old image survives each rejected replacement and another instance keeps
running. Exercise both timestamp-supported and unavailable paths, and demonstrate
that an intentional visual change fails the image comparison. Report the actual
adapter and environment; mock tests alone do not establish real GPU or window pacing.
Portable Components remain a separate future profile: pin the imported interface
and implementation, define explicit grants and resource/queue budgets, and prove
denial, cancellation, device loss and independent disposal before exposing GPU
work to guests. This experiment supplies no such grant.

## Local receipt — 2026-12-11

Windows x64, RTX 3060, NVIDIA 617.42, Vulkan, optimized build with the locked dependencies:

| Interval (ms) | p50 | p95 | p99 | Worst |
| --- | ---: | ---: | ---: | ---: |
| CPU encode/submit | 0.087 | 0.143 | 0.160 | 0.296 |
| GPU compute through marker | 0.074 | 0.075 | 0.076 | 0.076 |
| Completed batches, amortized | 0.133 | 0.175 | 0.217 | 0.256 |

Requested workload resources: 18,644,008 bytes. The initial index upload was 875,544 bytes; frame updates uploaded 16 bytes each. The final readback contained 693,210 terrain pixels and 17,624 marker pixels. Without depth rejection the projected marker would cover about 32,660 pixels. These are single-run measurements, not promises about pacing or driver memory.

The window comparison below controls for presentation separately. Offscreen batch throughput is not a substitute for window cadence.

## Native window fixture

On a Windows desktop session, run:

```powershell
cargo run --locked --release --manifest-path experiments/windows-wgpu/Cargo.toml --features native --bin windows-wgpu-native
```

The fixture renders the same compute and render passes in a Vulkan swapchain. A native egui pass draws the in-window HUD from a keyed frame checked by Loop's Rust semantic surface validator. The Pause/Resume button switches modes; the Show phase checkbox controls the live readout. Use Tab to focus controls and Enter or Space to activate them. Right-click outside the HUD to request pointer capture and press Escape to release it. Moving the captured pointer or holding W changes the animation. Focus loss releases capture and clears held keys. The fixture does not expose a renderer to guest code or register an OS accessibility provider.

Append `-- --smoke` to open two independent viewports. The smoke requires actual frame presentation, resizes the first window in physical pixels, closes and awaits it, observes eight more frames in the second window, then reopens the first with a fresh device and awaits both on exit. Each viewport owns its device, swapchain, depth target, input state and workload. The smoke does not inject keyboard or pointer events, change monitor DPI, force device loss, or measure window pacing. This is an experiment, not a public Loop host kit.

On the RTX 3060 Windows desktop (scale factor 1), the smoke presented both 960×540 windows, rendered three frames in the resized 800×480 viewport, joined that viewport, then observed eight additional sibling frames. A new first viewport presented three frames before both devices were awaited. Input bookkeeping tests cover focus/capture gating and held-key reset; actual OS capture and high-DPI transitions remain unverified.

## Matched 1080p window comparison

On a 1920×1080 Windows display, run the same release executable twice. These modes open a borderless window without changing display settings:

```powershell
$m = 'experiments/windows-wgpu/Cargo.toml'
cargo run --locked --release --manifest-path $m --features native --bin windows-wgpu-native -- --measure direct
cargo run --locked --release --manifest-path $m --features native --bin windows-wgpu-native -- --measure hud
```

Both modes use the same Vulkan swapchain configuration, mesh, depth-tested marker, 60 warm-up presentations, and 600 sampled presentations. The direct mode omits semantic frame construction, HUD buffers and the HUD pass. The HUD mode includes them. The report separates CPU scene/encode/submit, surface acquisition, the present call, and wall time between submissions. The last quantity includes scheduling and display backpressure; it does not measure compositor completion, individual frame latency, or dropped display frames. GPU timestamps bracket compute through marker and, in the HUD mode, compute through HUD. The fixture's payload is 2,055,192 mesh bytes with 16 bytes of scene upload per frame; those counts exclude swapchain and UI allocations and uploads. This compares HUD cost in the fixture, not overhead of an installed Loop host kit.

Local Windows RTX 3060 / driver 617.42, Vulkan FIFO, display reported at 240 Hz, scale 1:

| Mode and interval (ms) | p50 | p95 | p99 | Worst |
| --- | ---: | ---: | ---: | ---: |
| Direct CPU | 0.320 | 0.544 | 0.731 | 5.938 |
| HUD CPU | 0.588 | 0.929 | 1.172 | 6.496 |
| Direct GPU through marker | 0.074 | 0.075 | 0.076 | 0.085 |
| HUD GPU through HUD | 0.084 | 0.085 | 0.085 | 0.089 |
| Direct between submissions | 4.152 | 4.668 | 8.317 | 52.719 |
| HUD between submissions | 4.157 | 4.626 | 5.018 | 11.300 |

The worst intervals exceeded 8.33 ms in both final runs. The smaller GPU intervals do not establish a pacing guarantee.

## Replay and restore without a window

The native smoke runs a fixed command trace through the same integer scene state as the headless executable. The headless executable does not initialize a GPU. Its input files are explicit: a brush pinned by SHA-256, a command trace with at most 1,024 commands, and an optional checkpoint. `--save` writes a new checkpoint; it never overwrites an existing path. The checkpoint binds its scene to the scope label and brush digest, and the result reports both artifact digests and the per-trace capacity. Scope labels are consistency checks, not credentials. Use trusted local paths and storage; this fixture does not authenticate checkpoint authors, manage external effects, or promise power-loss recovery.

Run the cross-process test from the repository root to compare the real native smoke, an uninterrupted headless run, and a headless run split across two processes:

```powershell
$fixture = 'experiments/windows-wgpu'
cargo build --locked --manifest-path "$fixture/Cargo.toml" --features native --bins
& "$fixture/test-replay.ps1" `
  -NativeBinary "$fixture/target/debug/windows-wgpu-native.exe" `
  -ReplayBinary "$fixture/target/debug/windows-wgpu-replay.exe"
```

The test also rejects a wrong brush digest, cross-scope restore, and an attempt to overwrite an existing checkpoint. It leaves receipts and the disposable checkpoint outside the checkout. On Windows, all three paths ended at `phaseMilli: 46, paused: false`. The interrupted path saved a paused scene at phase 30 and reported the same checkpoint digest on restore in a new process.

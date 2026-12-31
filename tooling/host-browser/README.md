# Browser runtime receipts

## Retained controls and windowed notes

Build the packages with `bun run build`, then run
`node tooling/host-browser/retained-chrome.mjs`. Provide `PLAYWRIGHT_MODULE`
(an installed Playwright entry file) and `CHROME_EXECUTABLE` if the defaults
are unavailable. Set `NOTES_SCREENSHOT` to a new PNG path for a capture.
The [browser fixture](retained-page.ts) uses public package exports and an
in-memory collection. It does not install a browser or start a server.

The trusted application gives `createWindowedList` its own scrolling element,
fixed row height, count, a row factory and an inverse key index. The root needs
a definite height, no padding and `overflow: auto`. Each row is a keyed `row`
or `column`. The host positions the rows and sets their accessible position and
count. The app owns edits and the key index. Keep a `nextEvent()` read running,
apply `change` to the model and call `refresh()`. The next frame discards queued
events from the previous revision. Call `dispose()` or abort the supplied signal
to release the observer, listeners and pending frames.

- Only intersecting rows, up to three neighbors on each side by default and
  one focused row outside that window are mounted. `overscan` accepts 0–16.
  Extent is capped at 16 million CSS pixels. A window must still fit the
  512-node, 16-level and 64 KiB limits. Invalid data does not advance revision.
- Focus a row to navigate with arrows, Page Up, Page Down, Home or End.
  Tab enters the editor. Keys inside native controls stay native. Use `focus(i)`
  for zero-based offscreen navigation. The host never receives the full list.
- This check covers 10,000 seeded records, a wheel scroll, resize, native undo,
  selection, repeated teardown and Chrome DevTools Protocol composition matched
  against a plain input. It does not exercise an OS input method or a screen
  reader. Chrome's accessibility tree and DOM position attributes are both
  checked. Retention across different parents depends on browser support for
  `moveBefore`. Older engines fall back to focus and selection restoration.

The final 60 refreshes report structural, text and attribute mutations, live
counts, frame bytes and nearest-rank p50/p95/p99/max milliseconds. `syncMs`
includes row lookup and validation. `throughRafMs` includes the wait for the
animation callback, not display latency. Use a comparable workload before
attributing timing differences to the renderer.

## Component and host acceptance

Run `bun tooling/host-browser/acceptance.ts` after building the current lead-owned
`contracts/document-tool` guests. It bundles public package roots, translates via
the public `@polyengine/translator` API, hashes Component/plan/adapters/output,
relocates the static output, and launches an isolated actual Chrome context through
Node Playwright. No downstream application import, private SDK asset resolver or install is used.
`PLAYWRIGHT_MODULE` and `CHROME_EXECUTABLE` may select existing installations.

The printed output directory contains the receipt, build inventory and screenshot.
`runtimeAcceptancePassed` covers two origins/stop-A-leaves-B, pointer/keyboard/focus,
semantic validation and teardown, genuine async document/CAS/grant races, changed
source bytes/output, runaway worker termination, and actual rendered Component
interaction. Resource/listener/read/worker counters are checked after real joins.
The `semantic-range-pointer-keyboard` case also captures the
[labeled range control](semantic-range.png) in `semantic-range.png` after real
keyboard and pointer changes. These fixture plans are synthetic: they do **not**
prove CLI config evaluation.
Add `--semantic-parity` to run the [shared semantic vectors](../../conformance/README.md#semantic-document-component)
through the public Wasmtime host as well. The gate fails if either replay fails or
the digests differ; `semantic-parity.json` records the matched digest beside the
Chrome receipt. Native input is injected at the checked surface port, not through
WebView2 automation.

The separate test-only worker runs the hostile lifecycle and budget worlds through
the actual public engine. It does not widen the shipped application profile.
Retained-borrow reconstruction must trap before host reads; actual guest-owned drop
must call the host destructor once while a sibling remains usable. The receipt's
`fullComponentConformance` is a separate gate and is currently **false**:
Polyengine 0.6.7 canonical lifting decodes oversized UTF-8 before facade checks.
The raw-engine probe observes encoded lengths at `TextDecoder.prototype.decode`
without changing outcomes. UTF-16/transcode and Latin1 paths also prevent a safe
TextDecoder-only enforcement workaround. Registry `latest` remains
[0.6.7](https://registry.npmjs.org/@polyengine%2Fruntime/latest). No global builtins
workaround, engine patch, private API or falsely named pre-decode check is shipped.
The production worker does bound decoded output **before** cloning to the app.

For cross-runtime byte-call evidence, run
`bun tooling/host-browser/foreground-byte-proof.ts <built-loop-binary>`.
It compiles foreground drafts using the pinned local parser, runs the exact
receipt-pinned Components in the CLI's Wasmtime profile and Chrome, then checks
that the original bytes also work after restoring the previous selection. This
is import-free Component evidence, not browser/native host-kit or semantic UI
parity.

Use `--browser-only` in place of the binary to run without a CLI. Both modes
invoke B again after the invalid edit. Set `LOOP_FOREGROUND_CAPTURE` to an
empty output directory to capture each worker result in Chrome. The screenshots
show the test results after disposal. They do not exercise an editor UI.

For actual evaluated config/installed tarballs, use:

```sh
node tooling/host-browser/cli-chrome.mjs <fresh-relocated-loop.exe> <prepared-project-root> [components]
```

This verifies real pinned plans, relocated static build interaction, two owned CLI
launches, browser readiness, pointer/keyboard, stop acknowledgements, independent
B, fresh restart epoch/state and process exit. It fails on browser/console errors.
Only generated temporary projects may be supplied. The verifier prepares and
installs content-addressed public tarballs; this script does not install anything.
`prepare-component-app.ts <prepared-HK09-browser-components-root>` materializes a
current reviewed inline artifact and ordinary trusted application which receives
its already-composed host/scope/surface and a public worker URL. It modifies only
that explicitly generated test project's app/config/source inventory, never a repo
manifest, package lock or shared contract.

## Trusted browser WebGPU replay

From the repo root, use an existing Node Playwright installation and Chrome. If
needed, set `PLAYWRIGHT_MODULE` to the filesystem path of its `index.mjs` and
`CHROME_EXECUTABLE` to the browser executable. No browser flags or installation
steps are implicit.

```sh
bun run build
bun test experiments/browser-webgpu/replay.test.mjs packages/host-browser/test/gpu.test.ts
bun tooling/host-browser/gpu-smoke.ts --replay
```

The runner serves a browser bundle on loopback and writes a successful run to
`target/browser-webgpu/`. Compare the [receipt](../../experiments/browser-webgpu/receipt.json)
and 1080p frames [before](../../experiments/browser-webgpu/before.png) and
[after](../../experiments/browser-webgpu/after.png) the edit. The recovery probe
checks the orange rim at (707,490) then (949,719) in canvas pixels, allowing
R > 240, 120 < G < 160 and B < 80. These are scene checks, not a cross-driver
PNG identity requirement.

[Fixed inputs](../../experiments/browser-webgpu/replay.mjs) advance one tick per
animation callback, never by elapsed time. Seed `0x4c4f4f50` initializes 8,192
moving particles. The camera reverses direction periodically. At zero-based tick
360 the occluder moves from (860,490) to (1100,720), changing the shadow. One
persistent storage buffer receives one 131,088-byte write per tick (78,652,800
bytes over the sample). The [single render pass](../../experiments/browser-webgpu/scene.wgsl)
recomputes light every frame. The trusted page owns its pipeline and bindings;
[createGpuSession](../../packages/host-browser/README.md) owns the device,
canvas configuration, buffers and optional query set. No WIT import or guest
GPU authority is added.

### Windows receipt — 2026-12-29 local time

Headless Chrome 159.0.8154.113 reported non-fallback NVIDIA Ampere for both
timed sessions. Windows listed one GPU, a GeForce RTX 3060 with driver
32.0.16.1742 (`Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion`).
The run used the 0.3.0 browser host at c7b1468 and the shader above
(SHA-256 with CRLF as measured
`9e3b7d2c18647ea97474eb5d133ddcc907065f91b66130564bd7cbf79ac4ac8f`,
with LF in Git
`2412126d8218ec8c6e4d0d6d1b5697b19b44a9e7c26f4617366466bb8a081ed9`).

The first 1920×1080 frame took **388.9 ms** from the first real adapter request
through queue completion. Acquisition took 328.9 ms, renderer and simulation
setup 49.8 ms, tick zero 1.3 ms, CPU submission 1.0 ms and the remaining wait
7.9 ms. This single cold sample excludes browser launch and navigation.
Playwright started a new browser with its own profile. Driver and OS caches
remained intact.

The [probe](../../experiments/browser-webgpu/page.mjs) destroys the active
device directly and requires the session's loss handler to close it. A new
device on the same canvas draws at 960×540 without timestamp support, resizes
and passes both pixel checks. Aborting that session destroys its device.
A third session starts the seeded replay from scratch and disposes twice
after validation. This exercises intentional loss and reconstruction.
A driver reset and uninterrupted state recovery remain untested.

After 60 warm-up ticks, 600 samples at 1920×1080 gave these nearest ranks.

| Milliseconds | p50 | p95 | p99 | Max |
| --- | ---: | ---: | ---: | ---: |
| Animation callback timestamp gap | 6.0 | 6.1 | 6.1 | 12.0 |
| CPU simulation | 0.5 | 0.5 | 0.6 | 0.8 |
| CPU upload, acquire, encode through submit | 0.2 | 0.3 | 0.4 | 0.7 |
| GPU render pass only | 0.065536 | 0.065536 | 0.065536 | 0.065536 |

Each timed session allocated one 131,088-byte CPU array and an equal-sized
GPU storage buffer. Timestamp queries added two slots, a 16-byte resolve
buffer and a 9,600-byte readback buffer mapped once after sampling. Each draw
creates an encoder, attachment view, pass and command buffer. These counts
exclude browser and driver allocations.

GPU timestamps were coarse, with 110 zero deltas retained. Unsupported
queries yield `gpuPass: null`. Summing `max(0, round(gap / median) - 1)`
estimated one missed callback. Headless Chrome cannot report displayed
drops or scanout latency here. The [earlier run](https://github.com/isaac10334/loop/blob/c7b1468/experiments/browser-webgpu/receipt.json)
used a different browser and cadence. Avoid inferring a regression from
these samples. A failed run exits nonzero and can leave older files in place.

### Selective light replay

After the same build, run `bun test experiments/browser-webgpu` and
`bun tooling/host-browser/gpu-smoke.ts --selective`. The latter writes
`target/browser-webgpu/selective.json` only after the checks pass.

[The comparison](../../experiments/browser-webgpu/selective.mjs) freezes tick
359, changes the camera and two particles independently, applies just the
eight obstacle bytes from tick 360, then restores the entire moving tick.
Above 64 dirty ranges a single full scene write bounds queue calls. Each
frame draws the canvas. Only the obstacle, dimensions and device affect the
[world light map](../../experiments/browser-webgpu/selective.wgsl). Its padding
covers this replay’s integral camera path. Age counts consecutive reused frames.

A 10,368,000-byte budget fits the 1080p map alone. Switching to 720p and back
forces two evictions. Each device owns four fixed buffers, one shader module,
two pipelines and one static lamp upload. The fixture destroys the device,
checks refusal of further work and rebuilds from the CPU snapshot. This
exercises explicit destruction, not physical failure.

A separate device writes the full scene and rebuilds lighting on every frame.
Both use the same deferred shader. All ten canvas readbacks must match pixel
for pixel. Timings in milliseconds separate device and pipeline setup from
frame work through readback. They include synchronization and exclude the
animation callback wait. Pass counts establish skipped work, not a speedup.
The byte limit covers owned light textures only, excluding canvas surfaces,
fixed buffers and driver internals.

### Comparison and next experiments

The [Windows experiment](../../experiments/windows-wgpu/README.md) uses a
different workload: GPU grid updates and a 16-byte per-frame upload. Its 0.133 ms
median completed offscreen batch cost per frame measures throughput. Its FIFO
window submission gaps peaked at 52.719 ms direct and 11.300 ms with HUD. Neither
interval measures browser presentation or guest execution.

For a Rust window today use the linked experiment's `--features native --bin
windows-wgpu-native -- --smoke` command. For a checkout-free host, a binary with
[draft #77](https://github.com/isaac10334/loop/pull/77) supports `loop create demo
--template game --language rust --yes`, then after reviewing the toolchain,
`loop run demo --approve-tools --smoke --screenshot frame.png`. Check `loop create
--help` first: the installed 0.1.1 tested here lists only `component` and `desktop`.
The game-capable binary is not in that installation. Its typed game guest does
not own the Vulkan device or implement this browser scene.

Test shader replacement first, as [proposed in #81](https://github.com/isaac10334/loop/pull/81).
Replay valid → broken → valid WGSL asynchronously. Map diagnostics to source;
publish only the newest live generation at a frame boundary. Preserve the
last-good frame and simulation on error. Bound reuse by shader content, entry
points, layout, formats and pipeline state, not revision. Reject late results
after loss or disposal and retire only after queue completion. One module
does not justify WESL.

# Port two WebGPU workloads to a Loop Component

Can an author dispatch compute, read the resulting bytes and render a triangle
without a host-specific shader? Yes, with a division of work different from
`wasi:webgpu`. The [Rust guest](guest/src/lib.rs) imports
[`loopkit:runtime/gpu@0.1.0`](../../contracts/runtime/wit/runtime.wit), **not**
`wasi:webgpu`. Its [Rust embedder](src/main.rs) owns the readback. This is a
comparison of semantics, not an implementation of the upstream ABI.

## Reproduce on Windows

Use Rust 1.98.0 with `wasm32-wasip2`, `wasm-tools` 1.263.0, a Vulkan device
and a Loop build supporting `run --approve-plan`. From this directory in
PowerShell 7, with the default Cargo target directory:

```powershell
cargo build --locked --release -p ports-guest --target wasm32-wasip2
cargo build --locked -p gpu-ports
$guest = '.\target\wasm32-wasip2\release\ports_guest.wasm'
$verify = '.\target\debug\gpu-ports.exe'
wasm-tools validate $guest
wasm-tools component wit $guest
& $verify pack $guest out
loop compose out/ports.loop.toml
```

`pack` requires a new directory. It packages the guest and the same
[compute](../gpu-cost/src/compute.wgsl) and [triangle](../gpu-cost/src/triangle.wgsl)
WGSL used in the [direct wgpu comparison](../gpu-cost/README.md). It records
exact artifact digests and import bindings. Inspect these inputs before
approving the profile. A digest is not a grant.

```powershell
$approved = Read-Host 'Independently approved lowercase profile SHA-256'
loop run out/ports.loop.toml --headless --offline --frames 2 --json `
  --approve-plan $approved --gpu-for app --rgba out/cli.rgba
& $verify check out/ports.loop.toml $approved out/cli.rgba
```

Use a fresh capture path; check each command's exit code. The embedder runs
the same pinned Component in its own Wasmtime instance, without starting a CLI.

1. **Compute only.** The guest uploads seed 13 and dispatches 64 × 32 groups
   of 8 × 8 invocations. Before advancing the frame, the embedder reads all
   524,288 storage bytes in eight sequential 64 KiB snapshots. It checks every
   little-endian word against CPU arithmetic. The guest's reply contains only
   the seed, never the GPU result.
2. **Triangle.** Seed 71 replaces the old data. The guest dispatches and draws
   six vertices: a near triangle, then a farther full-screen triangle. The CPU
   checks all 512 × 256 pixels of both the embedder and CLI captures using the
   triangle's half-planes at pixel centers. The near triangle must retain the
   new colors; black must fill the rest. Reusing the old seed or disabling depth
   fails the check.

The verifier also requires missing-grant rejection, rejects a summary from a
uniform without `copy-src`, checks the size and one-pending-request limits, and
revokes the instance with a read outstanding. It prints hashes only after the
byte comparisons and denial checks pass. The reported counters precede that
final revocation probe. Full readback is deliberate test overhead.

## Check which pass costs more

The same guest can run two 1920 x 1080 Program v1 profiles offscreen. Each
frame uploads a four-byte seed, dispatches 240 x 135 groups and draws one
full-screen triangle. Pipeline 0 [fills storage](shaders/fill.wgsl) and
pipeline 1 [shades each pixel](shaders/draw.wgsl). Both run the same
[integer recurrence](shaders/hash.wgsl). The first profile assigns 256
rounds to compute and one to the fragment stage. The second swaps the counts,
keeping 257 dependent rounds per pixel and the same final image.

Build the guest and verifier as above. Use a stock CLI with `--gpu-timing`
and a Vulkan adapter with timestamp queries. Create both profiles in fresh
directories and review their pins and bindings before granting GPU access.

```powershell
& $verify pack-compute $guest compute
& $verify pack-render $guest render
loop compose compute/ports.loop.toml
loop compose render/ports.loop.toml
```

Run both with capture off. Keep the JSON for sample counts, query traffic,
dropped samples and CPU costs. The check below compares median microseconds
on the same adapter and rejects a run with fewer than 60 samples per pass.

```powershell
$adapter = $null
foreach ($mode in 'compute', 'render') {
    $approved = Read-Host "Approved lowercase profile SHA-256 for $mode"
    $raw = loop run "$mode/ports.loop.toml" --headless --offline --frames 120 `
        --approve-plan $approved --gpu-for app --gpu-timing --json
    if ($LASTEXITCODE) { throw "Run failed for $mode" }
    $raw | Out-File "$mode/timing.json" -NoClobber -ErrorAction Stop
    $run = $raw | ConvertFrom-Json
    if ($adapter -and $adapter -ne $run.gpu.adapter) { throw 'Adapter changed' }
    $adapter = $run.gpu.adapter
    $t = $run.gpuTiming
    if (!$t.timestampQueries) { throw 'Timestamp queries unavailable' }
    if ($run.gpu.stats.readbackBytes -ne 0) { throw 'Unexpected readback' }
    $c = ($t.pipelines | Where-Object pipeline -EQ 0).gpuUs
    $r = ($t.pipelines | Where-Object pipeline -EQ 1).gpuUs
    if ($c.count -lt 60 -or $r.count -lt 60) { throw 'Too few samples' }
    "$mode on $adapter | compute $($c.p50) us | render $($r.p50) us"
    if (($mode -eq 'compute' -and $c.p50 -le $r.p50) -or
        ($mode -eq 'render' -and $r.p50 -le $c.p50)) { throw 'No cost reversal' }
}
```

Headless runs include startup frames and have no present wait. These timings
measure GPU work offscreen and cannot establish display cadence. For a
separate image comparison, repeat each run without `--gpu-timing` and add
`--rgba` with a fresh path for each capture. Compare the two file hashes.

## Compare the interfaces

Pinned upstream sources: the [imports world](https://github.com/WebAssembly/wasi-webgpu/blob/6a776bada0b66d3dbf9da304a49ff2947ce4e1f8/wit/imports.wit)
and [WebGPU interface][gpu] at `wasi:webgpu@0.3.0-rc.2`, and the separate
[surface][surface] and [WebGPU context][context] at `wasi-gfx:surface@0.2.0`.
The upstream runtime's [compute][compute] and [triangle][triangle] guests
illustrate the operations. This example does not run those guests. To inspect
the declarations independently, put `surface.wit` and `surface-webgpu.wit`
in an empty directory outside the checkout, with `imports.wit` and
`webgpu.wit` under its `deps/webgpu/`. Run `wasm-tools component wit . --json`
there. Compare the `webgpu-imports` world to the actual compiled guest's
imports printed above.

| Operation | Upstream guest | Loop guest and host |
| --- | --- | --- |
| Adapter and limits | `get-gpu`, async `request-adapter` (optional result), inspect features and `gpu-supported-limits`, async `request-device` with requirements. | Host selects Vulkan and opens the device. Guest gets frame dimensions, no feature negotiation or adapter. [Program checks](../../crates/loop-host/src/runtime/graphics/validate.rs) combine device limits with host budgets. |
| Bindings and shaders | Device creates WGSL modules, buffers, samplers, textures, layouts, bind groups and pipelines. Passes can set groups by index with dynamic offsets. | Host approves one program containing WGSL, entry points and resource layouts. Guest selects zero-based indices. One group at index 0 per pipeline, whole buffers, no dynamic offsets. Here `uniform` and writable storage feed compute; render binds the same storage read-only. |
| Views and presentation | `gpu-texture.create-view` accepts a descriptor. A separate surface context can configure a device and format, acquire the current texture and present. | Default full views; offscreen RGBA8Unorm and optional Depth32Float. The host owns any window and presentation. Neither workload opens a surface. |
| Command order | Create encoders, begin/end passes, set pipelines and groups, dispatch or draw, finish and submit command buffers to a queue. | One ordered list per frame. `write` is an encoded staging copy at its list position. Each dispatch or draw forms a pass; the first draw clears. The host validates the whole batch after guest success and before submission. |
| Readback | Guest can copy to a `MAP_READ` staging buffer, await `map-async`, call `get-mapped-range-get-with-copy` and `unmap`. | The guest has no map or readback import. The trusted [instance](../../crates/loop-host/src/runtime.rs) can request one bounded `copy-src` summary, poll for it or capture tightly packed RGBA8. |
| Errors and loss | Method-specific results, compilation info, push/pop error scopes, uncaptured-error stream, device-lost future. | `submit` success means staged, not GPU completion. The host checks grants and handles later validation or device errors. Discard a failed instance; do not assume guest state rolled back. |
| Lifetime and authority | The host supplies the WebGPU import. WIT resources own or borrow handles, with explicit destroy operations on devices, buffers and textures. | Reviewed pins and exact importer grants are separate. No guest device, queue, resource constructor or destroy operation. Session resources persist across frames; revoke to deny further work and drop to retire handles. This does not preempt submitted GPU work. |

These checks do not establish upstream conformance, browser parity, window
presentation, or comparable performance. Running the pinned
[upstream demo driver][driver] separately requires its own runtime build and
`wasm32-unknown-unknown`, not just the P2 target used here.

[gpu]: https://github.com/WebAssembly/wasi-webgpu/blob/6a776bada0b66d3dbf9da304a49ff2947ce4e1f8/wit/webgpu.wit
[surface]: https://github.com/wasi-gfx/wasi-gfx/blob/24615bbdf06f5a55ea6506db4596ed24072d3a6e/packages/surface/wit/surface.wit
[context]: https://github.com/wasi-gfx/wasi-gfx/blob/24615bbdf06f5a55ea6506db4596ed24072d3a6e/packages/surface/wit/surface-webgpu.wit
[compute]: https://github.com/wasi-gfx/wasi-gfx-runtime/blob/5179792bd95b685d4f1decbe5349e0238e6b7a4f/examples/apps/hello_compute/src/lib.rs
[triangle]: https://github.com/wasi-gfx/wasi-gfx-runtime/blob/5179792bd95b685d4f1decbe5349e0238e6b7a4f/examples/apps/triangle/src/lib.rs
[driver]: https://github.com/wasi-gfx/wasi-gfx-runtime/blob/5179792bd95b685d4f1decbe5349e0238e6b7a4f/xtask/src/run_demo.rs

# Headless GPU cost comparison

Run from this directory with a Vulkan adapter. The example has its own Cargo lock
and uses `loop_host::runtime::graphics` with the `loop-gpu` feature. No Loop executable
or window is involved.

```sh
cargo test --release --locked -j 3 -- --include-ignored
cargo run --release --locked -j 3 > measurement.json
```

The release binary opens one device and runs three routes in order: direct wgpu,
one `Session::submit` per sample, then one submit per command. Each uses resident
resources and the same WGSL. Each sample uploads a changing four-byte seed and
computes 512 × 256 RGBA words. The draw cases render the near triangle **before** a
farther full-screen triangle. Without depth, the far triangle would erase it.

- `ComputeSummary` dispatches without drawing and polls a 16-byte buffer snapshot.
- `DrawSummary` adds the draw and reads the same four words. An untimed full capture
  checks that the last draw produced the expected image.
- `DrawCapture` instead waits for all 524,288 RGBA bytes on every sample.

The CPU independently checks every primary read outside the timing interval.
`lastReadSha256` hashes the last read, not the entire compute buffer. After 20 warmups,
each case reports 120 nearest-rank samples in microseconds. `hostSubmitUs` measures
wall time through enqueue, including command construction and any backpressure.
`throughReadUs` starts at the same point and ends when bytes are available. The
extra readback submission is excluded from `submitCalls`.

`gpuQueueSpanUs` uses a separate replay with GPU timestamps in submissions bracketing
the work. It includes queue gaps and host submission delays, **not** isolated shader
time or the final readback. It is null without encoder timestamp support. Setup and
teardown are one-off wall times; the fixed order can warm driver caches for later
routes. Logical resident bytes exclude driver allocations, probes and staging. These
are serialized latency comparisons, not presentation rates or Component call costs.

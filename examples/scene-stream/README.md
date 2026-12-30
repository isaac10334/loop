# Stream an indexed course through a Component

Use a 256 KiB transfer slot to replace a 5,600,000-byte mesh under the default
4 MiB upload ceiling. Generating each range on demand cut guest linear memory
by 76% in this fixture. Pooling the full course retained its high-water mark.

The [standalone Rust Component](guest/src/lib.rs) uses the same wasm32-wasip2
toolchain as the [resident gallery](../resident-pass/README.md). Its only live
imports are a timing marker and a byte sink. The [example host](../../crates/loop-host/examples/scene_stream/source.rs)
uses Wasmtime and the public [Program v1 session](../../crates/loop-host/src/runtime/graphics/README.md).
This is an embedding example with fixture-specific WIT. It changes no CLI
profile or shared contract. Only run the reviewed fixture and shader.
The host traps unbound imports and applies the stock 64 MiB linear memory
and 100 million fuel per range. The guest never receives a device.

## Reproduce

From the repository root with Rust 1.98, the wasm32-wasip2 target, cached
locked dependencies and a Vulkan adapter, run in PowerShell 7. Stop on error.

```powershell
$guest = 'examples/scene-stream/guest/Cargo.toml'
$out = Join-Path $env:TEMP ("scene-" + [guid]::NewGuid())
cargo test --locked --offline --manifest-path $guest --target-dir $out
cargo build --locked --offline --manifest-path $guest --target-dir $out --release --target wasm32-wasip2
cargo test --locked --offline -p loop-host --all-features --example scene_stream
cargo rustc --locked --offline -p loop-host --all-features --example scene_stream -- -C opt-level=3
& ./target/debug/examples/scene_stream.exe "$out/wasm32-wasip2/release/scene_source.wasm"
```

## Replacement and recovery

Each vertex packs position and color as eight little-endian floats, followed
after the vertex array by little-endian u32 indices. The two courses have
150,000 vertices and 200,000 indices or 3,000 vertices and 4,000 indices.
The shader fetches indices from storage for a direct draw of complete triangles.
One triangle covers the 16 × 16 target and repeats when indices wrap. The rest
are offscreen to isolate transfer costs.

[Each frame step](../../crates/loop-host/examples/scene_stream/run.rs) consumes
one credit. A pending list blocks further pulls without spending guest fuel.
The host admits dimensions and byte counts before requesting data, checks
the lifted list length before copying, then validates finite floats and index
bounds before upload. Only the final step draws. Dropping the job discards
its cursor and any queued range. The next job overwrites the inactive slot
from zero or seeds it with a full GPU copy of the published payload for an edit.
The [renderer](../../crates/loop-host/examples/scene_stream/gpu.rs) reuses both
pipelines and slots. Rebuild the session after device loss.

The executable checks pressure and resume, cancellation with queued and
submitted work, an over-budget replacement and a non-finite second chunk.
Readback checks the last good frame and compares a fresh Component restart
with uninterrupted output. A sweep streams 20 logical tiles (112 MB) through
two slots before revisiting the evicted original. Tiles differ in vertex color.
Four edits each transfer bytes [0, 32) and a four-byte header, with 22.4 MB
of GPU copies total. Native guest tests compare complete bytes across modes.

## One Windows run on an RTX 3060, Vulkan

Each mode starts a fresh store and session, reloads the large mesh 100 times,
then switches courses 100 times, starting small. Fresh regenerates a new full
buffer, pooled reuses it and stream generates only the requested range.
All three send the same bounded lists. Timings include the first sample.
The loop drives frame steps back to back without pacing. Times are CPU wall
time through submission, including queue waits. GPU execution, presentation,
driver allocations and process RSS are unmeasured. The guest is release-built,
the example optimized and its dependencies built with the dev profile.

| Mode | Reload p50 / p95 / p99 / max (ms) | Switch p50 / p95 / p99 / max (ms) | Peak linear bytes | Peak range fuel | Total range fuel |
| --- | --- | --- | ---: | ---: | ---: |
| Fresh | 8.767 / 9.483 / 9.882 / 18.486 | 0.522 / 9.188 / 9.558 / 9.964 | 6,946,816 | 23,614,027 | 4,373,201,493 |
| Pooled | 8.582 / 9.133 / 9.957 / 18.624 | 0.514 / 9.065 / 9.486 / 9.940 | 6,946,816 | 23,614,018 | 3,807,534,780 |
| Stream | 8.403 / 8.735 / 9.918 / 19.917 | 0.493 / 8.570 / 8.777 / 9.593 | 1,638,400 | 1,337,137 | 3,552,875,463 |

Each mode transferred 845,600,000 payload bytes plus 800 header bytes.
Peak application queue depth was one. The host list slot and command staging
each retained 262,144 bytes. Logical resident resources totaled 11,201,032
bytes. The session permits three in-flight submissions. The separate fault
run reached 1,703,936 guest bytes when starting small.

Stage totals in milliseconds over each 200-operation run follow the printed
`stages_ns` order for the first seven rows. Marker intervals include call
overhead. Lowering includes guest pointer and length handoff and Wasmtime's
list descriptor lift. The next interval measures checking and borrowing the
byte view. The owned copy is timed separately.

| Stage | Fresh | Pooled | Stream |
| --- | ---: | ---: | ---: |
| Call entry and scratch allocation or reuse | 74.61 | 56.79 | 47.57 |
| Generation | 513.89 | 514.53 | 515.18 |
| Guest list allocation and copy | 42.79 | 43.69 | 27.09 |
| Canonical lowering through callback entry | 8.04 | 8.06 | 7.73 |
| Lifted byte view | 1.70 | 1.70 | 1.65 |
| Host slot copy | 22.16 | 21.63 | 19.41 |
| Return and cleanup | 22.43 | 22.44 | 21.69 |
| Payload validation | 46.78 | 46.58 | 46.20 |
| Upload including staging and submission | 577.74 | 575.67 | 570.67 |
| Of which command staging copy | 20.75 | 20.58 | 19.15 |
| Publish | 37.35 | 37.68 | 36.07 |
| Guest reset and store drop | 0.37 | 0.33 | 0.14 |
| GPU session drop after readback | 29.43 | 21.71 | 22.21 |

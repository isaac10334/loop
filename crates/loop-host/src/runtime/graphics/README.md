# Reviewed, resident GPU programs

Enable the `loop-gpu` feature of `loop-host` and import the types from
`loop_host::runtime::graphics`. Offscreen use does not require `presentation`.

Use `Session::new(&program, budget)` and `submit(&commands)` without a graph,
Component or window. `from_device` accepts a compatible host-owned device/queue.
A session owns its allocations, group layouts, pipelines and offscreen output;
the embedding host owns permission and device recovery. Never reuse resource
indices across sessions. This is an experimental source API, not a shader sandbox.

See the [resident gallery](../../../../../examples/resident-pass/README.md) for a
linked renderer that consumes stream-v1 proposals from an authored game.
The [scene streaming example](../../../../../examples/scene-stream/README.md)
replaces a 5.6 MB indexed mesh across batches and keeps the previous frame
visible if the replacement fails validation.

## Program v1

### Measure a fixed program

Use `Instance::launch_with_gpu_timing` for a headless run or set
`presentation::Options::gpu_timing` on Windows. Both require the usual
profile approval and importer grants. The host requests only the optional
timestamp feature. The guest receives no new imports or counter access.
Use a separate run for capture, live editing or instance replacement.

Each dispatch or draw, direct or indirect, contributes one duration to its
zero-based pipeline index. A batch can resolve its first 64 pairs. Four
reusable slots each own a query set and two 1 KiB buffers. Resolution shares
the program submission. The host polls without waiting and reads 16 bytes
per pair asynchronously. `queryBytes` counts these copies separately from
image and buffer readback. Headless callers collect once with
`finish_gpu_timing`. Windowed teardown uses the existing queue drain.
Dropping the session retires outstanding mappings.

For the headless CLI, `gpuTiming.pendingSamples` counts individual timestamp
pairs whose mapping result was still unavailable at the final nonblocking
poll. It is a subset of `droppedSamples`. Subtract it to find all other
losses. For example, six dropped with six pending means no other losses
were observed. Those six durations are still missing. Unsupported timestamp
queries yield zero pending pairs. An absent field in an older or windowed
report means the breakdown is unavailable.

Rust callers can use `finish_gpu_timing_with_pending` instead of
`finish_gpu_timing` to receive the same summary and the pending count.
Either call consumes the report. Neither waits for late results.

Check `timestampQueries` first. If false, CPU measurements continue and
every attempted pass counts as dropped. Full slots, excess passes, failed
mappings, reversed timestamps and pairs still pending at collection also
increase `droppedSamples`. A failed mapping retires its slot for the rest of
the run. Check `retiredSlots` for this loss of capacity. Distributions retain
the latest 16,384 observations
each. Zero count means unavailable. Windowed timing skips warmup frames.

* `uploadUs` measures staging allocation and CPU copies for uploading batches.
  Use `writeBytes` and `copyBytes` for logical transfer volumes.
* `queueWaitUs` measures each existing wait for in-flight capacity, including
  calls that return immediately. `submitUs` covers host queue submission.
* `gpuTiming.frameCpuUs` covers guest execution through command commit,
  including those costs. The outer desktop `frameCpuUs` also includes host
  work through presentation. Compare `acquireUs` and `gpuTiming.presentWaitUs`
  for surface acquisition and the FIFO present call. Headless runs report
  null for present wait. None of these counters establishes scanout.

See the [weighted comparison](../../../../../examples/gpu-ports/README.md#check-which-pass-costs-more).

### Describe the program

The stock runner accepts UTF-8 JSON. This complete example draws a solid color
when the guest submits `draw` with pipeline 0, three vertices and one instance:

```json
{
  "version":1, "width":32, "height":24,
  "buffers":[],
  "shaders":["@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f { let p=array(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3)); return vec4f(p[i],0,1); } @fragment fn fs()->@location(0) vec4f { return vec4f(1,0,0,1); }"],
  "pipelines":[{"kind":"render","shader":0,"vertex":"vs","fragment":"fs","bindings":[]}]
}
```

All indices are zero based. A compute pipeline instead uses `"kind":"compute"`,
`"entry":"main"`, `shader` and `bindings`. Pass counts are workgroups, not threads.
Write all shaders and entry points in the application. Match WGSL layout, access,
minimum sizes and alignment. Group 0 takes whole resources. Example binding:
`{"type":"storage","binding":0,"buffer":0}` for compute read/write, then
`{"type":"read-only-storage","binding":0,"buffer":0}` in the render pipeline.
Declare the backing buffer as `{"size":4096,"usage":["storage","copy-dst"]}`
for uploads. Other usage strings: `uniform`, `copy-src`, `indirect`. Uploads and
buffer copies use aligned byte offsets/sizes. Zero initialization is not evidence
that the application produced valid indirect arguments. Reject aliases rather
than reading and writing the same texture in a pass.

Optional `textures` are `{"size":[32,24,8],"usage":["storage","sampled"]}`
with full RGBA8Unorm default views (depth 1 for 2D); `samplers` contains `nearest`
or `linear`. Binding types `texture`, `storage-texture`, `sampler` take a `texture`
or `sampler` index as appropriate. Render to linear RGBA8; `"depth":true` enables
shared Depth32Float with less-than testing. `output()` exposes the result to a
trusted presenter. `read_rgba8()` synchronizes and removes row padding. Keep it
off the normal presentation path. `request_summary` accepts one outstanding
bounded copy; `poll_summary` returns `None` while it is pending.

## Program v2 on native Vulkan

Select `"version": 2` in a separately pinned program. Keep the same command
ABI. Each batch that draws must issue one or more scene draws followed by
exactly one display draw. Upload-only and compute-only batches can still stage
work. The host rejects missing, repeated and out-of-order resolves before
encoding any command. The same rule applies to indirect draws.

- Scene pipelines write a shared RGBA16Float linear target. Use finite values
  within half-float range. The first draw clears transparent black. With
  `"depth": true`, depth ranges from 0 to 1 after division by w. The first depth
  draw clears Depth32Float to 1, then strictly smaller depths win and write.
  Projection and world units belong to the author.
- The display pipeline binds `{"type":"scene-color","binding":0}` as a sampled
  `texture_2d<f32>` in its fragment entry. It cannot enable depth or write
  back into the scene. Cover the cleared RGBA8Unorm output with a fullscreen
  triangle. Review the shader for one exposure, tone map and display transfer.
  Validation checks binding use and pass order. It cannot prove the color math.
- The Windows presenter selects BGRA8Unorm or RGBA8Unorm to preserve encoded
  values. An sRGB-only surface fails explicitly. If allocation or presentation
  fails, discard the session and separately approve a compatible program.
  There is no silent precision downgrade. Use v1 for the browser adapter.

Allow eight extra logical bytes per pixel for the scene until session drop.
The [calibrated gallery](../../../../../examples/resident-pass/README.md#check-linear-light-and-presentation)
shares its material, haze and display functions between the scene and test chart.

## Compose a native pass graph

A trusted Rust embedder can use [graph::Graph](graph/mod.rs) for up to 64
ordered compute and raster passes. Review the graph and WGSL together.
This API reuses the native session, budgets and queue. It has no guest
command port, browser implementation or stock JSON loader.

1. Supply a version 1 resource table with WGSL and an empty pipeline list
   in `base`. Declare uploadable buffers in `inputs`. They start at zero
   and shaders can only read them. Keep authoritative data for recovery.
2. Define up to 32 targets. `Hdr` uses RGBA16Float, `Color` uses RGBA8Unorm
   and `Depth` uses Depth32Float. Select one mip and array layer per 2D
   view. Budget every level and layer, twice for history. Produce each mip
   explicitly. Write `View::Output` for RGBA8 presentation.
3. List group-zero ports in binding order. Use `Write` for fresh storage,
   `ReadWrite` to update an earlier result and `Store` for a write-only
   RGBA8 texture. Reads, indirect arguments and color loads need earlier
   producers. Validation rejects cycles and repeated references to a
   resource within a pass. A history slice can sample its previous
   allocation while writing the current one. History starts at zero and
   swaps only on accepted submissions.
4. Draw triangles with one vec4f fragment output per color attachment.
   Use three vertices for a fullscreen triangle. Colors clear to transparent
   black unless loaded. Optional straight-alpha blending applies per target.
   Depth clears to one and writes on a strict less-than test.
5. Call `validate(budget)` for structural and WGSL checks. Call `open` or
   supply a matched device and queue to `from_device`. Check adapter support
   before choosing a profile. To prohibit indirect work, disable it in the
   budget and select a separately reviewed direct schedule. Validation
   cannot prove shader coverage, runtime cost or generated counts.
6. Submit `frame(&writes)` with aligned `Command::Write` ranges or an empty
   slice. Uploads and passes share one command budget and submission.
   Use `request_summary` and `poll_summary` for one pending snapshot up to
   64 KiB. On loss or resize, drop the session, rebuild and replay inputs.
   The host owns loss notification and any retained views. Retire delayed
   uploads with their session. Recheck the current grant and replacement
   device limits before replaying the last committed snapshot. Leave the
   graph closed if either check fails. Start with empty temporal history.

The [Vulkan comparison](../../../tests/graphics_graph.rs) compacts four
resident pages, dispatches into a 3D texture, draws two HDR targets with
depth, blends a translucent pass, resolves history and adds a UI strip.
It compares every channel against a CPU render within one byte, runs a
direct profile without history and destroys a device with a pending summary
before replay. Host timings include blocking capture and exclude presentation.

The [recovery test](../../../tests/graphics_graph/recovery.rs) evicts a page
and interrupts its replacement between payload upload and header publication.
It alternates a same-device resize with explicit Vulkan device destruction
for three cycles. Each rebuild reads four page intensities from disk and
compares the first frame with a cold render and the CPU reference. A weak
session handle prevents a delayed header from reaching the new graph.
The test also denies indirect work under a changed budget and requests a
device with zero storage buffers per shader stage to exercise refusal.

Each retirement must finish within five seconds. The test checks wgpu
registries for live resources after each cycle. It measures host teardown
and deliberate destruction, without inducing a driver reset or measuring
physical VRAM reclamation.

```sh
cargo test --locked -p loop-host --features loop-gpu --test graphics_graph -- --include-ignored --nocapture
```

### Replace a running graph and Component

Use [reload::Renderer](graph/reload.rs) when a CPU-only application returns
a complete checkpoint from each frame. The trusted host maps that response
to graph input writes. The application receives no GPU, lookup, controller
or pointer grant. The stock presenter and its profile format stay unchanged.

1. Review the linked profile and graph together. Record both digests from
   `Pins::measure` in host policy. The graph digest covers this version's
   serialized Rust descriptor, including WGSL. Pass a matched device and
   queue to `Renderer::from_device`. Supply a thread-safe callback that
   checks the exact pair against current approval on every call.
2. Choose an eight-byte ASCII alphanumeric checkpoint tag. The decoder
   must check the entire payload and produce all writes needed to start
   with zeroed resources and empty history. Keep it free of side effects.
   The tag identifies a schema. Only review and application tests can
   establish that a guest restores it correctly.
3. Fill in events on `input()` and call `frame`. Only the initial input
   may carry a saved checkpoint. The owner can copy `checkpoint()` after
   success. The renderer never writes a save or updates approvals.
4. Call `stage` with captured inputs. One worker admits the same profile
   scope with a replaceable root digest, launches a fresh Component and
   builds the approved graph. Both graphs together must fit the resident
   byte limit. Allow memory for two Wasmtime instances. Unchanged shader
   modules and matching pipelines can be shared. Each generation owns its
   bindings, output and history.
5. At a frame boundary call `try_apply` with the next input. On `Ok(false)`
   keep running `frame` with that input. On `Ok(true)` the trial consumed it.
   The trial resumes the latest committed bytes, waits for its queue fence
   and rechecks approval before publishing. The wait also covers earlier
   graph work and can stall the boundary. Release external views and submit
   presentation work on the same queue before the trial.
6. A rejected edit leaves the active guest, output and checkpoint intact.
   Call `frame` with the unconsumed input to continue. Active revocation,
   a failed active frame or a trial fence failure stops the renderer.
   On device loss discard it and follow the recovery procedure above.
   Drop joins the worker and attempts to drain outstanding submissions.

The [reload test](../../../tests/graphics_graph/reload.rs) checks tagged
state, rendered pixels, pipeline builds and live wgpu handles. Its timings
cover host submission and a fenced trial on a small offscreen graph.
They exclude presentation and cannot establish desktop frame pacing.

## Admit a reviewed application

Run `loop compose PROFILE --output linked.wasm` when an artifact changes.
Review the profile and pin the complete receipt independently. The linker checks
every reachable Component digest and binding. The program digest covers inline
WGSL, linked functions, layouts and selected entry points. Neither version has an
external shader resolver. Review source provenance at build time. The runtime
can verify only the resulting bytes. The receipt's `gpu` field reports residency,
entry points, fixed workgroup sizes and an empty required-feature list.

Call `Instance::preflight` with the immutable `Linked` snapshot, approved profile
digest, exact importer grants, requested `Limits` and host ceilings. Pass the
same inputs to `Instance::launch_with_limits`. Launch checks them again and
checks the selected adapter and device. A request above the smaller of stock
and host ceilings fails with requested and available counts. A preview grants
nothing.

Both hosts admit core WebGPU only. They reject optional feature requests and
limit group 0 to slots 0–15. Naga checks entry stages, transitive resource uses,
access and minimum binding sizes. The browser checks the pinned reflection
against the program and its own limits. Actual command and upload counts are
known only at submission. Both hosts check the batch before encoding.

Wasmtime checks initial memory and limits growth to 64 MiB per linear memory.
Start and each frame receive up to 100 million fuel units each. Browser
translation provides neither fuel metering nor an equivalent memory limiter.
Review the application and shaders. Components receive only their granted
ports. Approved WGSL reaches the driver. Logical bytes exclude driver overhead.
Revocation prevents future work and cannot recall submitted commands. Drop
the native instance or dispose the browser runtime after device loss.

Default native limits: 256 MiB logical resident resources, 4,096 commands,
4 MiB uploads, 256 MiB copies, 2²⁴ direct groups and 2²⁶ direct vertices per
batch, three in-flight submissions. Guest ABI transfer limits can be tighter.
Shader cost and GPU-generated arguments are **not** metered. `Budget` lets a
trusted native host disallow indirect commands. Review programs, especially
shader loops and indirect producers. No untrusted shader or driver isolation.

`shader::Field` links typed, partially bound WGSL functions using Naga. Use
`shader::Live` to track revisions, stage an edit and rebuild affected pipelines.
The session retains the last valid pipelines on a rejected edit. For independent
fully linked modules use `Session::replace_shader`. Change ordinary parameters by
writing a buffer, not by recompiling. These are trusted host operations. The guest
cannot replace the approved program. Rebuild the session after device loss.

## Compare sparse compute with CPU replacement

Run the [native example](../../../examples/sparse_pages/main.rs) from the checkout.
The tests need no adapter. The paired run needs Vulkan with compute, indirect
execution and vertex storage. It checks those capabilities and the host budget
before creating the compute session. The direct session disables indirect work.

```sh
cargo test --locked -p loop-host --features loop-gpu --example sparse_pages
cargo run --locked -p loop-host --features loop-gpu --example sparse_pages
```

Four 32 × 32 tiles each hold up to 1,024 cells. A revision can replace a
tile with 1, 2, 4, 8, 16 or 32 cells per side. The [producer](../../../examples/sparse_pages/generate.wgsl)
writes one record per cell and six vertices per cell into the draw count.
Each page owns a fixed range and one argument record. All dispatches finish
before the [draws](../../../examples/sparse_pages/draw.wgsl) consume those ranges.
Shrinking a page leaves its old tail unreachable. The cell buffer has neither
upload nor readback usage. Only the two compiled-in shaders run.

The run grows one tile, redraws without edits, then shrinks it. Expect 64, 16,
0 and 16 upload bytes versus 21,760, 37,120, 37,120 and 20,800 for a CPU rebuild
and direct draw. Timings measure CPU generation and submission, excluding the
subsequent asynchronous 64-byte argument check and blocking pixel comparison.
They include driver overhead and do not measure GPU execution. The run also
destroys its own device with a summary pending, checks the loss notification,
drops the session and regenerates all four pages from the last logical revision
on a fresh device. This exercises deliberate destruction, not a driver crash.

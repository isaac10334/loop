# Run one WIT provider in Rust and TypeScript

Build two Components for [sample:measure/provider@1.0.0](../../contracts/measure/wit/scale.wit)
and run each in Wasmtime and offline Chrome. The `sync-data@1` profile here
exports only `sample:measure/scale@1.0.0`. It has no imports or retained handles.
`double` returns twice its unsigned input or the original input as a typed
overflow error. The [Rust guest](rust/src/lib.rs) implements the generated
trait with `checked_mul`. The [TypeScript guest](typescript/guest.ts) checks
its export against the generated declarations and throws the input on overflow.
The jco binding turns that throw into the WIT error branch.

## Build and run

Start at the repository root on Windows x64 with the [contract authoring
tools](../contract-author/README.md#run-the-proof), including the absolute
`LOOP_MOONBIT_TOOLS` cache path. Install the locked Bun dependencies and
prepare Node, stable Rust with `wasm32-unknown-unknown`, Playwright and Chrome.
If needed, set `PLAYWRIGHT_MODULE` to Playwright's ESM entry (`index.mjs`) and
`CHROME_EXECUTABLE` to the browser executable. Fetch the guest dependencies
once with network access.

```powershell
cargo +stable fetch --locked --manifest-path examples/measure-provider/rust/Cargo.toml --target wasm32-unknown-unknown
```

Use a fresh output path. The browser adapter also needs the pinned
`wasm-tools` on `PATH`.

```powershell
$env:PATH = (Join-Path $env:LOOP_MOONBIT_TOOLS 'wasm-tools-1.263.0-x86_64-windows') + ';' + $env:PATH
$out = Join-Path ([IO.Path]::GetTempPath()) ("measure-" + [guid]::NewGuid())
bun tooling/measure-provider.ts $out
$hostTarget = Join-Path $PWD 'target/measure-provider-host'
cargo build --locked --release --manifest-path examples/measure-provider/host/Cargo.toml --target-dir $hostTarget
if ($LASTEXITCODE) { throw 'Host build failed' }
$hostExe = (Resolve-Path "$hostTarget/release/measure_provider.exe").Path
node examples/measure-provider/run.mjs $hostExe $out
```

Keep `$hostTarget` across runs. Set it to a different local cache directory
if needed. The [standalone host](host/Cargo.toml) compiles the
[same example](../../crates/loop-host/examples/measure_provider.rs)
with optimized Wasmtime and parallel compilation. It skips Loop's desktop,
transport and GPU dependencies. Each guest still starts with a fresh engine.
The CLI and its build profiles are unchanged.

For host-only changes, repeat the Cargo build and runner on the existing
`$out` to compare identical input bytes. For a new guest, contract, generator,
toolchain or release check, build fresh artifacts as above. Record the host
profile when comparing times.

The [builder](../../tooling/measure-provider.ts) packs one local release,
builds `rust.wasm` and `typescript.wasm`, and records the release pin, tools,
source, binding, vector and artifact digests in `artifacts.json`. The
[generator](../../tooling/contract-release/author.ts) sorts independent
MoonBit extern helpers for repeatable binding bytes under
`wit-bindgen@0.64.1+ordered-ffi.1`. MoonBit contributes generated files only.

The [runner](run.mjs) checks the vector digest against the build receipt
before starting either host. It sends the checked bytes to Wasmtime on
standard input, uses the same cases in Chrome and prints JSON.
Both adapters must reject a v2 export,
a clock import and an incorrect artifact digest. Each accepted guest must
return 42 for 21, pass all five [vectors](../../contracts/measure/vectors.json)
on the same instance, and refuse calls after disposal. A trap fails the run.

## Switch providers on a running consumer

Use the same local build and trusted `artifacts.json` from the commands above.
The standalone Cargo build produces a second binary alongside `measure_provider`.

```powershell
$bridge = (Resolve-Path "$hostTarget/release/bridge.exe").Path
node examples/measure-provider/bridge.mjs $bridge $out
```

The [runner](bridge.mjs) compiles [one consumer](consumer.wat) with
`wasm-tools` 1.263.0 and pins its SHA-256 to
`403dba1b95786e4067c6cf50fb1fd57ca088154b925ac59fc594d2e57a1196c5`.
Each host instantiates it once. Its `run` export calls the sole import,
`sample:measure/scale@1.0.0.double`. Only the host can select `rust`,
`typescript` or the built-in `trusted` implementation. The runner checks
the actual dispatch name and all five tagged results per selection against
the checked-in contract vectors. Hosts receive only the inputs.

[Wasmtime](host/src/bin/bridge.rs) inspects Component types and uses a
separate store and empty linker per guest provider. The
[Chrome adapter](bridge-browser.mjs) validates each original Component and
its extracted WIT before jco drops the version from the import key. It creates
separate instances with empty provider imports in one offline worker. The
runner exercises wrong versions, signed parameter substitution, an extra
clock import and an incorrect artifact pin. The local receipt is trusted
build input. This example makes no publisher or registry trust decision.

Each host reserves at most one call, bound to its original input and provider.
An ambiguous or missing selection and a [trap during startup](trap.wat)
leave the current provider available. A successful switch lets the reserved
call finish on the old instance and refuses further use of the old ticket.
Closing cancels an unused reservation. Wasmtime drops stores and limits fuel.
Chrome releases the dispatch functions and terminates the worker, with a
30-second deadline for the whole worker. This synchronous example switches
between admission and execution. It cannot interrupt an executing browser
call independently or transfer state between providers.

## Developer timings

On Windows x64 with 20 logical processors, the standalone release build
took 3 min 23 s with a cold Cargo target and locally available dependencies.
An unchanged build took 0.22–0.27 s. Keep this cache for repeated runs.

With the guest bytes pinned below, one run of the full matrix took 8.22 s
excluding artifact and host builds. Wasmtime compiled the 11,555,902-byte
TypeScript Component in 1.753 s, instantiated it in 2.61 ms and completed
the first call in 0.27 ms. A previous workspace debug run spent 214.807 s
compiling those same bytes. These are single observations under different
host profiles and machine loads. They measure Wasmtime compiling an existing
Component, separate from TypeScript compilation and jco componentization.

## Earlier Windows x64 debug run

These are individual observations in milliseconds. Cold time includes
instantiation and the first call. Warm time covers all five subsequent calls.
Compilation is separate. Chrome compiles translated core Wasm and includes
worker messaging in call times. Before that, jco translation took 140.7 ms
for Rust and 2,662.6 ms for TypeScript. Bytes refer to the original Component.

| Guest | Component bytes | Host | Compile (ms) | Cold (ms) | Warm × 5 (ms) |
| --- | ---: | --- | ---: | ---: | ---: |
| Rust | 20,582 | Wasmtime | 169.5504 | 0.3215 | 0.0394 |
| Rust | 20,582 | Chrome | 0.6 | 0.9 | 0.6 |
| TypeScript | 11,555,902 | Wasmtime | 88,719.2778 | 2.0530 | 0.1574 |
| TypeScript | 11,555,902 | Chrome | 8.9 | 12.0 | 1.2 |

Both hosts ran the same bytes for each guest. The local release and
Component SHA-256 digests for this run were

- Release `36bd4c9f042b756a5e5a11c74f6ad72d7a6e06ea39a14ae12bb2ff33dd0ed23f`
- Rust `f54abbaea5b083ba81ead525131bb1881b49d990b4d3329ead9a9ed722955247`
- TypeScript `db6fd818483534d69ca9885dc0a0722165bdd8c9a2f6a203e0bf156e6cf9881e`

The [debug host](../../crates/loop-host/examples/measure_provider.rs) used
Wasmtime 48.0.0 with Cranelift optimization off, two billion fuel units per
store and 512 MiB per memory. The [Chrome adapter](browser.mjs) used Chrome
159.0.8154.113 and a dedicated offline worker with a 30-second deadline.
It verifies the translated files and checks that the worker closed.

This run covers rustc 1.98.1 and TypeScript 5.9.3 compiled through
`jco@1.15.2 componentize --disable all` for this synchronous world.
A separate QJS 0.4.4 trial exposed an extra `init` export and returned
`ok(2147483648)` where the contract required `err(2147483648)`. It failed
qualification. Other TypeScript toolchains, resource lifetimes and async
calls need their own evidence.

## Can a Component render a stereo block in time?

Keep this Component on a render worker. The [offline host](host/src/bin/audio_block.rs)
met the 128-frame budget in this run, but lifting each result allocated a vector.
The simulated callback takes a complete block or writes silence. It never enters
Wasmtime, waits for a producer, allocates, logs or opens a device.

From the repository root with wasm-tools 1.263.0 and the Rust host cache above,
run the fixed [gain fixture](host/gain.wat) with these commands.

```powershell
$guest = Join-Path $env:TEMP ("gain-" + [guid]::NewGuid() + ".wasm")
wasm-tools parse examples/measure-provider/host/gain.wat -o $guest
wasm-tools validate $guest
cargo run --locked --release --manifest-path examples/measure-provider/host/Cargo.toml --target-dir $hostTarget --bin audio_block -- $guest
```

On 2026-12-29, Windows x64, i7-12700F, rustc 1.98.0 and Wasmtime 48.0.0
produced these nearest-rank times in microseconds. Each path warmed up for
2,000 blocks then ran 100,000 back-to-back. A miss exceeds 128/48,000 s
(about 2,667 µs). The Component used one fixed 64 KiB page and 20,000 fuel
per call. Its SHA-256 was
`bcef0119e94854cc64f5d5c368224f441e47ada3183db6a9f264395ad8ceaa7a`.

| Path | Median | p99 | p99.9 | Worst | Misses | Allocations/block | Copies/block |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native | 0.3 | 0.3 | 0.4 | 43.2 | 0 | 0 | 1 |
| Component | 0.9 | 1.0 | 1.6 | 92.9 | 0 | 1 | 3 |

Timing includes rendering and consumption, including fuel reset, argument
lowering, result lifting and vector disposal for Wasm. Input preparation,
compilation, instantiation and verification happen outside the timer.
Both paths passed exact checks of every interleaved f32 sample. Gain starts
at unity and changes to 0.5 then −0.25 at two frame offsets sweeping all
first-half and second-half pairs, including adjacent frames 63 and 64.

The counter covers Rust global allocation requests on the calling thread.
It excludes OS mappings and other threads. Copy counts follow the data path,
not hardware traffic. Both consumers copy 1,024 bytes. Wasm also copies
1,024 bytes into guest scratch and 1,024 back into the vector. The guest
reuses that scratch in place and receives events as scalar arguments.

A separate injected trap after frame 63 took 68 µs. The failed call published
no samples. The consumer overwrote all 256 values with silence in 0.5 µs
with zero allocations. The host discarded the instance. These single observations
exclude scheduling, device jitter and inter-thread handoff. This sequential
simulation establishes neither live latency nor a hard real-time guarantee.

## Which audio clock should a host expose?

Schedule ahead in integer frames. Keep device pacing, buffering and recovery in
the host. Both Chromium gain paths reproduced every scheduled edge in the final
run. The native render loop took at most 33 µs per block, yet a thread paced by
Windows sleep missed most deadlines. Keep the Component cost measurement above
separate from these scheduling results.

### Reproduce the comparison

Use an existing C++17 compiler, Node, Playwright Core and Chromium headless shell.
Set PLAYWRIGHT_CORE to the absolute entry file if it is outside Node resolution
and CHROMIUM to the headless executable if outside Playwright's default cache.
From the repository root in PowerShell, use a fresh temporary output path.

```powershell
$ref = Join-Path $env:TEMP ("clock-" + [guid]::NewGuid() + ".exe")
g++ -std=c++17 -Wall -Wextra -Werror -O2 examples/measure-provider/clock.cpp -o $ref
if ($LASTEXITCODE) { throw "Reference build failed" }
node examples/measure-provider/clock.cjs $ref
```

The [driver](clock.cjs) intercepts the loopback page in Playwright. It launches
muted Chromium and requires a silent sink for live runs. The [reference](clock.cpp)
writes memory only during rendering. No physical device participates.

The mono source supplies ones from frame 129 up to but excluding 130951.
Gain starts at unity and steps to 0.5, −0.25 and 0.75 at frames 256, 385
and 128000. The driver checks the native transition list independently.
It compares every browser sample against the corresponding plateau within
1e-6 and each transition within one frame. Native paced output must equal
offline output exactly. Chromium schedules a buffer source and automates
either an a-rate worklet parameter or the built-in GainNode. The other stage
runs at unity. Both paths use the worklet to capture live samples.

During bring-up, scheduling at the initial context time produced a wrong first
sample in one run and a step one frame late in another. The final probe allows
4096 frames of live lead time and checks consecutive 128-frame blocks. This
lead time is a fixture choice. The minimum safe lead remains unknown.

### Observations on Windows x64, 2026-12-29

With GCC 14.2, Node 25.9, Playwright Core 1.66.1 and Chromium 158.0.8127.18,
all eight browser renders (offline and silent live) had zero edge offset and
zero amplitude error. Each render covered 1024 blocks. Native output matched at
both rates. Chromium's built-in engine runs inside the same browser. Standalone
native Web Audio remains untested. Node exposed no AudioContext and the local
dependencies lacked node-web-audio-api, LabSound and Rust web-audio-api.

| Rate (Hz) | Path | p99.9 / worst (µs) | Misses | Drift (µs) |
| ---: | --- | ---: | ---: | ---: |
| 44100 | Native wake lateness | 24285 / 27187 | 770 | +20174 |
| 48000 | Native wake lateness | 28610 / 28786 | 785 | +14122 |
| 44100 | Worklet completion gap | 11500 / 11890 | 92 | −4784 |
| 44100 | GainNode completion gap | 11050 / 11065 | 101 | −4689 |
| 48000 | Worklet completion gap | 11475 / 11925 | 209 | −3258 |
| 48000 | GainNode completion gap | 11070 / 11490 | 228 | −3063 |

Read the two timing methods separately. Native counts completions later than
the scheduled start plus one period (128 frames) out of 1024. Render cost
alone at p99.9 / worst was 31.3 / 33 µs and 8.9 / 27.5 µs respectively.
A dedicated busy worker publishes its microsecond clock to shared memory
for Chromium. Each worklet block reads it once after capture. Worker stalls,
contention and batched rendering affect this estimate. Of 1022 adjacent gaps,
296 at 44100 and 272 at 48000 exceeded one period on each path. Browser misses
count completions over one period behind a uniform timeline anchored at each
segment's first completion. They do not measure hardware underruns. Both
methods use nearest ranks. Drift sums elapsed minus nominal time between first
and last observations in each segment, excluding the pause.

Native paused dispatch at block 512. Chromium suspended after 481 or 482
blocks. Frame position held through an 80 ms wait and playback continued
through the last gain change. Native refused rendering after close. Browser
nodes disconnected, ports closed and closed contexts held time and rejected
resume. Forced close during a separate live graph stopped capture at block 33
or 32 respectively for at least 80 ms. Fresh contexts then ran the full graph.
This simulates teardown only. Physical loss, notification and hotplug remain
untested.

### Proposed minimum

- Negotiate rate, channel layout and maximum frames per block. Lend planar
  f32 buffers for one call. The fixture covers mono at 128 frames only.
- Use a monotonic frame index per stream generation. Apply ordered gain steps
  before their target sample. Convert to seconds only at the browser edge.
  Freeze on suspension and reject stale events after close or rate change.
- Let the host own lookahead, late-event policy, silence on starvation and
  explicit restart after loss. Keep compilation, waits and I/O outside render.
  Native writes directly into preallocated output. The worklet writes output
  and one extra live capture copy with no explicit per-block allocation.
  Engine copies, allocation and GC remain unmeasured. Require separate native
  Web Audio and device evidence before promising cross-host timing.

## How do spatial voices follow the device clock?

The [native example](spatial.cpp) shares the [frame counter](sample_clock.hpp)
with the mono reference. It schedules two overlapping impacts at frame
`rate + 1` over three seconds of seeded wind. The listener and emitter move
in opposite directions. For this stereo fallback the [mixer](spatial.hpp)
divides gain by distance (minimum one unit) and pans linearly by horizontal
offset divided by that same distance. The sum clips to ±1. Scene geometry,
reflections and policy stay with the application.

### Run offline or with a silent Windows endpoint

Use C++17. Omit the Windows libraries on other platforms and run only the
offline command there. The Windows build below uses MinGW-w64.

```powershell
$exe = Join-Path $env:TEMP ("spatial-" + [guid]::NewGuid() + ".exe")
g++ -std=c++17 -Wall -Wextra -Werror -O2 examples/measure-provider/spatial.cpp -o $exe -lole32 -luuid
if ($LASTEXITCODE) { throw "Spatial build failed" }
& $exe
if ($LASTEXITCODE) { throw "Offline comparison failed" }
# Optional. Opens and reopens the default shared render endpoint.
& $exe --silent-device > "$exe.txt"
if ($LASTEXITCODE) { throw "Device comparison failed" }
```

[Exact vectors](spatial_checks.hpp) check the crossing, distance, impact,
clipping, voice exhaustion, short and missing input, recovery and revocation.
Offline renders at 44.1 and 48 kHz compare 97-frame and 128-frame partitions.
The live comparison uses the endpoint rate and splits each refill into at
most 128 frames per call. Every captured stereo sample must equal the offline
render. [WASAPI](silent_device.hpp) receives separate zero-filled buffers
marked silent, including the initial full buffer. Windows handles conversion
from stereo float to the shared mix format. An unsupported format fails the
probe. No audible mode or system configuration change is needed.

One host owner serializes commands and rendering. It prepares storage and
PCM before starting, lends one mono block per call and retains all output
in memory. The callback writes directly to that storage with fixed voice
slots and no allocation, locks, I/O or compilation. The host waits, samples
the device clock and submits silence outside the callback. A missing producer
block simulates a trap and silences only the stream. Time advances through
starvation. Late events and a ninth reserved voice fail admission. Close
freezes time and silences subsequent valid blocks. After stopping dispatch,
release the old device and supply a fresh nonzero generation to reject stale
commands. Generation IDs check freshness only.

### One silent device run

With GCC 14.2 on Windows, the four-channel endpoint accepted stereo at
44.1 kHz with a 10 ms period and 1,323 frames of capacity. Each open produced
300 refills and 132,300 exact stereo frames. The p99.9 and maximum mix times
coincided at 8.8 µs on the first open and 9.0 µs after recreation. One first-run
wake interval exceeded 1.5 periods. Neither run observed empty padding or
service time reaching the remaining padding duration.

At the last refill, consumption inferred from submissions and padding led
the device position by 880 and 872 frames respectively. The probe allows
one buffer plus one period for startup and sampling phase. The trace records
wake time, device ticks, timestamp, padding, frames, mix and service times,
and clock status. These are short scheduling observations. They establish
neither acoustic latency nor physical hotplug recovery. The stock host and
guest grants are unchanged.

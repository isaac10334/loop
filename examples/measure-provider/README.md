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

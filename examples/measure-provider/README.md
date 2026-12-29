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
If needed, set `PLAYWRIGHT_MODULE` to Playwright's Node entry file and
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
cargo build --locked --workspace --all-features --example measure_provider -j 4
$hostExe = (Resolve-Path target/debug/examples/measure_provider.exe).Path
node examples/measure-provider/run.mjs $hostExe $out
```

If Cargo uses a custom target directory, resolve the executable there.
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

## One Windows x64 run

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

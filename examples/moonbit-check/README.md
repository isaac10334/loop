# Check a MoonBit Component with Loop 0.3.0

[check.mbt](check.mbt) implements the [validator world](component/wit/contract.wit).
The stock oracle consumes **bytes**, not a compiler. Its manifest parser only
accepts `language = "rust"` for this profile. [loop.toml](loop.toml) is an
oracle compatibility fixture, **not** a Rust build description. Do not use the
0.3.0 `loop build` or `loop run` commands here.

From this directory on Windows x64, use PowerShell 7.2+, `tar.exe` and the
[released CLI](../../docs/public/installation.md). Review [pins.json](pins.json)
and use a new private cache. `-Fetch` downloads and checks the native SDK,
standard library, wit-bindgen and wasm-tools before use. The core archive pin
is from the versioned HTTPS download, not an independent publisher signature.
Protect the extracted SDK and library like any local toolchain. No global
installation, `moon` lookup, JavaScript runtime or WasmGC is required.

```powershell
./build.ps1 -Fetch
./build.ps1
loop oracle target/good.wasm --project . --cases cases.json --json
loop oracle target/broken.wasm --project . --cases cases.json --json # expected exit 1
```

The second invocation rebuilds offline from prepared tools. For a separate
cache pass the same `-Cache <directory>` to both commands. To recover from a
pin mismatch, review the failed file and prepare a fresh cache; don't update a
pin to match local bytes.

The [qualification check](build.ps1) generates MoonBit bindings from WIT,
adds the implementation without editing generated glue, compiles `--target wasm`,
embeds UTF-16 metadata and componentizes. It checks the import-free core and
Component, compares the same [cases](cases.json) with an independent
[WAT implementation](reference.wat), requires a byte-identical warm build and
changes `+1` to `+2` in the temporary project. All four cases, including u32
wraparound, must fail for the edited guest. Inspect the receipts, ABI and
`timings-ms.json` under `target/`.

One relocated Windows run with prepared tools (milliseconds, including process
startup; no tool preparation or source edit time):

| Build | Bindings | Compile | Embed | Component | Inspect | Oracle |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| New project | 69 | 560 | 56 | 45 | 224 | 64 |
| Warm | reused | 163 | 25 | 43 | 185 | 68 |
| One edit | reused | 399 | 24 | 28 | 95 | 126 |

The good 2,470-byte core produced a 2,702-byte Component exporting only
`check(count: u32) -> u32`. This qualifies one synchronous world, not browser
compilation, resource imports or general language parity.

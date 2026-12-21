# Replace the Wasm palette with trusted Rust

From this directory, run the unchanged application built by the [filter example](../README.md):

```sh
python -B verify.py ../out/filter.loop.toml
```

The verifier checks the app SHA-256 against the **reviewed** profile and pipes
those exact bytes to `cargo run --locked`. Only the app file and profile need to
be present in the output directory. This is an independent embedder, not a
profile runner: it ignores the provider and program files. It needs Python 3.11+,
Rust, `../wit` and the locked crates; it has no Loop source dependency.

Wasmtime generates the `consumer` bindings. A store-local `ResourceTable` owns
`preset` handles. The provider checks a live exposure grant on each resolve;
revocation does not prevent dropping the handle. Native code is trusted, not
sandboxed. The guest gets no WASI services: the remaining imports trap on use.

At exposure 17 the native tint is `[8,17,0]`. The executable checks the full
upload and pass sequence, commits a witness only on success, and verifies one
resource retirement per frame. It exercises missing and revoked grants, an
out-of-range value, failure after submit and a surviving sibling. This checks
commands, **not** rendering, GPU access, or preemption of native code.

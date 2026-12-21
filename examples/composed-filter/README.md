# Composed image filter

Copy this directory to build three Rust Components without a Loop checkout.
`filter_app` imports `filter:tones/palette@1.0.0` from either `filter_warm` or
`filter_cool`. Each provider owns its `preset` resources and needs a separate
`loopkit:runtime/lookup@0.1.0` grant. Only the app imports `loopkit:runtime/gpu@0.1.0`.

## Build and swap

Use Rust 1.98.0 with `wasm32-wasip2`, Python 3.11+ (standard library only) and
`wasm-tools` 1.263.0. From this directory:

```sh
python build.py
# After running the first profile, swap only the provider:
python build.py --skip-build --provider cool
# Keep that provider and change the external fragment shader:
python build.py --skip-build --provider cool --shader invert
```

With the candidate CLI, use a fresh output path for every capture. From this directory in PowerShell:

```powershell
$p = loop compose out/filter.loop.toml | ConvertFrom-Json
$p.profile.component  # review each binding, digest and the pinned program before continuing
$run = @('--headless','--offline','--gpu-for','app','--lookup','palette:exposure=17','--approve-plan',$p.sha256,'--rgba','readback.rgba')
$t = loop task plan filter --root out --json -- @run | ConvertFrom-Json
loop task run filter --root out --expect $t.digest -- @run
python oracle.py readback.rgba --provider warm --shader normal
```

`loop run out/filter.loop.toml @run` runs the same profile without a task. The
build seeds `out/loop.tasks.json` only if absent. A task selects the profile;
it cannot specify arguments, enable the GPU or approve its own bytes. Changing
a provider requires reviewing the new profile and obtaining a new task digest.

Each invocation writes `out/filter.loop.toml`, its pinned `program.json` and
four CPU references. The first command builds all guests with the local Cargo
lock and validates them. `--skip-build` validates and re-pins the existing
Components in `out/` without recompiling. Use it only on trusted build outputs.
Review the profile and WGSL before granting access. Pins identify files; they
do not authorize them. Compiler-generated WASI imports are for trap-only bindings.

`wit-bindgen` generates the two worlds from the vendored WIT. To refresh both
copies from a public contract bundle, use `python build.py --copy-wit-from DIR`
where `DIR` contains `composed-filter/wit/tones.wit` and `runtime/wit/runtime.wit`.

## Check the result

Run the profile in a compatible host. Grant the provider `exposure = 17`, grant
the app the selected program and call `loopkit:runtime/application@0.1.0.frame`
with a **19 × 11** target, empty keys and no pointer or checkpoint. The app
resolves and drops the preset, then submits two writes, a blur dispatch and a
fullscreen draw in one batch. The draw reads the GPU buffer directly. The reply
is three tint bytes (`17,8,0` warm or `0,8,17` cool) followed by the provider's
wrapping little-endian `u32` retirement count, starting at 1 per fresh instance.

Save the host's tightly packed top-to-bottom `rgba8unorm` readback. Compare it
with the independent CPU implementation, selecting the same provider and shader:

```sh
python oracle.py readback.rgba --provider cool --shader invert
```

The comparison checks all 836 bytes, including alpha. `--exposure` on either
Python command changes only the reference; change the host grant separately.
A wrong size fails before lookup. An unavailable key or exposure above 255 fails
after retirement and before GPU submission. The key `fail-after-submit` returns
an error after staging the batch; a transactional host must discard it.

`cargo test --locked --workspace` and `python -m unittest` check local batch
encoding, disposal and reference comparisons. They do not execute a linked graph
or verify a GPU readback.

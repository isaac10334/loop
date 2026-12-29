# loop-host

Build a native host for Loop's WebAssembly component applications. Run your
application headlessly or use the optional Windows desktop feature.

The host uses Wasmtime and exposes scoped capabilities through WIT interfaces.
It supports Loop's application dispatch contract, including Rust async components.

> [!WARNING]
> Experimental API. Requires Rust 1.98 or newer. The desktop feature supports
> Windows with WebView2. See the repository for supported component contracts.

## Link your own Components (source candidate)

Compile each WIT world to a separate binary Component. With Rust 1.98, use
`wit-bindgen = "=0.61.1"`, a `cdylib`,
`wit_bindgen::generate!({ world: "client", path: "wit", generate_all });` and
`cargo build --locked --release --target wasm32-wasip2`. Put the
[stock WIT](wit/runtime/runtime.wit) under the guest's `wit/deps/runtime/`.
Define *your* world: export `loopkit:runtime/application@0.1.0`, import your
service and only the runtime ports you use. The provider exports that exact
versioned service interface, including any resources; its world can import
another service. Generated bindings implement the canonical ABI. A provider owns
its resource table. Drop borrowed references before the owning handle. Test a
real destructor, not just matching numeric indices.

`loop compose app.loop.toml --output linked.wasm` verifies and links without
launching. The output path must be vacant. Use `wasm-tools component wit` on each
input to enumerate **all** imports, including compiler-emitted WASI. Use a flat
UTF-8 TOML bundle like this (replace placeholders, add every actual binding):

```toml
version = 1
root = "client"
# Omit [program] when there is no GPU import.
[program]
file = "program.json"
sha256 = "<64 lowercase hex digits over the original bytes>"

[[component]]
id = "client"
file = "app.wasm"
sha256 = "<app digest>"
[component.bindings]
"sample:materials/ink@1.0.0" = "ink"
"loopkit:runtime/gpu@0.1.0" = "$host"

[[component]]
id = "ink"
file = "ink.wasm"
sha256 = "<provider digest>"
[component.bindings]
"loopkit:runtime/lookup@0.1.0" = "$host"
```

Append a `"wasi:…@0.2.9" = "$host"` line per actual incidental import in
**each** component's table. The stock runner supplies traps, not WASI access.
No top-level function imports, disconnected nodes, extra edges, cycles or version
negotiation. Max 32 nodes, 256 bindings, 32 MiB per Component, 64 MiB combined,
8 MiB program and 256 KiB profile. Use simple ASCII filenames. Share a node ID
only to share one instance within that launch. `composition::compose` also links
other roots; only the selected root's exports survive. A different root world
or a new outer service needs an embedder with its own typed bindings. The
import-free `--wit-input` checker is a different profile.

Review the files, shader work and intended delegation, not just the receipt.
For example, run `loop run app.loop.toml --headless --offline --approve-plan HEX
--gpu-for client --lookup ink:strength=12 --frames 2 --rgba result.rgba`.
Use the approved profile SHA, **not** the linked Component SHA. Omit unused
grants. `--expect-host` additionally pins `hostPlans[0].planId` for headless or
`hostPlans[1].planId` for desktop, including the executable digest. A tool update
requires fresh review. No profile can supply a grant. An authorized provider
can delegate through its own API, so review the whole closure.

Enable the `loop-gpu` feature for [offscreen graphics](src/runtime/graphics/README.md)
through `loop_host::runtime::graphics` or use `profile::Linked::load` plus
`runtime::Instance::launch(&linked, approved_sha, grants)`. Use `instance.input()`
to get the next sequence and dimensions, populate keys/pointer/checkpoint, then
`instance.frame(&input)` for the returned bytes. A guest can stage one ordered
batch via `gpu.submit`. Only a successful frame can commit it. Check readback
with `capture()` or bounded `request_summary`/`poll_summary` on the same instance.
`cancellation().revoke()` retires this instance, not siblings. On failure drop it;
restore a separately verified checkpoint in a fresh instance. No GPU preemption,
rollback of already committed work or transparent retry. With `presentation`,
`presentation::run` owns one Windows event loop on the UI thread. It takes the
same pins and grants. The standalone host needs neither CLI nor daemon at runtime.

For [live WGSL edits](../../docs/public/cli.md#edit-shaders-while-the-window-stays-open-windows),
`presentation::Options::development` requires a trusted, absolute program path,
a continuing authorization check and an event sink. Keep both callbacks fast:
they run on the UI thread. One worker validates source changes against existing
layouts. The presenter rechecks the file and authorization before switching and
retains one inverse revision. On exit it stops and joins the worker before
releasing the device. Do not authorize untrusted shader authors.

## Existing semantic document host

For the semantic document profile, a trusted Rust host issues a `DocumentLease`
with `document_runtime::DocumentGrant` and selects the renderer and reviewed
catalog through a dedicated `document_runtime::SurfacePort`. Instantiate verified
bytes with `DocumentRuntime::instantiate` and `Profile::Semantic`, then await
`DocumentProgram::run`. To stop a pending entry, cancel the lease's host-owned
`Cancellation`, close the surface to wake event reads, await the entry and drop the
program. The grant remains the host's to revoke or replace; passing a surface or
matching a UI key does not grant document access. See the repository's semantic
document conformance runner for this public composition path. The Windows CLI kit
owns its own grant and does not expose live grant changes through its static config.

For bounded delegation, call `DocumentGrant::bind` with the owner's principal,
an epoch, rights, a monotonic deadline and a depth from 0 to 32. Keep the
returned `DocumentBranch` in trusted host code. Its `delegate` method can name
a new principal. Each child retains the document and epoch, takes a subset of
the rights, expires no later and has strictly less depth. Writes require read
access because the result can include a snapshot.

Call `branch.issue` with the child's principal and epoch and pass only the
lease to the runtime. Clones share the same checks. `branch.revoke()` wakes
pending calls and invalidates descendants while siblings remain usable.
Changing root rights invalidates every existing branch. Revocation serializes
with storage transactions and leaves earlier commits intact. Drop all lease
copies after joining work. The original `DocumentGrant::issue` path remains
available for direct host issuance without delegation or expiry.

[Documentation and examples](https://github.com/isaac10334/loop)

Licensed under MIT OR Apache-2.0.

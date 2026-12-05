# loop-host

Build a native host for Loop's WebAssembly component applications. Run your
application headlessly or use the optional Windows desktop feature.

The host uses Wasmtime and exposes scoped capabilities through WIT interfaces.
It supports Loop's application dispatch contract, including Rust async components.

> [!WARNING]
> Experimental API. Requires Rust 1.98 or newer. The desktop feature supports
> Windows with WebView2. See the repository for supported component contracts.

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

[Documentation and examples](https://github.com/isaac10334/loop)

Licensed under MIT OR Apache-2.0.

# Capability and support catalog

Can a guest read a document in a browser? Look up `loop:document-tool/documents`
and check the **browser-components** entry. It needs a specific guest, worker
adapter and host-issued grant. A native implementation of the same WIT interface
has different limits. Installing either package grants no access.

Use the matrix to compare hosts. Then read the API entries for exact interfaces,
platforms, restrictions, authority checks and evidence. **Supported** applies
only to the named implementation and evidence. **Experimental** paths have
material limits. A proposal describes a direction; an untested combination has
no demonstrated result. Missing rows don't establish support or refusal.

WIT rows identify interfaces. SDK and platform rows describe APIs, not services
you can necessarily acquire. A game viewport or replay feature doesn't establish
a general GPU or checkpoint service for every app. Compare [runtime compatibility](compatibility.md)
and [published versions](installation.md) before choosing a host.

### Source candidate, not available in the v0.2.0 ZIP

| Operation | Demonstrated path | Limit |
| --- | --- | --- |
| [Link versioned services](cli.md#linked-applications-source-candidate-only) | Static Component links with resource ownership; native Wasmtime and translated browser execution | No automatic new outer host imports, ambient WASI or cycles |
| Program GPU work | Guest batches on Windows Vulkan and browser WebGPU; native offscreen capture and windowed presentation | Reviewed WGSL, fixed group and view model, no shader preemption or general WebGPU ABI |
| Select local providers | Explicit manifest preview, pinned installation, rollback and revoke | No trust by discovery or signature claim; native code runs with user authority |
| Develop locally | Shared native planner and executor, embedded or on authenticated loopback; read-only browser metadata | One private journal per owner, no network deployment or automatic retry of uncertain effects |

The [catalog source](../../site/support.ts) supplies the matrix and API entries.
Tools can read the [JSON catalog](https://isaac10334.github.io/loop/docs/support.json).

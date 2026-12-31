# Shared conformance vectors

Contract owners/integrators review expected behavior; runtime owners maintain
runners. This first slice of [RFC #14](../specs/multilingual-architecture-and-layout.md)
implements a bounded part of [#16](https://github.com/isaac10334/loop/issues/16),
not sandbox certification or the full cross-runtime matrix.

## Reproduce a runtime claim

Start with a clean archive of the commit under review in a new directory.
Use the locked dependencies, installed Rust toolchain with wasm32-wasip2,
Bun, Node, Chrome and Playwright. Set `PLAYWRIGHT_MODULE` to an existing
Playwright entry file if Node cannot resolve `playwright`. Set
`CHROME_EXECUTABLE` to select Chrome. Run from the archive root.

```powershell
$cli = (Get-Command loop -CommandType Application).Source
bun run build
bun tooling/document-component.ts
bun tooling/capability-matrix.ts --release $cli
```

Keep the commit, binary origin and successful JSON output together. The
[release check](../tooling/runtime-evidence.ts) reports the supplied binary's
version and digest. Passing a locally built binary measures that build.
Only use an installed release to report installed behavior. An error, skipped
artifact, absent browser or inspection alone leaves execution untested.
Discard partial output and rerun after correcting the failure.

| Route | Required observation | Limit |
| --- | --- | --- |
| WAT, import-free `loop:cli/invoke-v1` profile | CLI help lists install, inspect and run. Wasmtime and a [Chrome worker](../tooling/host-browser/README.md) independently return first, second, second after a broken edit, then first after restore. Pins and recipe agree. | A byte export, separate from the semantic WIT world. The local builder owns the draft. |
| Rust, [semantic-tool](../contracts/document-tool/semantic-guest/wit/world.wit) | The same Component and four grant cases pass in Chrome and the source-built native host. | This measures the host library separately from the supplied CLI. |
| SDK | The [public inventory](../tooling/packages.ts) reports current manifest versions. Run `bun run verify` in the checkout for packed consumer checks. | The workspace coordinator is private. Local packages give no registry availability guarantee. |

For individual runs use `bun tooling/foreground-component-proof.ts $cli` and
`bun tooling/host-browser/foreground-byte-proof.ts --browser-only`.
The browser rejects a wrong digest and an unlisted call, then checks worker
disposal. For the other [provider roles](../specs/derived-workspace-and-meta-graph.md#one-engine-several-hosts),
require separate consumer, denial and cleanup evidence. These runs leave
application, UI replacement, infrastructure and other unexercised roles untested.

`bun tooling/capability-matrix.ts --check` compares dated receipts with their
site projection. It checks freshness and drift only. To challenge it in a
disposable copy, expire a supported receipt, regenerate with
`bun tooling/capability-matrix.ts` and repeat `--check`. The projected status
must be `untested` and the command must fail even with matching files.


## Vector structure and execution

[`capability-host@1.0/vectors.json`](capability-host@1.0/vectors.json) is language-neutral
JSON: `schemaVersion`, contract identity/version, capability identity, and named
vectors with a class, initial provider/grant state and ordered operations with
expected results. Numeric results are service values; `denied`/`revoked` are
provider policy results; `rejected` means the runtime must reject acquisition or
lease access, without pinning language-specific exception text.

The counter provider returns 42 only while explicitly granted and live. Grant
revocation is sticky. The runner's trusted provider checks the grant and resource
signal on **every use**, including an extracted service reference. A capability
descriptor, provider registration and scope are not grants. The generic TypeScript
host does not supply an authorization engine or intercept arbitrary JS references.
The explicit adapter is part of this profile, not a claimed built-in sandbox.

Operations: `acquire`, `use`, `revoke-grant`, `dispose-scope`, `lease-value`,
`release`, `unregister`, and `cleanup-count`. Disposal cancels signals, invalidates
lease access and future acquisitions, awaits exactly-once cleanup and is idempotent.
The fixtures include positive acquisition/use, missing provider, ungranted use,
revoked grant, scope disposal and provider removal.

Run `bun run conformance`. The [TypeScript runner](runners/ts/capability-host.test.ts)
builds and consumes only public root exports of `@loop-kit/capabilities` and
`@loop-kit/host`. It also runs in `bun run verify` and `bun run test`.

Rust executes this exact same JSON vector suite in
[`crates/loop-core/tests/capability_host_conformance.rs`](../crates/loop-core/tests/capability_host_conformance.rs)
against `loop_core::capability::CapabilityHost` (`cargo test --locked -p loop-core`).
Existing document runtime checks are covered by a separate profile below.
Migration fixtures remain out of scope.

## Semantic document Component

[`semantic-document@0.1.0/vectors.json`](semantic-document@0.1.0/vectors.json)
replays one operation through the existing semantic guest: activate `replace`, read
one host-issued document, and compare-and-swap `hello` to `semantic`. Each vector
uses a fresh document and a host-selected button/text catalog. The same valid UI
activation is used with write permission, read-only permission, a revoked grant,
and a stale grant after advancing the generation. The last three leave the source
and revision unchanged and do not present a result frame. Keys and catalog entries
are data, not grants. Lifecycle checks also cover pending work and failed startup.

Both hosts issue a child for the guest and revoke its parent in the revoke
vector. The [grant schedules](semantic-document@0.1.0/grant-schedules.json)
exercise the underlying host operations separately. Start a leaf write on
revision zero, then either revoke its parent before commit and let a sibling
write, or commit first and verify that revocation preserves the result.
Replay with `cargo test --locked -p loop-host --test document_grants` and
`bun test packages/component-polyengine/test/grants.test.ts`.

With workspace dependencies installed, build the public packages and existing
guests, then run the paired gate from the repository root:

```sh
bun run build
bun tooling/document-component.ts
bun tooling/host-browser/acceptance.ts --semantic-parity
```

The maintained [Chrome acceptance](../tooling/host-browser/README.md) uses the public
worker session and DOM surface. The [Rust runner](../crates/loop-host/tests/semantic_document.rs)
uses the public Wasmtime document runtime with the checked native surface, injecting
an event at that port rather than automating a Wry window. The paired gate compares
the verified artifact digests. Neither runner adds a WIT world or changes the
versioned JSON frame/event payload in the [canonical surface WIT](../contracts/ui/wit/surfaces.wit).
See [#26](https://github.com/isaac10334/loop/issues/26)
and the browser's pre-lift limitation in [#19](https://github.com/isaac10334/loop/issues/19);
this is reviewed-artifact conformance, not hostile-upload certification.

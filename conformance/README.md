# Shared conformance vectors

Contract owners/integrators review expected behavior; runtime owners maintain
runners. This first slice of [RFC #14](../specs/multilingual-architecture-and-layout.md)
implements a bounded part of [#16](https://github.com/isaac10334/loop/issues/16),
not sandbox certification or the full cross-runtime matrix.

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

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

Rust does **not** execute this profile yet: `loop-host`'s notes/document APIs are
not the same generic capability-host seam. A future Rust harness should load this
same JSON with `serde_json`, map operations to a deliberately equivalent provider
adapter and assert the same results before claiming parity. Existing document
runtime checks remain adapter-local. Document-tool cross-runtime vectors and
migration fixtures are deferred until their shared profile is specified.

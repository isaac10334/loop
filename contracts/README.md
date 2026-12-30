# Contract catalog and workflow

Use WIT for portable callable interfaces. Keep metadata for effects, authorization
selectors, documentation and editor presentation adjacent to its owning contract;
metadata never grants access. Existing identities remain compatibility contracts.

| Contract source | State and owner |
| --- | --- |
| [Native application](application/wit/application.wit) | Implemented scoped Rust host/starter profile; not a generic TypeScript host adapter. |
| [Composed application](runtime/wit/runtime.wit) | Candidate frame, scoped lookup, optional pointer capture, controller input and batched GPU imports. See [profile and limits](../specs/host-kits.md). |
| [Palette](composed-filter/wit/tones.wit) and [volume](composed-volume/wit/volume.wit) | Project-owned example contracts. Neither is built into the runtime. |
| [Swatch client](contract-author/wit/palette.wit) | Local [contract authoring and upgrade](../examples/contract-author/README.md) with pinned dependencies and independent Rust and MoonBit importers. |
| [Scripting engine](scripting/engine/world.wit) | Fixed engine imports/exports; dynamic script methods use this engine ABI. |
| [Scripting services](scripting/wit/services.wit) | Engine service bridge; concrete hosts enforce access. |
| [UI surfaces](ui/wit/surfaces.wit) | Surface protocol; support depends on the actual host/profile. |
| [Validator](checks/wit/contract.wit) | [MoonBit byte oracle](../examples/moonbit-check/README.md); not proof of portable compilation. |
| [Document tool](document-tool/wit/document.wit) | [Semantic guest conformance](../conformance/README.md#semantic-document-component) is narrower than the [async proposal](../specs/async-document-runtime.md). |
| [Task planner](workspace-dag/wit/task-dag.wit) | Component exports a graph. It cannot spawn the tools it names. |
| [Workspace preview](workspace-engine/wit/preview.wit) | Import-free [named check](../docs/cli.md#preview-a-named-check-offline) over a pinned catalog, partial selection and graph. A receipt grants no execution rights. |
| [Toolchain](workspace-toolchain/wit/toolchain.wit) | Consumer-side lease and execution resources; the [provider registry](../crates/loop-core/src/toolchain.rs) is a Rust API, not a guest plugin ABI. |
| [Task panel](task-panel/wit/panel.wit) and [parent](task-panel/wit/parent.wit) | [Local inspector](../tooling/task-inspector/README.md) with a bounded child slot, not arbitrary extension management. |
| [CapTP](captp/wit/captp.wit) | [Protocol and native transport evidence](../crates/loop-captp/README.md); not a deployed remote execution service. |

Root `contracts/` is the single canonical owner for shared/published WIT and
wire schemas. Consumers use pinned, generated or vendored copies, never independent
editable authorities. [The WIT registry](wit-registry.json) lists every derived
packaging/vendor copy and its canonical source. Cargo and npm build inputs stay
inside their published artifacts; guest dependency copies support WIT tooling.
Edit canonical sources, then copy their bytes to the registered destinations.
`bun run repo check` and `bun run verify` reject byte drift, missing copies, and
unregistered WIT outside `contracts/`, `experiments/` and `tooling/fixtures/`
(excluding dependency/build caches). [Document-tool WIT](document-tool/wit/document.wit) and its guest
worlds already live here; guest dependency copies are derived inputs. Tool-only WIT
lives in [tooling fixtures](../tooling/fixtures/wit/README.md). Fixtures and
experimental guest worlds are not supported profiles merely because they exist.

The [measurement world](measure/wit/scale.wit) is an import-free,
synchronous data example. Its [Rust and TypeScript guest matrix](../examples/measure-provider/README.md)
separates compilation from warm calls and exercises typed overflow, contract
skew, import refusal and disposal. The data profile explicitly pins the
generator variant that orders independent MoonBit helper declarations.
The [running consumer](../examples/measure-provider/README.md#switch-providers-on-a-running-consumer)
imports that exact interface. Its hosts can change the selected implementation
without adding imports to either provider.

## Conformance ownership

The sibling root [conformance](../conformance/README.md) contains the first
capability-host vectors and a public-export TypeScript runner. It owns
language-neutral versioned fixtures and expected behavior: positive cases,
denial/revocation/disposal cases, and migration cases when specified. The contract
owner/integrator reviews vectors; TypeScript and Rust runtime owners own harnesses.
The [Rust runner](../crates/loop-core/tests/capability_host_conformance.rs)
executes the same counter vectors. Host policy and I/O remain in adapters.
Passing those vectors does not qualify a new guest world or migration.

## Evolving a contract

Use the [local release workflow](../examples/contract-author/README.md) to
scaffold, lint, generate bindings, pack, resolve and compare two pinned versions.
The [store](../tooling/contract-release/store.ts) reads self-contained records
without loading a provider. The copy map above still checks repository packaging.
The store has no network service, publisher authentication or upload operation.

Review the effects, errors, limits, cancellation rules, resource ownership
and revocation semantics alongside the exact WIT imports and exports. A
borrow-to-own change can leave the TypeScript parameter looking identical.
Compare the resolved WIT, list affected importers and retain both closures.
Even a structurally identical interface needs its own explicit binding.
An adapter needs a separate review of its code, direction, semantics and rights.

Use the [release policy](../RELEASING.md#version-bump-policy) per published
artifact. Before 1.0, features and breaking changes both move the minor version;
consumers still need the actual compatibility report. A fix need not change the
WIT identity. Changing a contract, upgrading an implementation and migrating
its saved data are separate decisions. For stateful changes follow the [cutover rules](../specs/host-kits.md#selecting-and-changing-providers).
Keep the old closure available for rollback. CI should catch stale generated
code, altered test vectors and unsupported claims. Show verified, failed,
experimental and untested combinations separately.

## Contract workflow

1. Write the problem, proposed interface/world, lifetime/authority/error rules and
   executable acceptance in an owning spec. Put unresolved choices in QUESTIONS.
2. Reuse pinned WASI interfaces where they fit. A renamed or extended interface is
   a different import identity; field similarity does not make an existing WASI
   guest link to it. Document explicit adapters instead of claiming TS-style
   structural interchangeability. Third-party namespaces are valid contracts too.
3. Pin dependencies and generators. Inspect actual imports/exports and generated
   resource conventions; preserve separate source and ABI/profile identities.
4. Supply a minimal provider per supported target. Mark unsupported targets rather
   than adding a shim that claims functionality it cannot supply.
5. Prove valid calls, denial/revocation, cancellation/drop, version mismatch and
   one independent consumer before calling the interface supported. Record the
   runtime/toolchain and artifact identities; regenerate/check bindings in CI.

The standard surface is modular. A world imports only what it needs. Privilege
comes from host-issued authority and enforced operations, not from shipping a
provider as a Component, DLL, sidecar or ordinary JavaScript package.

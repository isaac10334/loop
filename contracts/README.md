# Contract catalog and workflow

Use WIT for portable callable interfaces. Keep metadata for effects, authorization
selectors, documentation and editor presentation adjacent to its owning contract;
metadata never grants access. Existing identities remain compatibility contracts.

| Contract source | State and owner |
| --- | --- |
| [Native application](../crates/loop-host/wit/application.wit) | Implemented scoped Rust host/starter profile; not a generic TypeScript host adapter. |
| [Scripting engine](../packages/scripting/engine/world.wit) | Fixed engine imports/exports; dynamic script methods use this engine ABI. |
| [Scripting services](../packages/scripting/wit/services.wit) | Engine service bridge; concrete hosts enforce access. |
| [UI surfaces](../packages/ui/wit/surfaces.wit) | Surface protocol; support depends on the actual host/profile. |
| [Async document runtime](../specs/async-document-runtime.md) | Proposed new profile; requires parser, resource and real-host acceptance. |

Root `contracts/` is the single canonical owner for shared/published WIT and
wire schemas. Consumers use pinned, generated or vendored copies, never independent
editable authorities. The four colocated sources above remain their current source
authorities until their planned identity-preserving relocation; no new root paths
are implied. [Document-tool WIT](document-tool/wit/document.wit) and its guest
worlds already live here; guest dependency copies are derived inputs. Tool-only WIT
lives in [tooling fixtures](../tooling/fixtures/wit/README.md). Fixtures and
experimental guest worlds are not supported profiles merely because they exist.

## Conformance ownership

The sibling root `conformance/` is planned, not yet created. It will contain
language-neutral versioned fixtures and expected behavior: positive cases,
denial/revocation/disposal cases, and migration cases when specified. The contract
owner/integrator reviews vectors; TypeScript and Rust runtime owners own harnesses.
Host policy and I/O remain in adapters, and CI verifies parity. Adapter-local unit
tests remain useful.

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

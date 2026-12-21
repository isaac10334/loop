# Contract catalog and workflow

Use WIT for portable callable interfaces. Keep metadata for effects, authorization
selectors, documentation and editor presentation adjacent to its owning contract;
metadata never grants access. Existing identities remain compatibility contracts.

| Contract source | State and owner |
| --- | --- |
| [Native application](application/wit/application.wit) | Implemented scoped Rust host/starter profile; not a generic TypeScript host adapter. |
| [Composed application](runtime/wit/runtime.wit) | Candidate frame, scoped lookup and batched GPU imports. See [profile and limits](../specs/host-kits.md). |
| [Palette](composed-filter/wit/tones.wit) and [volume](composed-volume/wit/volume.wit) | Project-owned example contracts. Neither is built into the runtime. |
| [Scripting engine](scripting/engine/world.wit) | Fixed engine imports/exports; dynamic script methods use this engine ABI. |
| [Scripting services](scripting/wit/services.wit) | Engine service bridge; concrete hosts enforce access. |
| [UI surfaces](ui/wit/surfaces.wit) | Surface protocol; support depends on the actual host/profile. |
| [Async document runtime](../specs/async-document-runtime.md) | Proposed new profile; requires parser, resource and real-host acceptance. |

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

## Conformance ownership

The sibling root [conformance](../conformance/README.md) contains the first
capability-host vectors and a public-export TypeScript runner. It owns
language-neutral versioned fixtures and expected behavior: positive cases,
denial/revocation/disposal cases, and migration cases when specified. The contract
owner/integrator reviews vectors; TypeScript and Rust runtime owners own harnesses.
Host policy and I/O remain in adapters. Rust execution and cross-runtime parity
remain follow-up work; the current runner is TypeScript-only. Adapter-local unit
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

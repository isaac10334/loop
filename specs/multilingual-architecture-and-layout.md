# RFC: Multilingual Host Architecture and Layout

Status: Proposed RFC recording the selected architectural direction; Rust runtime extraction is not implemented; canonical WIT ownership and the first TypeScript conformance slice are implemented. Acceptance of the remaining direction does not imply Rust extraction or cross-runtime parity.

Baseline: `origin/main` at `ec67199e9ee92ac897d07dfa8a23e5bf9f32cdc8`, merged into this branch before these documentation edits. The existing Rust workspace has two crates and the TypeScript workspace has nine packages.

## Summary

For maintainers deciding how Rust and TypeScript share contracts without conflating implementation and authority, choose **Option C: contract-first hybrid**. Root `contracts/` owns canonical shared/published WIT and wire schemas; sibling root `conformance/` will own shared versioned, language-neutral vectors. Keep idiomatic TypeScript and Rust cores; no WASM core is mandatory. Canonical WIT is consolidated and the first TypeScript vectors live in [conformance](../conformance/README.md); Rust parity remains unimplemented.

Retain all nine focused TypeScript packages: `@loop-kit/capabilities`, `@loop-kit/host`, `@loop-kit/ui`, `@loop-kit/scripting`, `@loop-kit/workspace`, `@loop-kit/host-browser`, `@loop-kit/host-native`, `@loop-kit/renderer-dom`, and `@loop-kit/component-polyengine`. Do not invent an `@loop-kit/core` dumping ground: [package guidance](../packages/AGENTS.md) forbids vague core/common/utils packages.

The Rust direction separates pure `loop-core`, clean for `wasm32-unknown-unknown` and free of Tokio, Wasmtime, Wry/Tao and OS I/O, from I/O-bearing `loop-host-native`. Keep `loop-cli` in its current CLI role and desktop as a native feature; do not add a Rust browser crate. Neither proposed Rust crate exists yet: the current crates are `crates/loop-host` and `crates/loop-cli`.

## Current inventory

The [implemented architecture](../ARCHITECTURE.md) describes two independent runtime paths. `loop-host` combines pure validation and policy with Wasmtime, native I/O and optional desktop integration; `loop-cli` wraps it. The nine TypeScript packages above include portable contracts and lifecycle logic as well as browser, native bridge, DOM and engine adapters. Adapters are environment-specific and are not all pure.

Root [contracts](../contracts/README.md) already contains `README.md`, `document-tool/`, `host-kit-v1.json` and `host-kit-protocol-golden.json`, among other inputs. The four shared WIT authorities now live under root `contracts/`:

- [Native application](../contracts/application/wit/application.wit)
- [Scripting engine world](../contracts/scripting/engine/world.wit)
- [Scripting services](../contracts/scripting/wit/services.wit)
- [UI surfaces](../contracts/ui/wit/surfaces.wit)

Their identities and bytes are preserved. Packaging copies are derived inputs recorded in the [registry](../contracts/wit-registry.json) and checked for byte drift. [Document-tool WIT](../contracts/document-tool/wit/document.wit) and its guest worlds already reside under `contracts/document-tool/`; guest dependency copies are derived inputs, not independent authorities. Fixture and experimental worlds do not by their presence become supported profiles. The shared root `conformance/` executes capability-host vectors in TypeScript; document-runtime tests remain local and Rust parity is not yet claimed.

## Options and promotion

| Option | Approach | Tradeoff |
| --- | --- | --- |
| A | Canonical contracts and shared vectors, with idiomatic Rust and TypeScript implementations. | Avoids binary and bundler costs, but parity depends on representative shared tests. |
| B | One pure Rust core compiled to WASM for TypeScript and linked natively or through FFI elsewhere. | Reduces implementation drift, but adds binary distribution, initialization and marshaling costs, especially around live callbacks and lifetimes. |
| C — selected | Option A now, with an optional narrowly scoped WASM kernel or FFI later if demonstrated need outweighs its costs. | Preserves idiomatic hosts and a measured escape hatch without committing to a binary or speculative packages. |

A demonstrated cross-language drift, performance or additional host-language need may justify evaluating a specific pure kernel or FFI boundary. Neither an arbitrary line-count threshold nor an anticipated solver mandates promotion. Do not add speculative package stubs. Host I/O, async glue, live callbacks and authority remain in trusted adapters.

## Layout and ownership

| Boundary | Responsibility | Owners and direction |
| --- | --- | --- |
| Contracts | Shared/published WIT and wire schemas, including versioned identities. | Root `contracts/` is the single canonical owner. Consumers use pinned, generated or vendored copies, never independent editable authorities. Colocated packaging inputs are registered, byte-checked derived copies. |
| Conformance | Language-neutral versioned fixtures and expected behavior: positive, denial, revocation and disposal cases; migration cases only when specified. | Sibling root `conformance/`, initially executing capability-host vectors in TypeScript. Contract owner/integrator reviews vectors; TypeScript and Rust runtime owners own harnesses. Host policy and I/O stay in adapters; CI currently checks the TypeScript profile, not Rust parity. Adapter-local unit tests remain useful. |
| Pure Rust | Portable deterministic logic, without Tokio, Wasmtime, Wry/Tao or OS I/O. | Proposed `loop-core`; move existing pure manifest or validation logic only when justified. No speculative `loop_core::compat` resolver or migration framework. |
| Native Rust and CLI | Wasmtime/WASI, native kits, OS I/O and optional desktop; CLI commands and orchestration. | Proposed `loop-host-native` with desktop feature; existing `loop-cli` retains its CLI role. No Rust browser crate. |
| TypeScript | Focused contracts, lifecycle, UI, scripting, workspace and platform adapters. | Keep `@loop-kit/capabilities`, `@loop-kit/host`, `@loop-kit/ui`, `@loop-kit/scripting`, `@loop-kit/workspace`, `@loop-kit/host-browser`, `@loop-kit/host-native`, `@loop-kit/renderer-dom`, and `@loop-kit/component-polyengine`. |

Symmetry means responsibility boundaries, not identical package counts or names. Declarative SDKs sit above the canonical WIT. Platform-bound capabilities, permission enforcement and live callbacks remain in trusted hosts. Pure or virtualizable components may be distributed through WKG and composed through WAC, but composition never grants authority or bypasses host checks.

## Phasing

### Immediate decisions in this RFC

Select Option C, retain all nine TypeScript packages, and confirm the `loop-core`/`loop-host-native` direction. Establish root `contracts/` as the single canonical shared/published WIT and wire-schema owner, aligned with its [catalog](../contracts/README.md), and define the sibling `conformance/` ownership above. These decisions do not themselves move files, create crates or establish runtime parity.

### Minimal first-consumer guardrails

When an actual contract or module is moved or extracted:

1. Preserve exact identities during canonical extraction and verify bindings and packaging for drift.
2. Exercise representative TypeScript and Rust positive and denial/lifetime vectors against shared expected results.
3. Once `loop-core` exists, run `cargo check --locked -p loop-core --target wasm32-unknown-unknown` as a guardrail.

### Deferred work

- [#11](https://github.com/isaac10334/loop/issues/11): companion contract-lifecycle RFC covering contract, implementation and WASI/toolchain versioning axes; migrations and compatibility matrices; WKG/WAC tiers; and documentation snapshots.
- [#16](https://github.com/isaac10334/loop/issues/16): sandbox, authority and lifecycle hardening and the full shared positive/denial/migration conformance CI matrix.
- [#18](https://github.com/isaac10334/loop/issues/18): human/agent CLI UX, machine diagnostics, trusted plugin lifecycle and dependency resolution. Extraction does not include a speculative `loop_core::compat` solver.
- [#19](https://github.com/isaac10334/loop/issues/19): Polyengine supply-chain and maintenance audit, including isolate/demote, fork or replace. Retain `@loop-kit/component-polyengine` now without promising permanent dependency or standard runtime status.

## Invariants and non-goals

Preserve exact public namespace, package, interface, world, version and wire/profile IDs. Moving WIT sources or renaming Rust crates never permits changing wire identities. Nominal identity and host authorization are distinct: WKG/WAC composition grants no authority, and permissions and live callbacks remain in trusted hosts. Denial, revocation, cancellation and disposal remain explicit, testable obligations.

This RFC does not mandate a WASM core, a speculative compatibility resolver or downstream product concepts or models. The first slice implements identity-preserving WIT relocation and TypeScript conformance only, not Rust extraction, a new migration framework, or a separate desktop crate.

## Acceptance criteria

- Option C, the nine named TypeScript packages, the Rust responsibility split and canonical contract/conformance ownership are the selected direction.
- Existing paths and unimplemented extraction are accurately distinguished from the target layout; the first-consumer guardrails and deferred issue owners are explicit.
- Identity, authority, failure and lifetime invariants remain intact; no runtime parity or extraction is claimed before its evidence exists.

# Architecture

Loop Kit separates portable contracts and planning from host execution. Rust `loop-core` owns workspace graph and task logic. The Rust host and CLI supply native execution, storage and desktop/headless integrations. TypeScript packages expose capability contracts, local providers and semantic UI without requiring WebAssembly. These paths do not share a single runtime API.

## Contents

- [Workspace engine](#workspace-engine)
- [Runtime boundaries](#runtime-boundaries)
- [Renderer-free TypeScript composition](#renderer-free-typescript-composition)
- [Proposed CLI host-kit composition](#proposed-cli-host-kit-composition)
- [Shared vocabulary and product direction](#shared-vocabulary-and-product-direction)
- [Enforced package ownership](#enforced-package-ownership)
- [Source and native ownership](#source-and-native-ownership)
- [Repository commands and agent handoff](#repository-commands-and-agent-handoff)

## Workspace engine

The [workspace specification](specs/derived-workspace-and-meta-graph.md) defines
five terms. A **graph** relates versioned objects. A **workspace** selects and
composes them. A **view** exposes a projection, such as a directory. A **host**
provides granted operations. A **variant** proposes changes to selected objects.

Three local paths answer different questions:

- **Which files can I edit?** `loop-core::meta_graph` computes partial views.
  `loop-cli` persists events and blobs independently of Git. File reconciliation
  rejects a moved event head even for disjoint edits. This protects an adapter
  that cannot prove which other objects the edit depended on.
- **Can these proposals coexist?** [Object selection](crates/loop-core/src/selection.rs)
  previews replacements in a closed text graph. A [separate SQLite store](docs/portable-development.md#accept-named-objects-locally)
  lets one trusted operator recheck, accept and replay decisions. `sync-status`
  compares local Git and decision receipts. [WAT provider views](docs/portable-development.md#edit-one-webassembly-provider-offline)
  use the file closure resolver to project a SQLite generation. The operator
  can review a root edit and transfer the accepted history offline. A moved
  provider view can yield a fresh review only after the closed graph passes
  [reconciliation](docs/portable-development.md#reconcile-concurrent-provider-edits).
  SQLite still accepts only the exact reviewed head and epoch.
  A [local text replica](docs/portable-development.md#sync-one-text-object-offline)
  pulls accepted pins and submits explicitly shared drafts to that same writer.
- **What can I run?** A [Component planner](specs/code-defined-task-dag.md)
  returns a graph; the native host checks the policy, snapshot and tools. The
  [resident client](examples/workspace-client/README.md) can detach. Its browser
  observer cannot submit work. The [Rust host-plan resolver](specs/host-kits.md#resolved-plan-data-only-boundary)
  also runs in browser Wasm; that resolves kit composition, not workspace jobs.

The [portable preview](specs/derived-workspace-and-meta-graph.md#one-engine-several-hosts)
connects partial file selection to a named task. One import-free Component
uses the Rust catalog parser, view resolver and DAG planner. Its receipt is
independent of the checkout path. Hosts still own observations, admission,
execution and persistence. The browser observer remains read-only.

The source candidate separates installation, planning and live authority:

```text
operator → preview/approve local packages → verified installation (digest, generation)
   ├─ development policy → embedded Session OR loopback Server → Workspace
   │   → Component planner → validated task DAG → scoped tool leases → receipts
   └─ application approval + per-importer grants → native kit / browser adapter
       → linked root Component → typed provider → granted dependency
       → per-instance command batch → persistent GPU session → output / presentation
```

`loop-host` owns the shared planner adapter, DAG executor, tool supervision and
resident journal. The operator chooses an external policy and journal. Workspace
clients send requests, not executable locations. A planner gets data, never a
process handle. Approval of a graph is separate from approval of the exact
source snapshot; watch mode explicitly opts into subsequent input changes.
A workspace job ID identifies a durable attempt, not a cache hit. An interrupted
effect is unknown, not retryable by default. Meta-Graph views, task receipts,
package snapshots and live GPU resource indices have different identities.

`loop-core::host_plan::native` binds an executable and a kit's selected profile
to an application and platform. A plan ID cannot start a program by itself.
`loop-replay` owns the older renderer and save protocol. `loop-host` with its optional
`loop-gpu` feature runs the [linked application profile](specs/host-kits.md#composed-application-profile-candidate)
without a workspace server, JavaScript runtime or domain-specific renderer.
A Rust embedder can replace the coordinator; a browser supplies its own trusted
translation and device adapters. Hosts dispose their own stores and devices.

The internal `@loop-kit/workspace` package describes immutable text snapshots,
pins, build receipts and checked Git change requests. `tooling/workspace.ts`
adapts files and Git; `tooling/github-change-port.ts` submits authenticated draft
PRs. Neither owns the graph, product persistence, grants or durable execution.

## Runtime boundaries

Capabilities may retain a pinned WIT source identity and binding dialect. The
official parser/codegen and TypeScript 7.1 content mapper proof use
[the WIT fixture](tooling/fixtures/wit/README.md) and `tooling/wit-*`;
`bun run contracts:generate` writes disposable output under `target/svg-editor-contract`.
Generated jco declarations are not
Polyengine runtime facades, and source hashes are not canonical world ABI digests.

**Host lifecycle expansion, 2026-10-20:** [the current contract](packages/host/LIFECYCLE.md) adds retained/transferred/borrowed leases, explicit shared generations, eager named services and bindings, task groups with cancellation/deadlines, partial-initialization ownership and registration activation. Factories receive narrow dependency objects; permissions stay in callers. Resource and lease signals have distinct lifetimes; `toLegacyHandle` is the explicit old raw-value/provider-signal adapter. The [independent monitor](examples/lifecycle-monitor/README.md) consumes real public tarballs in Bun, Node and a browser.

`@loop-kit/capabilities` defines an ID and version associated with a TypeScript service type. `@loop-kit/host` registers providers under exact capability/version identities with optional named services, creates independent provider instances by default or explicit shared generations, and groups handles in independently revocable scopes. Providers own instance cleanup. A handle carries an abort signal; cancellation is cooperative because its plain JavaScript value is not intercepted.

Scopes have host-local IDs, optional display names and optional parent ownership. Revoking a parent revokes descendants, aborting their work synchronously and awaiting cleanup. `Host.inspect()` exposes a cached, deeply frozen snapshot of registrations, scopes and pending/active/releasing acquisitions; `Host.subscribe()` provides coalesced microtask notifications isolated from lifecycle operations. Reflection contains no service values, signals, errors or lifecycle methods. Revoking scopes and unregistering providers remain visible until their cleanup finishes, including failed cleanup; completed records are removed. Names and parentage are diagnostics/ownership, not permissions. Applications keep any authorization binding private.

`Host.define()` documents an ID/version without providing it. Snapshots include a definition catalog with namespace and contract package derived from the ID. Provider registration automatically records unknown definitions without replacing explicit documentation. Definitions survive unregistration and are cleared on disposal; multiple documented versions do not relax exact-version acquisition. This catalog contains explicit display metadata, not inferred TypeScript members or authorization rules.

The generic TypeScript capability host does not automatically turn a WASM Component into a provider under a capability identity. The separate [Polyengine adapter](packages/component-polyengine/README.md) implements bounded document/semantic sessions and a separate import-free string-call Component session in dedicated workers; neither is an automatic capability-provider bridge. Trusted adapters explicitly map a guest contract to a registered provider. Pure sessions pin component/translation/world identities, deny all host imports before instantiation, serialize calls, and terminate on cancellation/deadline; payload checks do not establish canonical pre-lift allocation limits. [Native composition](packages/host-native/README.md) uses a checked surface transport and a separate Rust document runtime. Arbitrary remote provider placement remains future work.

The Rust host uses Wasmtime 48, an authored WIT application contract in `contracts/application/wit`, per-use scoped notes grant checks, and desktop/headless dispatch. The CLI embeds its starters from `crates/loop-cli/templates` and is released through manual GitHub workflows. The isolated `experiments/wasip3` probe retains pinned async WIT inputs and documents the current JavaScript generation limit.

Repository map: `packages/` includes both public SDKs and private tooling (see [release boundaries](DECISIONS.md)). `crates/` owns Rust implementation, `experiments/` holds probes, `site/` owns the website, and `scripts/` and `.github/workflows/` handle bootstrap, verification and distribution.

Browser kit configuration also supports explicitly pinned artifact assets. The CLI
captures local regular-file bytes separately from the bounded authored text snapshot,
checks digests/currentness, copies them into static/live output and serves only the
declared basenames. This delivery mechanism is not a guest filesystem grant; see
[the browser kit](packages/host-browser/README.md) for budgets and constraints.

## Renderer-free TypeScript composition

`@loop-kit/host` exports `headless()` and `bootstrapHeadless` for the explicit
`loop:profile/headless-ts@0.1.0` profile. Each launch creates a fresh host/scope,
checks declared provider registrations and disposes partial startup. The CLI's
trusted config path supervises headless run/dev/stop/restart with the existing
instance/epoch reservations. Headless dev has no source replacement yet;
standalone build rejects explicitly. This is same-user TypeScript execution, not
a Component engine, a Discord adapter, a GPU backend or a guest permission grant.

The browser kit also exports injected `createGpuSession` ownership for one device,
tracked buffers, textures and query sets, and exclusive canvas configuration.
It requests only optional features advertised by the adapter. Abort destroys
late-arriving devices; loss/disposal attempts owned cleanup. Shaders, pipelines
and untracked resources remain application-owned. This helper is not native wgpu
or wasi:webgpu support; see the [browser package](packages/host-browser/README.md)
for the scope of its browser and fake-platform checks.

## Proposed CLI host-kit composition

[HK1](specs/host-kits.md) separates the trusted kit that assembles a host from
providers that implement its imports. The [kit workshop](examples/kit-workshop/README.md)
exercises local assembly. It does not make every host dependency replaceable
at runtime. A linked provider can require a rebuild; a compatible guest can
use an existing slot. See [change modes](specs/host-kits.md#selecting-and-changing-providers).

The initial official targets are the browser and Rust/Wasmtime with Wry.
Third-party desktop integrations such as Electrobun use public ports; they
are not official dependencies or release gates. See [desktop evidence](docs/reference/desktop-hosts.md).
Choosing a kit does not isolate trusted code or replace a downstream product's UI.

## Shared vocabulary and product direction

A downstream host application is a consumer of this independent upstream ([isaac10334/loop](https://github.com/isaac10334/loop)). Consumer documentation and source stay in that application's checkout; locate it explicitly rather than assuming a machine-local path or package dependency.

| Term | Meaning and owner |
| --- | --- |
| Capability | Versioned service contract identity; Loop Kit supplies portable descriptors. Identity alone grants nothing. |
| Provider / adapter | Implementation of a contract / bridge to another implementation or transport. Placement does not change the caller's contract or policy obligations. |
| Scope / resource / lease | Lifecycle owner / owned implementation instance / consumer ownership ticket in `@loop-kit/host`. These are not grants. |
| UI element / surface / renderer | Semantic node type / revisioned UI frame-and-event session / trusted host mapping to DOM or another platform. `@loop-kit/ui` describes the first two; hosts render them. |
| React component | Host implementation unit. A component is not automatically a registered semantic element or a host application widget. |
| WASM Component | Component Model executable with declared imports/exports. Distinct from a React component; execution and permission enforcement require a concrete host. |
| Asset / widget definition / widget instance | host application's stored authored content / reusable widget recipe / placed, stateful occurrence. These product concepts are not Loop host resources or npm packages. |
| Layout / dock / overlay | host application composition / its placement authority / a presentation layer. Layer order, focus and interaction passthrough need explicit host policy; they are not capabilities provided by `@loop-kit/ui`. |
| Property descriptor / value reference | Portable editor metadata / source-and-key identity in `@loop-kit/ui`. These do not yet constitute a general expression engine, asset-reference resolver or shared persistence system. |

The direction is authored, inspectable configuration rendered by trusted adapters, with explicit service bindings and ownership. Reuse the current descriptors, controllers and guest bindings before adding another settings model. host application's asset references, theme resolution and widget placement remain product responsibilities unless a proven portable contract is extracted upstream. Keep runtime installation, instantiation, activation and execution separate.

Open investigations include richer property evaluation, remote machines/providers and alternative Component-to-DOM transport. No choice of transport, DOM protocol or WASI version is made here. Evaluate these against cancellation, resource lifetime, accessible rendering, capability denial and version compatibility; a DOM protocol alone does not establish guest isolation. Do not confuse the implemented document/semantic Component adapters with a generic Component/native/remote capability-provider adapter. The Rust host and isolated WASIP3 probe retain their own evidence, as described above and in [the probe README](experiments/wasip3/README.md).

## Enforced package ownership

`bun run repo check` keeps React and React DOM out of first-party packages, tooling, examples and starters. The compiler visitor checks static edges, literal dynamic imports, aliases, CommonJS calls and automatic JSX runtimes. It checks package manifests and resolved Bun lock entries, not prose, negative fixtures or downstream applications. `bun run check:packages` also checks clean installs of the actual tarballs for indirect dependencies. The check does not execute arbitrary loaders or inspect generated code strings.

The same visitor rejects calls named `useEffect`, `useLayoutEffect` or `useInsertionEffect`. Derive values during rendering, handle user actions in event handlers and register external cleanup with the owning scope. The check also rejects inline async `forEach` callbacks and async `Promise` executors: neither API joins the returned promise. Use an awaited `for...of` loop for ordered work or `await Promise.all(items.map(...))` for independent work. Return a promise directly from an async function. Under `tooling/`, do not discard `cancel`, `dispose`, `release` or `revoke` with a bare `void` call. Await asynchronous shutdown or handle rejection at the event boundary. This is a targeted syntax check, not proof that all promises settle.

`tooling/architecture-policy.json` is the versioned owner and dependency policy. `bun run repo check` resolves imports and re-exports, literal dynamic imports, import types, TypeScript aliases and real filesystem paths using the TypeScript compiler resolver. Both runtime and type-only imports count toward cycles. Computed module specifiers fail until reviewed as an exact exception. `bun test tooling` supplies deliberate rejection fixtures. CI runs these checks and consumes packed packages outside the workspace.

| Package | Owner | Role and allowed package dependencies |
| --- | --- | --- |
| `@loop-kit/capabilities` | Loop Kit runtime | Portable contracts; no workspace dependency |
| `@loop-kit/host` | Loop Kit runtime | Provider resolution, resource scopes, leases and disposal; capabilities |
| `@loop-kit/ui` | UI interaction | Renderer-independent semantic data, events and recording adapter; no workspace dependency |
| `@loop-kit/scripting` | Loop Kit runtime | Authored execution contracts and explicitly injected guest bindings; capabilities and ui |
| `@loop-kit/workspace` | Loop Kit authoring | Immutable text source/build/change-request contracts; no package dependency |
| `@loop-kit/host-browser` | Browser runtime | Official browser composition, bootstrap, semantic DOM renderer (`semanticDom`), and WebGPU helper; host and ui |
| `@loop-kit/host-native` | Native runtime | Typed native composition and semantic process bridge; host and ui |
| `@loop-kit/component-polyengine` | Component runtime | Dedicated worker document/semantic and import-free string-call adapters; ui |

The graph includes `host → capabilities`, `scripting → capabilities, ui`, `host-browser/host-native → host, ui`, and `component-polyengine → ui`; workspace and ui have no package dependencies. The policy file is the machine-checked owner of this graph. No package imports host application or the optional Rust implementations. Root exports are the only current npm entrypoints; publishing source for declaration maps does not make private paths an API. Runtime-installable host application contributions are a separate concept from these npm packages.

Package boundaries and internal roles are separate checks. Contracts contain identities and public schemas; domain contains pure algorithms and invariants; application implements use cases through injected ports; providers implement concrete ports; presentation adapts typed state and actions; composition constructs implementations and owns startup/disposal. Dependencies point inward: domain to contracts, application to domain/contracts, providers and presentation to those inward roles, composition to all roles. Providers and presentation cannot import each other. Cohesive packages may contain multiple roles; folders named for roles or explicit longest-prefix policy overrides identify internal boundaries. Current single-module packages have a default role. No speculative package split is required.

Inward code cannot import React/platform modules or read browser globals. Resource ownership is independent of authorization: host scopes and abort signals release and cancel work, while host application decides grants. Prefer small `createX` factories and specialized dependency ports over a service locator. Public reusable APIs document invariants, failures, cancellation and disposal beside their code; examples belong with reusable contracts, not decorative private comments.

Exceptions require exact file, target, rule, owner and reason, with a reviewed `exceptionLimit`. The current limit is zero. Diagnostics identify source, resolved target, rule and the public package entrypoint where applicable. No unknown dependency can be made legal by silently expanding a path wildcard.

## Source and native ownership

The `packages/*/src` trees are authoritative TypeScript implementation sources; `dist` is generated and package exports resolve there. `bun run repo context <package> --json` includes each real source path, exports, direct dependencies, reverse dependents and verification command. host application may consume snapshots or optional developer symlinks; it does not move this repository's Git history or CI ownership.

`crates/loop-host` and `crates/loop-cli` are active existing Rust release code, not obsolete code and not the current TypeScript host's implementation. The CLI's embedded starters live under `crates/loop-cli/templates`; existing Windows release, bootstrap and installation scripts remain necessary. `experiments/wasip3` is experimental. The scripting engine's pinned optional WASM build is separate from ordinary TypeScript consumers; this task does not claim fresh engine/native acceptance.

## Repository commands and agent handoff

- `bun run repo graph --json`: manifests, realpaths, resolved source edges and violations.
- `bun run repo check`: package/layer enforcement and manifest checks.
- `bun run repo affected [--base REF] --json`: tracked diff plus untracked files, changed packages and reverse dependents in dependency order. Shared policy/lock/root changes affect all packages.
- `bun run repo verify <package>`: build, typecheck and tests for that package and its dependency closure, then architecture fixtures.
- `bun run verify`: full TypeScript regression plus packed-consumer validation. Rust release gates remain in their existing workflow.
- `bun run repo context <package> --json`: compact machine-readable ownership and public API context.
- `bun run watch`: initial build and serialized dependency-ordered rebuilds of workspace packages after source edits. This refreshes linked `dist` and declarations without publishing.

An agent task names owned files/packages, public dependencies, forbidden changes, checks and acceptance evidence. Architecture/integration owns shared contract changes, Loop Kit runtime owns host/scripting, host application product/asset owns product contracts, UI/interaction owns surface adapters, verification/security independently reviews policy and evidence. These are assignments, not five always-running processes. One integrating owner coordinates a shared contract; agents must not edit it concurrently. Handoffs include changed sources, contract effects, unresolved issues and one next recommended slice. See `ENGINEERING_PLAN.md` for the active gate.


# Implementation specifications

Start with the [workspace engine](derived-workspace-and-meta-graph.md) for graph
identity, derived views, object-level variants and durable work. Each spec names
its own evidence boundary. Historical design alternatives are not current package
inventories. Check [architecture](../ARCHITECTURE.md), [decisions](../DECISIONS.md)
and package contracts before relying on a proposal.

| Order | Spec | Exit evidence |
| --- | --- | --- |
| Workspace change protocol | [Composition and authoritative replay](workspace/variant-protocol.md) | Proposed. Executable example: three individually valid changes violate a shared constraint. |
| Composition/design lane | [CLI host kits](host-kits.md), [proposed projects/help](host-kits-examples.md) | Explicit typed composition, trusted-config protocol, independent instances and optional skill catalog. Component application claims still require G1/G2. |
| 1 | [Async document runtime](async-document-runtime.md) | Same Rust Component bytes suspend on a granted document in browser and Wasmtime; denial/lifetime tests pass. |
| 2 | [Foreground development](foreground-development.md) | File edit/build/replace loop preserves its editor and rejects stale output. |
| 3 | [Cloud build](cloud-build.md) | One authenticated build survives worker restart, returns verified bytes and preserves tenant boundaries. |
| Supporting boundary | [Machine access and references](machine-access-and-references.md) | Scoped roots and reference resolution preserve identity, visibility and revocation. Implement only the operations the selected slice consumes. |
| Architecture RFC | [Multilingual architecture and layout](multilingual-architecture-and-layout.md) | Historical layout options and conformance rationale. Rust workspace logic now lives in `loop-core`; see the current ownership map above. |
| Inclusion & audit (`LK-50`) | [Rust-first micro-kernel inclusion criteria and audit](micro-kernel-inclusion-and-audit.md) | Historical audit and proposed inclusion criteria. See the locked publication surface in the decisions record. |
| Runtime OCap RPC (`LK-1`) | [WIT-first CapTP over `polymorph:iroh/endpoint`](runtime/captp-iroh.md) | Proposed RFC + verified `wasm32`-clean Rust spike (`crates/loop-captp`) proving 4-table routing, refcounted GC, 1-RTT promise pipelining, embargoed E-order short-circuiting, zero-trust 3rd-party handoffs, and fail-closed security tests over loopback transport; live `iroh` binding pending. |
| Workspace & Toolchain PR 1 (`LK-40`, `LK-49`) | [ExecutionContext, Multi-Plugin ToolchainProvider, and Pinned Bootstrap](toolchain-and-execution-context.md) | Implemented & verified: `loop:workspace-toolchain@0.1.0` WIT + `wasm32`-clean `loop-core::toolchain`, thin `proto` + hermetic local-fixture adapters, pinned Windows bootstrap, warm-cache offline & tamper denial proofs. |
| Workspace & Toolchain PR 2 (`LK-40`, `LK-49`, `LK-66`) | [Code-Defined Programmable Task DAG & Loop Repo Dogfood](code-defined-task-dag.md) | Implemented & verified: `loopkit:workspace-dag@0.1.0` WIT + sandboxed Wasm Component planner (`repo-dag-planner`), `wasm32`-clean `loop-core::task_dag`, `loop plan`/`loop dag run`/`loop dag verify`, real Loop repo multi-target dogfood (`bun` & `node-pnpm` agnostic), offline reuse of tools with fresh check execution & tamper/cancellation proofs. |
| Workspace engine | [Object revisions, derived views and change](derived-workspace-and-meta-graph.md) | Implemented: local partial views and whole-head file reconciliation. Proposed: fork updates, contract impact checks, consistent promotion and portable runs. |

Each implementation starts with a reviewed baseline and assigns exact files after
`repo context`. Keep public WIT under `contracts/`, generated bindings under their
own source/tool receipts, and runtime-specific adapters behind public ports.

Use focused examples and generated inputs for policy/race invariants. For each
acceptance case, identify a realistic bad implementation it rejects. A small
mutation probe can establish that an important denial test would detect a missing
check; a blanket mutation-percentage target would not prove runtime correctness.

The [execution plan](../docs/development-alpha/execution-plan.md) sequences gates.
The integrator records
questions in root `QUESTIONS.md`, rather than forking decision lists across specs.

# Implementation specifications

Selected direction, October 30, 2026. These specifications describe proposed work;
the new async document profile, foreground development server and managed cloud
service have not passed their gates. Existing behavior belongs to
[ARCHITECTURE.md](../ARCHITECTURE.md) and package contracts.

| Order | Spec | Exit evidence |
| --- | --- | --- |
| Composition/design lane | [CLI host kits](host-kits.md), [proposed projects/help](host-kits-examples.md) | Explicit typed composition, trusted-config protocol, independent instances and optional skill catalog. Component application claims still require G1/G2. |
| 1 | [Async document runtime](async-document-runtime.md) | Same Rust Component bytes suspend on a granted document in browser and Wasmtime; denial/lifetime tests pass. |
| 2 | [Foreground development](foreground-development.md) | File edit/build/replace loop preserves its editor and rejects stale output. |
| 3 | [Cloud build](cloud-build.md) | One authenticated build survives worker restart, returns verified bytes and preserves tenant boundaries. |
| Supporting boundary | [Machine access and references](machine-access-and-references.md) | Scoped roots and reference resolution preserve identity, visibility and revocation. Implement only the operations the selected slice consumes. |
| Architecture RFC | [Multilingual architecture and layout](multilingual-architecture-and-layout.md) | Option C: retain nine TypeScript packages, separate proposed `loop-core` and `loop-host-native`, and use root `contracts/` and `conformance/`; WIT relocation and first TypeScript vectors are implemented, Rust extraction remains unimplemented. |
| Inclusion & audit (`LK-50`) | [Rust-first micro-kernel inclusion criteria and audit](micro-kernel-inclusion-and-audit.md) | Proposed (awaiting owner sign-off): four-gate inclusion criteria and keep/merge/port-to-Rust/move-downstream audit of all 9 TS packages and 2 Rust crates; no cuts performed. |
| Runtime OCap RPC (`LK-1`) | [WIT-first CapTP over `polymorph:iroh/endpoint`](runtime/captp-iroh.md) | Proposed RFC + verified `wasm32`-clean Rust spike (`crates/loop-captp`) proving 4-table routing, refcounted GC, 1-RTT promise pipelining, embargoed E-order short-circuiting, zero-trust 3rd-party handoffs, and fail-closed security tests over loopback transport; live `iroh` binding pending. |
| Workspace & Toolchain PR 1 (`LK-40`, `LK-49`) | [ExecutionContext, Multi-Plugin ToolchainProvider, and Pinned Bootstrap](toolchain-and-execution-context.md) | Implemented & verified: `loop:workspace-toolchain@0.1.0` WIT + `wasm32`-clean `loop-core::toolchain`, thin `proto` + hermetic local-fixture adapters, pinned Windows bootstrap, warm-cache offline & tamper denial proofs. |
| Workspace & Toolchain PR 2 (`LK-40`, `LK-49`, `LK-66`) | [Code-Defined Programmable Task DAG & Loop Repo Dogfood](code-defined-task-dag.md) | Implemented & verified: `loopkit:workspace-dag@0.1.0` WIT + sandboxed Wasm Component planner (`repo-dag-planner`), `wasm32`-clean `loop-core::task_dag`, `loop plan`/`loop dag run`/`loop dag verify`, real Loop repo multi-target dogfood (`bun` & `node-pnpm` agnostic), warm-offline cache hits & tamper/cancellation proofs. |
| Workspace & Toolchain PR 3 (`LK-46`, `LK-64`) | [Portable Derived Workspace View & Append-Only Meta-Graph Seed](derived-workspace-and-meta-graph.md) | Implemented & verified: `wasm32`-clean `loop-core::meta_graph` + pluggable `TruthStore`, `LocalTruthStore` (`events.jsonl` + CAS blobs, Git ingress-only), `loop workspace {ingest, materialize, reconcile, log}`, partial slice -> PR 2 DAG -> edit -> cache invalidation -> append-only reconcile proof. |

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

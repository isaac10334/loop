# Implementation specifications

Start with the [workspace engine](derived-workspace-and-meta-graph.md) for graph
identity, [selective sync](derived-workspace-and-meta-graph.md#storage-and-selective-sync)
and [the portable engine](derived-workspace-and-meta-graph.md#one-engine-several-hosts).
Follow a task through [host and provider selection](host-kits.md#selecting-and-changing-providers),
[contract evolution](../contracts/README.md#evolving-a-contract) and
[personal Node execution](cloud-build.md#personal-nodes-first). Each spec names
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
| Runtime OCap RPC (`LK-1`) | [CapTP and Iroh](runtime/captp-iroh.md) | [Native resources and paired reads](../crates/loop-captp/README.md) over loopback, including a separate browser relay fixture. The Component endpoint remains proposed. |
| Workspace & toolchain (`LK-40`, `LK-49`) | [Tool providers and bootstrap](toolchain-and-execution-context.md) | Native Rust adapters, standalone WIT, fixture tests and a pinned Windows seed. Test stubs do not qualify actual tool acquisition or isolation. |
| Workspace & Toolchain PR 2 (`LK-40`, `LK-49`, `LK-66`) | [Code-Defined Programmable Task DAG & Loop Repo Dogfood](code-defined-task-dag.md) | Implemented & verified: `loopkit:workspace-dag@0.1.0` WIT + sandboxed Wasm Component planner (`repo-dag-planner`), `wasm32`-clean `loop-core::task_dag`, `loop plan`/`loop dag run`/`loop dag verify`, real Loop repo multi-target dogfood (`bun` & `node-pnpm` agnostic), offline reuse of tools with fresh check execution & tamper/cancellation proofs. |
| Workspace engine | [Object revisions, derived views and change](derived-workspace-and-meta-graph.md) | Separate local proofs: partial files, object previews, SQLite decisions and read-only Git comparison. Multiplayer sync and one portable engine remain targets. |

Each implementation starts with a reviewed baseline and assigns exact files after
`repo context`. Keep public WIT under `contracts/`, generated bindings under their
own source/tool receipts, and runtime-specific adapters behind public ports.

Use focused examples and generated inputs for policy/race invariants. For each
acceptance case, identify a realistic bad implementation it rejects. A small
mutation probe can establish that an important denial test would detect a missing
check; a blanket mutation-percentage target would not prove runtime correctness.

The [alpha plan](../docs/development-alpha/execution-plan.md) explains the original
gate numbers above. For current prerequisites follow the dependencies on the
[release work issues](../docs/reference/agent-workflow.md#planning-and-claims). Keep open decisions in [QUESTIONS](../QUESTIONS.md).

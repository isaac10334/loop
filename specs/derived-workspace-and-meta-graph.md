# Portable Derived Workspace View & Append-Only Meta-Graph Seed

Status: **Implemented & Verified (PR 3 vertical slice)** — aligns with `VISION.md`, `LK-46`, and `LK-64`.

## Observable Outcome

A Loop workspace is modeled as a portable graph entity (`loop-meta-graph-v1`) in `crates/loop-core/src/meta_graph.rs` (`wasm32`-clean) backed by a pluggable append-only **Source of Truth** store (`TruthStore`, distinct from Git, treating Git strictly as an ingress/sync view). Any host can materialize a **partial workspace slice** (one crate/package + its declared contract dependencies, without needing the whole repo tree or `.git`), execute PR 2's code-defined Wasm Component Task DAG against that derived view, edit files locally, detect cache/receipt invalidation on mutation, and reconcile edits back as a hash-chained append-only truth event with a deterministic diff and `ReconcileReceipt`.

## Contracts & Boundaries

1. **Portable Meta-Graph & Truth Store (`crates/loop-core/src/meta_graph.rs`, `wasm32`-clean):**
   - `WorkspaceGraph` (`loop-meta-graph-v1`) with typed `WorkspaceNode`s (`RootConfig`, `Contract`, `Crate`, `Package`), dependency edges, and content-addressed file digests (`sha256:...`).
   - `TruthStore` trait + `MemoryTruthStore` (portable for browser/Wasm) and `verify_truth_chain` (hash-chained `seq = 1..N` tamper detection).
   - `plan_derived_view` resolves exact transitive dependency closures for partial materialization (`loop-derived-view-v1`).
   - `reconcile_derived_view` computes deterministic sorted `GraphFileChange` diffs, rejects diverged heads (`E_RECONCILE_CONFLICT`), and emits a hash-chained `PartialReconcile` `TruthEvent` + `ReconcileReceipt` (`loop-reconcile-receipt-v1`).
2. **Native Host & CLI (`crates/loop-cli/src/meta_graph_host.rs`):**
   - `LocalTruthStore`: append-only JSONL event log (`events.jsonl`) + SHA-256-verified content-addressed blob store (`blobs/`), completely independent of `.git`.
   - CLI subcommands: `loop workspace ingest`, `loop workspace materialize`, `loop workspace reconcile`, `loop workspace log`.

## Executable Acceptance

- `cargo check --locked -p loop-core --target wasm32-wasip2`
- `cargo test --locked -p loop-core meta_graph`
- `cargo test --locked -p loop-cli meta_graph_host`
- `pwsh -File scripts/test-derived-view.ps1 -Binary target/debug/loop.exe`

# Code-Defined Programmable Task DAG & Loop Repo Dogfood

Status: **Implemented & Verified (PR 2 vertical slice)** — aligns with `VISION.md`, `LK-40`, `LK-49`, and `LK-66`.

## Observable Outcome

Build and verification task graphs are authored in a real language (Rust compiled to a sandboxed Wasm Component implementing `loopkit:workspace-dag@0.1.0/task-planner`) rather than YAML or a bespoke DSL. `loop plan` produces a deterministic, topologically ordered `TaskPlan` with zero tool execution; `loop dag run` leases every tool through `ExecutionContext` + `ToolchainProvider`, reruns native checks even with a warm tool cache, supports cooperative cancellation with joined cleanup, and emits verifiable `DagReceipt`s checked byte-for-byte by `loop dag verify`.

## Contracts & Boundaries

1. **WIT Contract (`contracts/workspace-dag/wit/task-dag.wit`):**
   - `world task-planner` exports `plan(workspace-context) -> result<task-graph, string>`.
   - Hosted in `crates/loop-host/src/task_dag.rs` (`TaskPlannerComponent`) with Wasmtime fuel limits (`10_000_000`), memory limits (`16 MiB`), and an empty `WasiCtx` (zero preopened directories, zero env, zero network, zero process authority).
2. **Portable Core DAG Engine (`crates/loop-core/src/task_dag.rs`, `wasm32`-clean):**
   - Validates task IDs, tool IDs, input/output paths, missing dependencies, and cycles; computes deterministic Kahn topological order and canonical `graph_digest`.
   - Computes action identity from the canonical node (including output expectations and network policy), tool pin, sorted input tree and dependency outputs. The native host adds the planner, platform and forwarded environment. It compares declared trees before and after execution and before issuing the receipt. This detects persistent drift, not transient writes or undeclared reads. The general executor always runs native commands afresh. Tool acquisition and Cargo compilation can still be warm.
   - Constructs and verifies `DagReceipt` (`loop-dag-receipt-v1`) with fail-closed digest and output completeness checks. The verifier rebuilds the canonical plan before reading any output. The native host reserves `out/<task-id>.json` for check receipts; it replaces only matching prior receipts and rejects other occupied outputs. Use a fresh output root for generated artifacts. An integrity check is not a signature or proof that an external runner was trusted.
3. **Real Loop Repo Dogfood (`contracts/workspace-dag/repo-dag-planner/` + `scripts/test-repo-dogfood.ps1`):**
   - `rust-core-wasm-check` (`cargo check --locked -p loop-core --target wasm32-wasip2`) precedes `ts-workspace-conformance`. Bun runs package tests. Optional `-NodeVersion 24.14.1` checks the built SDK snapshot with Node after proving unapproved execution fails. `node-pnpm` tests planning only.
   - The full Windows check first runs each selected graph directly. After removing the tool fixtures it previews and runs the root `check` task against the same declared inputs, then verifies the fresh receipt against the **original** plan and current outputs. Neither the receipt nor a warm tool cache authorizes a new run.
   - Direct `cargo test --locked` and `bun run verify` commands remain completely intact as the repository's baseline and recovery path.

## Reuse one local Rust metadata result

A trusted host can opt into [RustMetadata::run](../crates/loop-host/src/dag_host/rust_metadata.rs).
The CLI still runs checks afresh. Keep the stable rustup installation, OS,
private temporary directory and destination under one trusted writer.
Approve an `installed` pin for `rustc` and supply an offline grant. Set both
digests to the compiler executable digest and omit the source URI.
Drop the retained local result to discard its temporary file. A serialized
receipt cannot authorize a restore or transfer trust to another runner.

Use [compile_deterministic](../crates/loop-host/src/task_dag.rs) with a host pin.
Each invocation gets fresh memory, an empty linker, canonical NaNs, no threads
or relaxed SIMD, ten million fuel units and a 1 MiB lifting budget. The host
accepts one offline `rustc` node at `.` with input `src`, output `result.rmeta`,
no arguments and no dependencies. The host fixes the command and target.
It runs the planner and checks the grant, policy and tool on every call.

Supply a complete source snapshot rooted at `src/lib.rs`. This profile accepts
ASCII Rust modules, including generated modules and declarative macros. It
rejects attributes, explicit externs and includes even in comments. It never
runs Cargo, build scripts, procedural macros, a linker or the compiled code.
Use the general executor for other projects. This restriction assumes trusted
native tools and does not provide OS isolation.

The host maps the temporary source root to `/loop` in compiler metadata.
It hashes every snapshot member, compiler runtime and target library.
It checks compiler dep-info against the materialized tree and the sole explicit
environment value, `LOOP_VALUE`. An unused source addition also causes a miss.
Only a successful local producer can supply the output digest. A matching key
with a missing or corrupt blob fails. Restore requires a vacant destination.

To measure actual compiler launches and elapsed time with a reviewed local
rustup installation, run the following in PowerShell.

```powershell
$env:LOOP_RUST_SYSROOT = rustc --print sysroot
$env:LOOP_RUST_TARGET = (rustc -vV | Select-String '^host: ').Line.Split(' ')[1]
$env:LOOP_RUST_VERSION = (rustc --version).Split(' ')[1]
cargo test --locked -p loop-host --all-features --lib real_rustc_restore -- --ignored --nocapture
```

### Check reuse across clean Actions runners

The [PR workflow](../.github/workflows/task-reuse.yml) exercises the same
planner and action in three fresh jobs. Each builds its own test harness.
Compare the action key and output digest in the producer and consumer logs.
The fixture must launch rustc once on the producer and zero times on the
consumer. Counts exclude building the harness. The independent cold job
receives no artifact and must catch a seeded error in a nested module.

Only same-repository PRs can exchange results. Actions delivers the producer's
receipt digest through the successful job's `needs` output. The
[test adapter](../crates/loop-host/src/dag_host/rust_metadata/tests/actions.rs)
checks that digest before parsing the artifact. It checks the policy version,
repositories, workflow, merge revision, run and attempt against the consumer's
context. The engine checks current inputs, approval, grant and output bytes.
A mismatch fails the probe. Rerun all jobs together after a failed attempt.

Trust stops at this PR run. A contributor who controls the workflow can
change the probe. No other run, installed host or release accepts its results.
Fork PRs run only the cold probe. Existing clean-room checks remain independent.

## Project recipes

The version 1 [literal task catalog](../docs/cli.md#share-a-recipe-and-give-it-a-local-name)
accepts a pinned `recipe` on `local:dag-check@1`. A recipe binds the planner
Component, runtime selector, canonical graph digest and 1–512 distinct
portable input roots. Up to 16 one-hop aliases share that binding. The
[portable parser](../crates/loop-core/src/workspace_preview.rs) validates
the entire namespace before selection. A redirect chain cannot be expressed.
Use `discover_catalog` to retain the recipe and alias target. The original
`parse_catalog` and three-field `Binding` remain available for legacy inputs.
That API refuses new recipes because it cannot retain their review pins.

Discovery uses the declaration alone. Capture runs the existing `plan(ctx)`
export in the bounded planner host. Recipe captures include `runtime` in
the graph envelope. Older captures without recipes retain their original
shape. The [shared check](../crates/loop-core/src/workspace_preview/recipe.rs)
validates raw input declarations, canonicalizes the graph and checks tool
policy before the execution host reads task input trees. A transport
digest cannot substitute for the separately reviewed recipe. The actual
planner graph and the requested name remain part of host approval.

The [two-project proof](../scripts/test-task-recipes.ps1) uses one external
planner. It compares the plan in a relocated CLI, Chrome and standalone
Wasmtime. Each project retains its own source fingerprint and execution
receipt. A catalog cannot supply an executable path, approve tools or
transfer another name's execution approval.

## Executable Acceptance

- `wasm-tools component wit contracts/workspace-dag/wit`
- `cargo build --manifest-path contracts/workspace-dag/repo-dag-planner/Cargo.toml --target wasm32-wasip2 --release`
- `cargo check --locked -p loop-core --target wasm32-wasip2`
- `cargo test --locked -p loop-core task_dag`
- `cargo test --locked -p loop-cli dag_host`
- `pwsh -File scripts/test-repo-dogfood.ps1 -Binary target/debug/loop.exe`

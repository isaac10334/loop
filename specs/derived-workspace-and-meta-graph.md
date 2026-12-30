# Workspace engine: object revisions, derived views and change

**Implemented locally:** [partial file views](#implemented-local-baseline),
[bounded text-object selection and single-operator decisions](../docs/portable-development.md#accept-named-objects-locally),
[two-member loopback sync](../docs/portable-development.md#share-a-text-project-on-loopback)
and [local development jobs](../examples/development-host/README.md). **Proposed:**
general multiplayer sync and a common engine for all workspaces.
For selection, sharing, conflict handling and authoritative replay, use the
[variant protocol](workspace/variant-protocol.md). See also
[architecture](../ARCHITECTURE.md#workspace-engine) and
[open choices](../QUESTIONS.md#workspace-change-policy).

## Observable outcome

I fork a widget, change its keyboard behavior and keep the rest of my app
pinned. Its author fixes a rendering bug. I can take that fix without adopting
the author's entire workspace, overwriting my keyboard behavior or updating
another app that uses the original. I can see which consumers need a rebuild,
which need a migration and why. I can do this without a Git checkout.

## Five terms

| Term | Meaning | Example |
| --- | --- | --- |
| Graph | Independently versioned objects and typed relationships between them. | A widget implements a contract, uses a theme and is built by a recipe. |
| Workspace | A programmable selection of roots, bindings, tasks and policies over the graph. A resolved generation pins the selected revisions. | My site and its editor select different providers for the same contract. |
| View | A projection of a selection at a known base, optionally including proposed edits. | A directory, a browser editor or an agent's bounded context. |
| Host | A runtime that supplies explicitly granted operations and owns their resources. | A browser previews a widget; a workstation compiles it. |
| Variant | A proposal changing selected objects or bindings against recorded bases. | An agent tries a new widget and a compatible theme without touching the active selection. |

A **fork** has a distinct identity and durable upstream lineage. A variant can
propose a fork, update it or disappear without publishing anything. A view can
switch between variants. Two views can show the same variant. Neither copying
a directory nor opening a view creates a fork or grants write access.

## Identity and storage

Give an object a stable identity independent of path, repository, owner display
name and content. Revisions are immutable and record parents, payload digests,
contract references and typed edges. Identical bytes can belong to distinct
objects. A release names a revision and its artifacts; a mutable channel is a
selection input, never a reproducible pin. A graph object can be a recipe,
contract, document or source unit without being an executable Wasm Component.

Choose an object boundary when something needs an independent history, reuse,
update or review. Files can be payloads of one object. Finer-grained field or
operation merges require a schema that defines their meaning. Don't assign a
public identity to every line, or assume a text merge preserves an invariant.

The **meta-graph** connects objects across projects. It does not require one
world database. A **desk** arranges a person's views, queries and preferences
across workspaces. Opening a second desk should not duplicate the project.
Record what is local-only before discarding a view. Never inherit machine paths,
trust decisions, keys or live handles through import, restore, fork or enrollment.

A view records its base revisions, projection rules, covered paths or fields and
write mapping. Translate edits through that mapping. Reject ambiguous ownership,
missing observations and unmapped additions until resolved. An omitted object
is not a deletion. A rename can preserve identity. An explicit deletion must
check incoming references. Keep unpublished edits recoverable before rematerializing.

### Storage and selective sync

A selection names the roots. Its **closure** includes the dependencies needed
for a specific operation. Editing a panel might need source and WIT; running it
might need only a verified binary and its imports. Ask for missing, authorized
records by digest. Offer a full offline export when requested. Never assume that
an object ID, content hash or shared link authorizes a read. Report incomplete
availability without naming hidden dependencies.

| State | Proposed store and sharing boundary |
| --- | --- |
| Accepted generation, typed edges, immutable revisions, review decisions | Transactional project store with one accepted writer per set. A Loop-owned project can run on a personal machine or Cloud. A Git-owned project records the confirmed commit and mapping. |
| Source, checkpoints and outputs | Content-addressed blobs with separately authorized references. Local files or managed object storage. Keep reviewed bases and rollback inputs reachable; collect only after retention and reference checks. |
| Private variant, shared draft | Local journal first. Opt in to account sync or explicitly share with selected project members. Retain parents, both concurrent tips and unsent operations. A shared draft is not accepted history. |
| Desk, saved filters, personal bindings | Per-user preferences, optionally synchronized. Reference object and variant IDs. A shared change to a required binding goes through review. A stale desk must not resurrect access. |
| Members, devices, connections, runs and audit | Access-controlled service records. Link decisions and receipts to graph revisions. Keep secrets in the broker and live handles in the owning host. Presence expires; it is not a lock. |
| Releases | Separate Registry namespace, visibility, provenance and retention. Publish selected immutable inputs explicitly. Never expose drafts, personal settings or other blobs sharing the same backing store. |

**Example.** Alice opens just the panel and edits its label offline. Bob edits
an unrelated test. On reconnect, fetch accepted decisions since Alice's cursor,
verify the base, then recheck her recorded reads, writes, dependencies, policy
and combined invariants. If still valid, propose her edit against the new head,
keeping Bob's test. Recompute the review and commit only against that checked
head. If Bob changed the panel contract, retain both tips, explain the affected
consumer and require a reviewed successor. If the adapter lacks read coverage,
refuse rather than guessing. A lost commit reply is resolved by request ID.

Use the [variant protocol](workspace/variant-protocol.md#sharing-and-offline-synchronization)
for cursor gaps, replay and fencing. A pinned, bounded Component may propose
resolutions or migrations. The writer independently validates the complete
selection; a proposal cannot authorize itself. Test disjoint edits that break
a joint constraint as well as independent edits that commute. Real-time text
editing can be added by an editor without changing the acceptance protocol.

## Updating a fork

1. **Choose the upstream revision.** Fork `F@1` from `W@7`. Keep the last
   incorporated upstream revision (`W@7`), not just a link to the latest release.
   Pin `F@2` with the local keyboard edit. Discover `W@8` without changing any pin.
2. **Compare three states.** Compare `W@7 → F@2` and `W@7 → W@8`. Match objects
   and edges by identity and lineage, not checkout paths. Stage a candidate
   `F@3` with the rendering fix. Show both inputs, retained local edits and any
   unresolved values. Missing ancestry requires an explicit mapping or manual
   reconciliation, never a guessed merge. After accepting all of `W@8`, record
   that base so the same update is a no-op. For a partial pick, retain the prior
   base and track the selected changes; never mark the entire release integrated.
3. **Compute impact.** Compare old and candidate dependency edges and walk
   reverse dependents in the selected generation, including removed bindings.
   Distinguish source rebuilds, contract compatibility, persisted-state migration
   and new authority. A matching WIT signature alone cannot establish behavior,
   resource lifetime or permission compatibility. Show each affected consumer,
   the path that reached it, required checks and unknowns. Missing dependency
   evidence widens verification or blocks promotion; it never means no impact.
4. **Resolve at the smallest safe boundary.** A policy may compose compatible
   edits. Conflicting fields, delete-versus-edit, changed imports and migrations
   require a reviewed resolution or a verified domain-specific rule. Two edits
   to different objects can still conflict through a shared contract. Keep the
   old generation runnable while the candidate is incomplete.
5. **Promote a consistent selection.** Bind verification and approval to exact
   candidate revisions, relevant read dependencies, affected bindings, policy
   and effects. Revalidate those expectations at commit. If an unrelated object
   advanced, preserve it and re-evaluate impact; stale inputs invalidate the
   affected checks. Commit the accepted set and new selection atomically within
   one authority. Readers see all old or all new pins. Keep the prior generation
   reachable for rollback. Never claim rollback reverses a sent message, an
   external write or an irreversible migration.

The unit of **comparison** is an object or a schema-defined part of it. The
unit of **acceptance** is the smallest set that must move together. The unit of
**materialization** is whatever the current view needs. They need not coincide.

## Authority and synchronization

Name the accepted writer for each object or project and the direction of each
adapter. A Loop-native project can export to GitHub, a file service or a custom
API. An externally maintained dependency can instead accept changes upstream;
Loop then tracks a confirmed revision and sends proposals. A local fork can
have a different writer. Changing ownership needs an explicit handoff.

Each adapter records external revision, base, mapping, origin and delivery ID.
Deduplicate retries and echoes. If a destination cannot check a base, offer an
export or reviewed import rather than pretending it supports safe two-way sync.
A backup is a restore source, not another writer. Across independent authorities,
track pending, accepted and rejected proposals separately. Do not activate a
selection requiring an unconfirmed external revision or promise a distributed
transaction across unrelated services.

## One engine, several hosts

**Implemented for read-only checks.** The [preview interface](../contracts/workspace-engine/wit/preview.wit)
accepts a partial selection, literal catalog, named task, tool profiles and the
graph emitted by a pinned planner. The [CLI and browser proof](../docs/cli.md#preview-a-named-check-offline)
also invokes the same binary from standalone Wasmtime. The old CLI-only
catalog parser, reserved-name checks, binding checks and profile filename
predicate moved into portable Rust. The guest reuses `plan_derived_view` and
`plan_dag`. Its synthetic ingress event identifies the supplied snapshot.
It makes no claim about authenticated history or the current disk.

The selection and graph each have a 1 MiB limit. The catalog is at most
64 KiB. At most 128 distinct tool IDs and 16,384 file or implied directory
entries can participate. Repeated directory expansion counts against the same
16,384-visit budget across tasks. Explicit empty directories cannot be
represented. The receipt strings together may occupy at most 4 MiB. A trap
or host budget failure is distinct from a typed refusal.

The native host independently reconstructs the execution plan and checks the
live inputs, grants, tool cache and approval. The object decision store owns
transactional rechecks. The resident journal owns recovery. Routing these
effects through a common portable interface remains a target. The existing
graph planner still exports `plan(ctx)` and cannot start a process.

The engine computes selections, proposals, impact, eligibility and task graphs.
Choose a [qualified guest language](toolchain-and-execution-context.md#guest-languages-and-playground-routes)
for the target world. Keep a proven pure Rust implementation when it can run
on the portable path. A runtime provider instantiates Components under budgets.
The host owns instances, services, policy, I/O and disposal. It must independently
check actual effects against current grants and the preview digest. Never make
the planner its own installer, authority or sole means of recovery.

| Provider family | First operation to prove |
| --- | --- |
| Language | Infer inputs, dependencies and diagnostics for a small MoonBit, Rust or TypeScript project. |
| Toolchain | Acquire and verify a pinned tool or offline compiler bundle. |
| Task | Compose a reusable check and a project rule without extending the CLI. |
| Execution | Run that plan with a bounded browser worker or a consenting native executor. |
| Infrastructure | Reserve capacity, enforce a limit and release an existing worker. |
| Runtime | Load the same guest through Wasmtime and a browser adapter. |
| Storage | Resolve an authorized revision and retrieve its payload locally or remotely. |
| Integration | Propose a change to a selected GitHub repository and reconcile its result. |
| Identity and connection | Select an account and bind a scoped session without exporting a secret. |
| Application | Open a pinned project with an editor or preview implementation. |
| UI contribution | Replace one diagnostic panel without resetting its parent or sibling. |

These are roles, not one plugin interface or eleven compulsory packages. Reuse
[existing contracts](../contracts/README.md). Require one runnable provider and
an independent consumer for each advertised role, including a denial and cleanup
case. Show unsupported targets explicitly. See [binding changes](host-kits.md#selecting-and-changing-providers)
and [execution placement](toolchain-and-execution-context.md#choosing-a-tool-for-a-task).

## Tasks, hosts and Harness

The [task DAG](code-defined-task-dag.md) and [toolchain](toolchain-and-execution-context.md)
are starting points. The target is one planner for CLI, editor and agents. Task
names such as `dev` are discoverable intents. Resolve explicit local or Registry
provider identities and defaults into pinned plans. Show inputs, effects,
required tools and grants before execution. Discovery cannot run configuration
or installers. A host may remember consent for a verifiable executable closure
and scope, not for arbitrary future code under a path.

Embed the portable planner first. A service can own long-lived attempts when
clients detach. A browser or Wasm host needs its own conformance proof; a Rust
target check alone does not prove it can execute the plan. Hosts supply disk,
processes, network and credentials. Agent write policy may allow direct edits
or a variant; promotion is a separate decision.

A task definition yields a pinned plan. A durable run belongs to the workspace;
a host leases an attempt. Closing a panel detaches the viewer. Closing the only
process does not keep an embedded attempt alive. On reconnect, show the last
confirmed checkpoint and distinguish running, unreachable and interrupted.
Transfer requires a compatible checkpoint, new grants and a new fence. Reject
late results from the old attempt. If authority cannot be established during a
partition, preserve local work but do not assume exclusive execution. Reconcile
uncertain effects before retrying. See [cloud jobs](cloud-build.md#jobs-and-persistence).

## Implemented local baseline

[Portable core](../crates/loop-core/src/meta_graph.rs) defines `WorkspaceGraph`
(`loop-meta-graph-v1`), `RootConfig`, `Contract`, `Crate` and `Package` nodes,
file digests, `TruthStore`, `MemoryTruthStore` and `verify_truth_chain`.
`plan_derived_view` selects a transitive closure (`loop-derived-view-v1`).
`reconcile_derived_view` rejects **any** changed base event digest with
`E_RECONCILE_CONFLICT`. Missing observations refuse the entire edit. An
addition needs an explicitly selected crate or package with an existing,
unambiguous directory matching its ID. The reconciler stages the sorted
changes before replacing the graph and returns a `PartialReconcile` event
and `ReconcileReceipt`. It never advances a Git ref.

The [provider adapter](../crates/loop-cli/src/meta_graph_host/decisions/provider.rs)
maps a validated SQLite text snapshot to the same graph closure resolver.
Each object has one WAT file. Only the selected root can change. The adapter
checks import names against direct edges and sends the replacement through
[`selection`](../crates/loop-core/src/selection.rs) and explicit review.
[Offline transfer](../docs/portable-development.md#edit-one-webassembly-provider-offline)
retains accepted snapshots and fork bases for one trusted operator. It
does not merge concurrent edits, admit other writers or export a subset
of a partially authorized database.

The [CLI adapter](../crates/loop-cli/src/meta_graph_host.rs) uses a local JSONL
event log and SHA-256 blobs independent of `.git`. `loop workspace` exposes
`ingest`, `materialize`, `reconcile` and `log`. The existing proof exercises a
partial view, DAG execution, edit, invalidation and reconciliation:

```powershell
cargo check --locked -p loop-core --target wasm32-wasip2
cargo test --locked -p loop-core meta_graph
cargo test --locked -p loop-cli meta_graph_host
pwsh -File scripts/test-derived-view.ps1 -Binary target/debug/loop.exe
```

## Acceptance cases for the proposed model

- Materialize one widget from a monorepo and again from a mixed-origin graph.
  Count transferred objects and bytes. Editing it must not delete omitted peers.
- Apply the fork example twice. Preserve the keyboard edit, apply the fix once,
  keep the other app pinned and surface a same-field conflict without data loss.
- Race an unrelated edit, then change a contract consumed by both proposals.
  Preserve the first edit; reject stale approval in the second case. Crash during
  promotion and verify no reader sees a mixed generation.
- Disconnect two hosts, revoke one, resume an authorized attempt and deliver a
  late result. Accept at most one result. Duplicate an external notification and
  verify it does not create another change.
- Restore a pinned project and fork history on a fresh host without Git or the
  original Cloud service. Verify every digest, reject a missing blob, require
  fresh grants and rerun the selected checks before trusting the restored view.

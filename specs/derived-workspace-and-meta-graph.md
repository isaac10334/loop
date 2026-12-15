# Workspace engine: object revisions, derived views and change

**Implemented:** local graph ingestion, partial filesystem views and file-level
reconciliation against one event head. **Design direction:** the object model
below. The proposed algorithms and acceptance cases are not v1 behavior or a
new wire format. For selection, sharing, conflict handling and authoritative
replay, use the [variant protocol](workspace/variant-protocol.md). See also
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

| State | Owner and transfer rule |
| --- | --- |
| Shared intent, selected revisions, bindings and accepted changes | Versioned workspace records. Export the pinned closure with its provenance. |
| Source and artifact bytes | Digest-checked storage. Authorize reads independently of knowledge of a digest. |
| Unpublished changes, drafts and layout | Personal or shared by explicit choice. Record what is local-only before discarding a view. |
| Tool paths, trust decisions, keys and live handles | Host-local. Never inherit them through import, restore, fork or enrollment. |
| Durable runs and checkpoints | Workspace run history with separately authorized payloads. Presence and advisory editing claims expire. |

A view records its base revisions, projection rules, covered paths or fields and
write mapping. Translate edits through that mapping. Reject ambiguous ownership,
missing observations and unmapped additions until resolved. An omitted object
is not a deletion. A rename can preserve identity. An explicit deletion must
check incoming references. Keep unpublished edits recoverable before rematerializing.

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
`E_RECONCILE_CONFLICT`. It compares observed files with the manifest, including
deletions of previously listed files, and produces sorted `GraphFileChange`
records, a `PartialReconcile` event and `ReconcileReceipt`. This is not yet an
object merge. A hash chain alone does not authenticate a writer.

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

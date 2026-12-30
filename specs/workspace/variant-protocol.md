# Composing variants and reconciling speculative work

**Proposed protocol, 2026-12-13.** Given a pinned workspace, a set of proposed
changes and a target, two authorized hosts with identical inputs should derive
the same candidate or the same explanation for rejecting it. A preview cannot
advance shared state. The accepted writer can commit a verified change once,
even if several hosts preview it and delivery repeats.

The [workspace model](../derived-workspace-and-meta-graph.md) owns terminology,
fork lineage and the implemented local baseline. This proposal defines the
next behavior, not a new public WIT world or a change to v1 receipts. The
[executable example](variant-model.mjs) tests a small subset in memory.

## The interaction to build first

A workspace has a rendering budget of 10 units. Three agents independently
propose a grid (4), labels (4) and shadows (4). Each passes alone. Every pair
passes. All three exceed the budget. No two agents wrote the same object.

1. Select grid and labels. Preview cost 8. Copy a link to this exact selection.
2. Add shadows. The inspector reports `budget: 12 > 10` and all three inputs.
   The last valid preview remains visible, clearly labeled as stale. No agent
   loses work. No host silently chooses a loser.
3. A teammate proposes cheaper shadows (2) as a successor to the original.
   Replace that selection explicitly. The inspector now reports 10. The old
   link still opens the original pair, not the teammate's latest version.
4. While offline, preview the result. The accepted writer lowers the limit to
   9. On reconnect, show the changed constraint, withdraw the pending preview
   from the active projection and preserve the proposal for another edit.

This is why a clean file merge, pairwise commutation and individually passing
CI runs are each insufficient. Validate the **selected combination**, not all
possible subsets. Finding a minimum conflict set is optional. Never present an
approximate explanation as proof that all other combinations work.

## Records and identity

These are logical records. An implementation must version its canonical encoding
and supply cross-host vectors before claiming interoperable hashes. Use the
repository's SHA-256 digest conventions with a distinct domain and schema version
for each record kind. Reject duplicate keys and ambiguous encodings. Sort sets
by canonical ID bytes; preserve ordered operations. Do not hash display order,
local paths, signatures or wall-clock observations into semantic content.

| Record | Required meaning |
| --- | --- |
| Object key | Stable identity under an authority namespace. A fork gets a new key. Same content need not mean same owner. |
| Revision | Immutable payload, schema, contract and dependency edges plus parent revisions. Preserve the source digest separately from any normalized representation. |
| Change | Immutable intent, expected base per target, required change IDs, typed operations, provider and schema pins. Record authorship as separately verifiable provenance. |
| Variant | A named draft pointing to immutable change selections. Share an exact revision unless the receiver explicitly subscribes to a moving head. |
| Selection | Pinned base generation, selected change IDs, explicit resolutions, target, provider and policy pins. Its digest identifies the requested experiment. |
| Candidate | Resulting revision map and bindings, observed reads, impact closure, required checks and proposed effects. Distinct selections may yield identical payloads. |
| Decision | Accepted writer, request identity, disposition, observed generation, evidence, resulting generation if committed, and outstanding effects. |

A change ID identifies what was proposed. A request ID identifies a particular
submission to an authority. An attempt ID identifies one execution. Retrying a
submission reuses the request ID; editing it creates a new request. Do not use a
content hash as a credential, a clock as a winner, or a branch name as a pin.

### Programmable granularity

Default to one opaque replacement per independently versioned object. A pinned
provider may expose stable selectors, such as a document field, scene node or
language definition. Require a deterministic projection, overlap test, operation
semantics, reassembly and validation of the enclosing revision. A whole-object
write overlaps every selector. Unknown aliases or a changed schema widen the
footprint to the enclosing object or block composition. Offsets alone are not
stable selectors. Never silently replay a selector against a different parser.

For example, a language provider may hash a normalized syntax tree with resolved
dependency IDs. Preserve exact source bytes, comments and compiler inputs too.
A semantic hash does not imply equivalent diagnostics, generated files or build
outputs. Independent editing does not imply independent promotion: a definition
and all required call-site edits may need one atomic acceptance set.

## Compose without inventing an order

`compose(base, selection, target) → candidate | conflicts | incomplete`

1. Authenticate access, bound input size, expand explicit prerequisites, dedupe
   identical IDs and verify hashes. Expose implicit additions before preview.
   Missing or inaccessible inputs yield `incomplete`, not empty objects. Reject
   prerequisite cycles. A cycle in the *software* graph is different: validate
   a mutually dependent group together when its domain permits it.
2. Each change sees the base plus its declared predecessors, never whichever
   sibling arrived first. Check expected revisions there. Capture actual reads
   through mediated access, including missing keys, collection membership,
   reverse edges and query predicates. Declarations alone are insufficient.
   For opaque tasks, conservatively pin the entire visible input snapshot.
3. For unordered changes `a,b`, test both `W(a) ∩ (R(b) ∪ W(b))` and
   `W(b) ∩ R(a)` using semantic overlap, not path equality. Empty intersections
   allow structural composition, not automatic acceptance. A read/write hazard
   requires reevaluation against a named predecessor or explicit resolution.
   Competing writes require a proven domain merge or a resolution. A stable
   traversal order makes reports reproducible; it must never settle a conflict.
4. A domain merge must define its base, supported operation family, deterministic
   multi-input rule and postconditions. Otherwise fail closed. Validate the full
   candidate over old **and** new reverse dependency edges. Check contracts,
   behavioral fixtures, resource budgets, migrations, grants and policy. Unknown
   impact widens checks or blocks activation. Return structured findings with
   involved IDs, dependency paths, expected and observed values where permitted.
5. Record a resolution as a new change naming the exact conflicting inputs,
   base, provider, decision and replacement operations. It consumes the named
   conflict, not an arbitrary later revision. Revalidate the entire selection.
   Multiple incompatible resolutions conflict again. Never mutate the originals.

Disabling a change recomputes from the pinned base. If another selection needs
it, offer to disable the dependent closure or cancel. Do not apply an inverse
patch to the live workspace. An accepted change instead needs a new compensating
proposal. A running service needs a separate, authorized activation or migration.

## Sharing and offline synchronization

The [local text exchange](../../docs/portable-development.md#sync-one-text-object-offline)
implements a bounded case under one trusted operator. One replica tracks
one object's accepted source from enrollment, plus private replacement tips.
The writer evaluates the complete graph. The replica receives generation
links, content pins and the outcome of its shared proposals. The
[two-member example](../../docs/portable-development.md#share-a-text-project-on-loopback)
shares immutable replacement tips over loopback. The host checks both
memberships at acceptance. Each client retains its own offline drafts. Remote
transport and shared mutable draft heads remain proposals.

A share link identifies a selection, not a grant. After authorization, exchange
missing immutable records and blobs by digest, verify them locally and retain
references for the advertised lifetime. Fetching a selection never evaluates
publisher code. Report degraded availability if a required pin is unavailable.
Don't reveal inaccessible object names in conflict reports. An offline recipient
may retain already disclosed bytes; revocation cannot claw them back.

Sync append-only proposals, resolutions and decisions separately from personal
UI toggles. Concurrent edits to a shared draft head retain both tips until a
compare-and-set update resolves them. A moving subscription can discover new
tips without changing an existing review. Imported events carry origin and ID;
deduplicate echoes. Pin referenced bases through review and recovery windows.

On reconnect, fetch authenticated decisions and the accepted generation first.
Remove acknowledged proposals from the speculative projection. Recompute still
pending proposals in dependency order; quarantine descendants of rejected or
changed ancestors. Keep independent pending changes. A timeout means **unknown**:
query the original request before resubmitting. Never infer rejection from a
missing reply. Another writer's approval or local consent does not transfer.

## One intent, several executions, one accepted decision

A workspace can have local, peer or managed writers for different objects. The
first slice has **one transactional writer per acceptance set**. For work spanning
independent writers, pin confirmed inputs and track separate proposals. Do not
claim all-or-nothing external commits. A partitioned preview cannot appoint
itself the new writer. Writer transfer requires an explicit epoch change that
fences the previous writer at the authoritative store.

| Operation | Speculative host | Accepted writer |
| --- | --- | --- |
| Pure transform | Run pinned code against a bounded snapshot; emit proposed writes. | Recompute on current authorized inputs. Do not trust claimed results. |
| Build, model call or other observation | Reuse a permitted recorded artifact or request a separately authorized run. | Validate provenance, pins, freshness and applicable checks. Never replay a paid call as a pure transform. |
| Publication, notification or deployment | Show intent only. | Persist authorized intent with the decision; dispatch separately under live grants. |

A portable transform receives canonical inputs and explicit capabilities, not a
live shell. Pin code, ABI, execution profile, provider versions, seed, logical
time and input closure. Deny unrecorded clocks, entropy, filesystem, network and
concurrent host observations. Specify float/NaN and relaxed SIMD behavior, memory
and table growth and deterministic fuel. Disqualify hosts that cannot enforce
the profile. A wall-time abort is an interrupted attempt, not a semantic answer.
Same profile and exact inputs but different canonical output is a divergence:
quarantine evidence and stop automatic promotion. Different inputs mean a stale
preview, not proof of runtime divergence.

### Commit protocol

The writer authenticates the caller and scopes the request key to tenant,
writer and principal. Bind the key to the canonical request digest. Authorize
access before returning any prior decision. The following is pseudocode:

```text
submit(key, request):
  if recorded(key): return prior decision if digest matches else reject key reuse
  snapshot = read consistent accepted state
  candidate = recompute(request, snapshot)  # outside the write transaction
  collect checks for exact candidate and required policy
  begin serializable transaction:
    check recorded(key) again; enforce unique key even on concurrent insert
    recheck membership, authority epoch, attempt fence and revocation
    validate observed reads, expected writes, predicates and impact edges
    if stale: abort and replan with bounded retries, or return needs-review
    require valid candidate, current evidence and applicable approval
    apply only the checked write set to the current accepted selection
    atomically append decision, advance generation and enqueue approved intents
  return durable decision
```

Persist terminal denials or conflicts against the same key without changing the
accepted selection. Distinguish retryable infrastructure failure from a terminal
decision. A lost race must roll back every write before retry. An unrelated head
advance may preserve approval only when the reviewed scope, evidence, effects,
policy and impact are unchanged. Otherwise obtain new approval. An index version
or serializable predicate check must catch a newly added dependent, not just
changes to individually read keys. Revalidate shared constraints under contention:
two concurrent successful budget checks must not permit write skew.

Outbox entries use stable effect IDs derived from decision and operation index.
Delivery can repeat. Require destination deduplication or reconciliation; if a
non-idempotent call may have succeeded, park it as uncertain rather than resend.
A receipt for committed pins is not a receipt for deployment. See the
[build job contract](../cloud-build.md#jobs-and-persistence).

## Subscription policy

Resolve a moving source to an immutable candidate before any check. A versioned
policy selects source, target, allowed update classes, evidence, spending cap,
automation ceiling and rollback strategy. Evaluate at discovery and again at
commit. Intersect with host and organization limits. Policy cannot grant itself
new rights. Proposed starting profiles, not permanent environment semantics:

| Target | Maximum automatic action |
| --- | --- |
| Personal preview | Fetch permitted metadata and stage a reversible local variant. |
| Shared staging | Promote only within a preauthorized scope after pinned checks. |
| Production | Prepare a reviewed proposal; require separate activation approval. |

Unknown behavior, migration requirements, wider authority or changed policy
stop automation by default. Avoid update loops: deduplicate source revision plus
target and policy revision, cap fan-out and expose a pause control. A rollback
pins a known generation and suspends the failing update until reconsidered.

## Evidence required before adoption

Run `node specs/workspace/variant-model.mjs` for the bounded in-memory example.
It uses flat IDs, whole-object writes and a single synchronous writer. It does
not prove security, storage isolation, network delivery or Wasm portability.

| Next test | Failure it must catch |
| --- | --- |
| Permute delivery, duplicate proposals and remove a prerequisite offline. | Arrival order chooses a winner or a dependent silently loses its base. |
| Edit distinct typed fields, then replace the parent or upgrade the parser. | Stale selectors write a different object. |
| Add a new consumer between plan and commit; race two budget-consuming transactions. | Phantom dependency or write skew bypasses validation. |
| Run identical Component bytes on two isolated hosts; alter one import, then one input. | Nondeterminism passes unnoticed or stale data is mislabeled divergence. |
| Kill a worker before commit, after commit and after dispatch but before ack. | Mixed pins, duplicate external action or an unfenced late writer. |
| Share with a second principal, revoke and replay under the old epoch. | A digest, cached result or prior review acts as authority. |

## Precedents and limits

Primary references reviewed 2026-12-13. These are design comparisons, not
interoperability claims.

- [Pijul](https://pijul.org/) treats independent patches as commuting and
  resolutions as changes. Loop additionally validates whole-selection invariants.
- [Jujutsu](https://docs.jj-vcs.dev/latest/conflicts/) records logical conflicts
  inside commits. Loop needs conflicts for capabilities and contracts as well as text.
- [Unison](https://www.unison-lang.org/docs/the-big-idea/) hashes definitions
  with dependencies. Loop permits such a provider without requiring one language.
- [Zero](https://zero.rocicorp.dev/docs/mutators) can share mutator code while
  allowing different server checks and different cached data. Loop separates
  replayable computation from effects and assigns authority per acceptance set.
- [Wasmtime](https://docs.wasmtime.dev/examples-deterministic-wasm-execution.html)
  documents why portable bytecode alone is insufficient for deterministic replay.

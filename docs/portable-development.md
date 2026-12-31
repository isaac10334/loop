# Portable package development

For the Rust planner, derived views and proposed object-level reconciliation,
start with the [workspace engine](../specs/derived-workspace-and-meta-graph.md).
The [file and Git adapter](#source-and-git-change-requests) runs from this checkout
and needs no downstream project to run its test.

## Accept named objects locally

Use `loop workspace decisions` when one trusted operator needs to reopen a
reviewed [object selection](../crates/loop-core/README.md#preview-named-object-replacements)
after a restart. This separate SQLite store contains source and history. Keep it
in a private directory on local disk, outside the checkout. Anyone who controls
that file or runs the command with your filesystem access can act as the operator.
Do not give that access to a proposer or a remote client.

Start with the `snapshot` object alone in `snapshot.json`. Use `workspace selection`
to prepare proposals and check the candidate. Save only the `operation` object
(`preview`, `recheck` or `pick`) in `operation.json`. The store supplies its own current
snapshot. Verify source, dependency coverage, grants and the affected consumers
independently; set `EVIDENCE` to the `sha256:` digest of that evidence. The CLI
binds the reference to the review. It does not verify the evidence for you.

For a [single upstream pick](../crates/loop-core/README.md#pick-one-upstream-change),
verify the source record before review. The review stores both upstream snapshots,
including unpicked source. Check that you can retain them. Stop on `unchanged`.
On acceptance, match the receipt's `pick` to the reviewed one. It records one
object only. It does not update the upstream, acknowledge a release or confirm
another store. If several projects must agree before activation, wait for each
authority to confirm its exact pin independently.

For [competing writes](../crates/loop-core/README.md#resolve-competing-writes),
preview the returned successor with the remaining selection. Review that preview,
not the `resolve` operation. `loop workspace decisions --store ./objects.db show-review --review "$REVIEW"`
replays a saved review against its original snapshot and epoch. Compare `operation`
(including both original sources), `preview`, `base` and `epoch` with the current
`head` and `current_epoch`. A recorded review can be stale or revoked. Reading it
does not accept it, refresh its evidence or renew approval.

```sh
loop workspace decisions --store ./objects.db init < snapshot.json
loop workspace decisions --store ./objects.db review --evidence "$EVIDENCE" < operation.json
```

Check `base`, `epoch`, `evidence`, `preview.affected` and `preview.candidate`.
Only if you approve that exact result, set `REVIEW` to the returned `review`
digest and `REQUEST` to a fresh ID (1–96 ASCII letters, digits, `_` or `-`).

```sh
loop workspace decisions --store ./objects.db accept --review "$REVIEW" --request "$REQUEST"
loop workspace decisions --store ./objects.db receipt --request "$REQUEST"
loop workspace decisions --store ./objects.db show
```

If the reply is lost, look up the receipt or retry with the **same** review and
request. A missing receipt is not proof of failure. A stale or revoked submission
exits nonzero and keeps its decision. Start a new review and request; don't edit
the old record. `show --generation DIGEST` reads a historical snapshot without
moving the head. `revoke --epoch N` fences outstanding reviews when `N` is still
current. It does not undo accepted decisions or revoke filesystem access.

To [trace affected consumers](../crates/loop-core/README.md#compare-object-generations)
across two saved generations, use both exact generation digests, not review IDs:

```sh
loop workspace decisions --store ./objects.db compare --from "$OLD" --to "$NEW"
```

This read-only comparison checks both stored snapshots. It does not move the
head, renew a review or authorize skipping checks outside the declared graph.

Acceptance changes only this store. It does not run the source, update a checkout,
publish to Cloud or modify existing `workspace log` history.

### Edit one WebAssembly provider offline

Use a private local database you can read in full. For a native project,
`init` takes the snapshot described above. Each selected object and its
transitive requirements must contain WebAssembly text (WAT). Name each
import module after a direct key in `requires`. Unrelated objects stay in
the database and can contain other text.

To keep the upstream unchanged, fork its current generation into a new
database. Pick a distinct authority name and new paths in a private directory.

```sh
loop workspace decisions --store objects.db fork --authority personal --dest fork.db
loop workspace decisions --store fork.db materialize --object widget --dest work > desk.json
```

Keep `desk.json` as a personal reference. Use `reopen --reference desk.json
--dest second` on the same store for another view of the pinned generation.
It contains no source or edits. A changed head, epoch or store instance
requires a new reference. Keep the directory free of other writers during
each operation.

Edit only `work/provider-widget.wat`. Leave the dependencies and
`.loop-provider.json` intact. Missing files, links, extra entries, edited
dependencies and undeclared imports stop the build and review.

```sh
loop workspace decisions --store fork.db build-view --view work --output widget.wasm
loop workspace decisions --store fork.db review-view --view work --evidence "$EVIDENCE"
```

The build checks each module with Wasmtime and emits the selected Wasm
without linking or executing it. Verify binding compatibility and affected
consumers separately. Review recompiles the view and saves a private variant.
Inspect the exact candidate with `show-review` before using `accept` as above.
Keep unpublished views and reviews locally until you decide their fate.

### Reconcile concurrent provider edits

Two views can start at the same generation. After one edit lands, run
`review-view` on the other directory with fresh evidence. Only review can
use a historical view. Build and reopen still require the current reference.
For a saved replacement review, use its ID instead of the directory.

```sh
loop workspace decisions --store fork.db recheck-review --review "$OLD_REVIEW" --evidence "$EVIDENCE"
```

The writer checks the original root and transitive reads, membership, contracts,
bindings, policy and combined byte limit against the current snapshot. The
operator supplies evidence for the new candidate and affected consumers. Inspect
the returned review before accepting with a new request ID. A competing commit
makes that review stale. Repeat the check if necessary. A changed epoch requires
a new view. File-only reconciliation still refuses a moved head.

A conflict exits nonzero with `quarantined`. Inspect `original_review` with
`show-review` and compare it with `show`. Keep both versions. Materialize the
current root, edit a successor and review it explicitly. For a text operation,
you can restate both alternatives on the current base and use `resolve`.

Keep a dependent edit in a private JSON file as a `preview` operation based
on its parent's exact candidate. Check each link in order.

```sh
loop workspace decisions --store fork.db review-after --parent "$PARENT_REVIEW" --request "$PARENT_REQUEST" --file child.json --evidence "$EVIDENCE"
```

Only a matching accepted receipt at the current generation and epoch opens
a child review. Its ID binds the parent and request. It cannot be rebased,
even if the child edits a disjoint object. If the head moves, leave the file
and its descendants aside. Reconcile
unknown replies first. If the parent changed, prepare a new child against the
accepted successor. Private files and pending reviews stay outside exports.
These local decisions never advance Git refs or authorize external effects.

### Share a text project on loopback

The [shared workspace example](../examples/shared-workspace/server.mjs)
lets Alice and Bob edit one label through a browser desk and a Node CLI.
Both run the [same client](../examples/shared-workspace/client.mjs) and send
JSON to the same `POST /sync` endpoint. The host runs `loop workspace selection`
and `loop workspace decisions` for the complete two-object project. Only the
label, generation pin, current shared proposals, membership and presence reach
both clients. The other object's source and name stay with the writer.

Use Node 24 or newer, a trusted Loop binary and disposable data. Run from
`examples/shared-workspace` on a trusted machine. Give the host exclusive
access to a new database in a private directory. Never share the host terminal,
database or archive with a proposer. Use separate private client directories
and isolated browser profiles. Other processes with access to those files or
the browser origin can read private drafts.

1. In a private terminal run `node server.mjs BINARY STORE init`. Open the
   printed loopback URL in Chrome and enter Alice's temporary token. Keep
   tokens out of URLs, logs and shell history. Use `open` instead of `init`
   to start a new session on this example's existing or restored store.
2. In Bob's private shell supply his temporary token through `LOOP_TOKEN`.
   Run `node cli.mjs URL FILE read` with a new desk file. Compare `pin` with
   Alice's accepted pin. Use `layout stack` or `layout split` to arrange a
   desk. Run `presence` to signal activity for 30 seconds. Refresh to see it.
3. Send UTF-8 text on standard input to `node cli.mjs URL FILE draft`.
   Inspect `show` offline. Both commands use only the local file. Run `share`
   to offer the selected draft to **both members**. A share sends its ID,
   original pin and up to 4 KiB of text. Each session admits up to 64 tips.
4. In Alice's desk refresh, inspect the exact replacement and base, then
   accept that review. Only Alice can accept. The equivalent CLI command is
   `node cli.mjs URL FILE accept ID` after reading the review as Alice.
   Alice can also save and share her own drafts from the editor.
5. On `stale`, keep the old draft, read the new head and prepare a successor
   explicitly. In the browser select **Start from accepted text** first.
   A lost acceptance reply leaves the outcome unknown. Retry the same review
   in that session. After shutdown the operator can use `receipt --request`
   on the original decision store with `label-` followed by the review ID's
   64 hex digits. Check the receipt before proposing another change.
6. Enter `revoke bob` in the host terminal to deny Bob's requests and block
   acceptance of his outstanding tips. Already disclosed bytes remain with
   recipients. Enter `stop` to close the host and clear client tokens from
   your shells. Keep private copies of any browser edits you need first.

Only accepted history transfers through [export and restore](#transfer-accepted-history).
Each start creates fresh grants for the two example roles. Shared review
listings and presence expire with the session. Use a new desk file and
re-share only after checking the new writer and pin. Browser drafts and
layout survive reload in the same session. Old CLI files remain readable
with `show`. After a CLI crash inspect any `FILE.lock` for unsaved changes
before moving it aside with all desk writers stopped.

To verify, set `LOOP_BINARY` to the built CLI path. Make Playwright available
to Node or set `PLAYWRIGHT_MODULE` to its `index.mjs`. The proof uses installed
Chrome unless `CHROME_EXECUTABLE` selects another Chromium binary.

```sh
node --test writer.test.mjs server.test.mjs
node proof.mjs /path/to/loop
```

The [proof](../examples/shared-workspace/proof.mjs) drops a commit reply,
retries, conflicts offline, revokes a member and removes the original store
before restoring into a fresh database. It compares both clients' pins and
counts successful sync response body bytes per recipient. This is a local
transport example. It provides no network identity service, arbitrary project
admission, code execution or Registry publication.

### Sync one text object offline

Use two trusted local files under one operator. Choose a text object you
may share and read the current epoch with `show`. The first exchange creates
a replica at the current generation. It pins the writer instance, epoch and
object. It copies only that object's source. The replica also learns when
the project advances, including generation digests for unrelated changes.

```sh
loop workspace decisions --store objects.db exchange --replica peer.db --object label --epoch 1
loop workspace decisions --store peer.db inventory
loop workspace decisions --store peer.db draft < replacement.txt
```

Keep inventory output private. It includes the current source, retained pins,
predecessors, blob digests and all local drafts. Each offline `draft` saves
UTF-8 text against the last pulled generation. Copy the returned `draft`
digest into `TIP`. Reconnect with both files available. Omit both optional
flags to pull without sending a draft.

```sh
loop workspace decisions --store objects.db exchange --replica peer.db --object label --epoch 1 --share "$TIP" --evidence "$EVIDENCE"
```

Inspect the returned review on the writer with `show-review`. Only the
writer's separate `accept` can advance the project. Retry an uncertain
acceptance with the same request ID. Pull again to see the result. A pending
review binds its evidence. For a `stale` tip, check the new candidate and
share again with fresh evidence. A `conflict` preserves the old tip and
base. Draft a successor against the current source. Unsent drafts stay local.

Exchange follows accepted predecessors since the saved cursor. Losing the
cursor replays from enrollment. Missing or damaged payloads are fetched by
digest. If the writer lacks a required snapshot, the replica stays unchanged.
Restore the writer data before retrying. Revocation fences further exchange
in both directions. Already copied bytes remain readable offline. Protect
both files with local access controls. This path assumes trusted databases
and never reads Git, applies a migration or opens a network connection.

### Transfer accepted history

Export only if authorized to copy **all accepted source and history**,
including unrelated objects and upstream generations. Keep the returned
`digest` separately as `PIN`. Move the JSON to the offline host.

```sh
loop workspace decisions --store fork.db export --dest history.json
loop workspace decisions --store offline.db restore --archive history.json --digest "$PIN"
loop workspace decisions --store offline.db show
```

Restore checks the pin and replays the generation chain into a new store.
Use `show --generation` with the returned `upstream` digest to inspect the
fork base. Materialize and build again with fresh local evidence. The
64 MiB archive excludes desk references, reviews, request receipts and
live grants. A digest checks integrity only. Git-backed projects still
require confirmation of the authoritative Git ref.

## Check delivery across local authorities

After a delayed or lost reply, run `loop workspace sync-status` with your
original delivery plan. It reads a trusted local Git metadata directory and
1–16 private decision stores. Use a trusted Git executable on `PATH` and local
disk paths. The command does not fetch, retry a write or activate a selection.

```sh
loop workspace sync-status --git-dir ./upstream.git \
  --store fork=./fork.db --store second=./second.db < pins.json
```

Replace these placeholders with the reviewed pins. Use full lowercase Git
commit IDs (40 or 64 hex digits), distinct `before` and `after`, and `sha256:`
digests from each review. The branch is a short name using 1–96 ASCII letters,
digits, `_` or `-`. Each store key must equal the local snapshot's authority.

```json
{
  "format": "loop-sync-status-v1",
  "git": {"branch": "main", "before": "BASE_COMMIT", "after": "TARGET_COMMIT"},
  "stores": {
    "fork": {"request": "pick-1", "review": "REVIEW_A", "generation": "GENERATION_A"},
    "second": {"request": "pick-2", "review": "REVIEW_B", "generation": "GENERATION_B"}
  }
}
```

Only `confirmed: true` exits successfully. Check each `status` and `reason`:

- `accepted`: Git points to the target commit, or a reproduced review and accepted
  receipt match the current store generation. Git confirms a head, not who wrote it.
- `pending`: Git still points to the base or a current review lacks a decision.
  Inspect the original request before retrying.
- `rejected`: the requested pins no longer fit. Inspect the competing head or
  refused decision and prepare a new review. A prior acceptance can remain valid
  history even after the head advances.
- `unknown`: restore access or verify the authority and record integrity, then
  read again. Do not infer success from an earlier notification.

The `plan` digest identifies the submitted pins, not the paths or the operator.
Keep the entire required set and its trusted path mapping independently. Reads
are sequential, not an atomic snapshot or a lease. Recheck expected heads at
the point of use. The command neither connects to GitHub nor authenticates a
remote authority.

## Inspect a saved report in Marketplace

Save standard output from `workspace decisions compare` or `workspace sync-status`
as UTF-8 JSON. Keep diagnostic output separate. In a trusted Marketplace build,
open **Inspect a workspace report** and choose the file (up to 256 KiB). Select
an affected object to trace its dependencies before and after the change. For a
delivery report, compare the plan digest and inspect each authority's result.

The panel reads the file locally. It checks the report format, not the source,
operator or current heads. It does not accept changes. Use **Clear report** to
remove the display. Keep the original file private: object names and revision
pins can disclose project information. Recheck the live authorities with the CLI
before acting on a saved result.

### Choose proposals for local review

Put one to three distinct proposals from the current generation in a private
`preview` operation. Keep that file on the operator's machine. To compare every
nonempty combination without sharing source, export a choices report:

```sh
loop workspace decisions --store ./objects.db choices < operation.json > choices.json
```

Open `choices.json` in **Inspect a workspace report**. Select proposals to see
the affected objects, byte count and candidate pin computed by the CLI. A
blocked combination leaves the last valid preview visible but disables the
download. Deselect a proposal or repair it locally and export a new report.

Choose **Download choice** for a valid combination. Return the small JSON file
to the operator. Keep the original private operation in the same order. After
checking the intended sources and evidence, reproduce the selection locally:

```sh
loop workspace decisions --store ./objects.db review-choice --choice choice.json --evidence "$EVIDENCE" < operation.json
```

The CLI checks the store, generation, revocation epoch and proposal set, then
recomputes the selected preview and checks its selection and generation pins.
It records a normal review for the selected proposals only. The choice file is
not signed: someone can substitute a different valid combination. Compare the
returned sources, selection and generation with your intended change before
[explicit acceptance](#accept-named-objects-locally). No choice accepts itself.

## Source and Git change requests

A file workspace declares `loop.package.json` with `version: 1`, an `id`, explicit
`sourcePaths` and optional `dependencies` as pinned repository/asset/revision refs.
The manifest itself always participates in source identity. Paths never imply authority. The adapter rejects source symlinks, virtual traversal,
case collisions, invalid OS names and oversized closures. Snapshots include exact
UTF-8 text and dependency pins; binary dependency tarballs stay separate.

With the workspace package built, run `bun test tooling/workspace.test.ts` from
the Loop root. It creates a temporary Git repository, checks one changed file
against its committed base and removes the fixture.

For your own repository, set `$project` to its root and `$repository` to its
intended GitHub destination (`owner/repo`). Commit the manifest and source files
there, then edit a declared file without committing. Run from the Loop root.

```powershell
$base = git -C $project rev-parse HEAD
bun run workspace snapshot $project target/source.json
bun run workspace change $project $base $repository target/change.json
```

Review `target/change.json` alongside `change.json.base.json` and
`change.json.next.json` in the same directory. Each path records its expected
base digest, including explicit additions and deletions. Dependency-pin changes
currently reject. These local commands do not contact GitHub.

Only submit a reviewed request with permission to create a branch and draft PR.
Supply a repository-scoped credential through the process environment. Keep it
out of source, request JSON and packages. For a destination using `main`, run
`bun run workspace submit target/change.json $repository main`.

The CLI reads `GH_TOKEN` only for submission. The injected REST provider restricts
repository and branch namespace; verifies pinned source bytes, parent commit,
complete leaf trees and exact request identity; creates a deterministic branch and
draft PR; reconciles lost responses; and rejects tampering. It never merges or
force-updates refs. GitHub.com only; truncated trees fail closed. This adapter has
protocol tests, not a claimed live remote PR acceptance.

A future Loop Cloud service can host the same adapter with a GitHub App installation
token supplier. Loop login identifies an account; repository installation and narrow
permissions separately authorize GitHub. Webhooks need signature checks, deduplication,
durable storage and retry reconciliation before unattended hosting is claimed.

## WIT and runtime boundaries

Use original WIT for executable resources/imports/exports, generated language bindings
for consumers and JSON for inspected source receipts/control data. Resource handles,
errors and async semantics are not losslessly interchangeable with arbitrary JSON
Schema/gRPC. Current generator pins jco; Polyengine's own bindgen is the eventual
runtime-specific facade adapter. No new WIT namespace replaces host application compatibility IDs.

Dynamic scripting reuses a compiled QuickJS engine, but each unrelated trust/lifetime
boundary needs a separate engine instance/worker. Current evaluator `start` stops a
session without creating a new realm. Compiled engine caching is safe to separate from
mutable VM pooling. Scripts can use only the imports compiled into that engine;
they cannot dynamically acquire arbitrary new WIT imports. Stop owns external effects
and worker termination, not only a cooperative guest flag.

## Historical file and Git proof (October 28, 2026)

The internal TypeScript workspace package was outside the public v0.1 npm surface.
The ownership and acceptance notes below apply only to that run.

### Ownership

- Loop `@loop-kit/workspace`: immutable bounded source, pinned dependency identities,
  build provider/receipt types and checked change requests. No host application imports.
- Loop capabilities: optional immutable WIT provenance; host reflection retains it.
  Existing ID/version matching and cooperative lifecycle semantics remain intact.
- Loop development tooling: actual WIT parsing/codegen, TS7.1 content mapping,
  explicit file snapshots and GitHub REST adapter.
- Independent `loop-svg-editor` repository: source/controller/static SVG validation,
  one portable UI and standalone/host application public-SDK document adapters.
- host application: current store, permissions, package preparation/installation, opened-asset
  bindings, sandbox, production renderer and concrete compiler providers.

The editor is a TypeScript web contribution. Its WIT resource contract/codegen
proof is not a claim that the editor UI already executes as a Rust/WASM Component.
The existing Rust CLI/application ABI is preserved and has not been promoted into
a generic package host by this work.

The original request used the independent editor at base
`23652ca007ee0a950a2ad6c660d9e3d521c49072` and changed `src/ui.ts` and
`test/editor.test.ts`. The projection named `isaac10334/loop-svg-editor`.
The local repository had no remote.

### Verification and remaining gates

The source/contract/adapter tests, packed external consumers and host application acceptance
are recorded in host application's `docs/independent-package-proof.md`. A real fresh Rust cloud
build and execution passed separately; that does not make the TypeScript SVG editor
a Component. Installed desktop/mobile, hostile marketplace confinement, general
Component composition, durable workflows and managed multi-tenant services remain
independent gates. Production host application continues consuming its frozen Loop artifacts;
these new upstream APIs have not been silently released into that dependency set.

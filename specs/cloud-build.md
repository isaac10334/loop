# Cloud build

**Proposed.** The [local compiler rehearsal](../deploy/README.md#local-compiler-rehearsal)
exercises leased work, not a general managed build service. The original managed
executor design below remains a later qualification path.

## Personal Nodes first

For 0.4, the reference remote builder is an enrolled machine the user controls.
The CLI bundles a local Node adapter. Offer the same typed execution resource
in-process, in an optional resident host and on an explicitly paired peer. Local
use requires neither an account nor a listening socket. The first infrastructure
provider reserves an existing worker, caps concurrency and expires or releases
its reservation. It does not provision a VM.

1. The Node owner advertises reviewed profiles, limits and availability. Discover
   a service by a local pairing or an account directory. An entry is a hint, not
   authority to connect, disclose source or run a job. Require both owners' policy.
2. Bind a scoped session to the verified peer, service, profile and current epoch.
   Test [CapTP](../crates/loop-captp/README.md) with a second service besides
   execution. Distinguish direct native, browser bridge and forced relay receipts.
   A live reference dies with its session. Pipeline calls only within its rights.
3. Before transfer show the recipient, exact files and dependencies, storage and
   retention terms, secrets requested, isolation, limits and cost. Transfer only
   the authorized closure. Reading a workspace does not authorize sending it to
   another machine. A paired native build runs trusted code unless separately
   isolated. Reject an incompatible trust requirement rather than weakening it.
4. Verify outputs against that request. Keep the durable job protocol below
   across disconnects. Revoke the connection and fence stale completions. Test
   recovery after worker loss, with no implicit paid or remote retry.

Loop Cloud may coordinate devices, accepted workspace revisions and receipts
without compiling or receiving all source. A self-host must support explicit
pairing and the same recovery test without a managed account. Managed sandbox
procurement, billing and automatic Fleet scheduling are not 0.4 prerequisites.

### Build on a paired desktop

The [self-hosted example](../examples/paired-build/owner.ts) grants one peer
five minutes to submit or inspect one public WAT closure in one journal.
The owner sees the same [review](../examples/paired-build/profile.ts) as the
client. Both operators confirm fresh public pins over a trusted channel.
The peer checks a signed offer before sending source. The desktop accepts
only the exact reviewed request. It runs a locally installed wasm-tools
1.263.0 with fixed arguments and checks the output against an independent
pin. Both clients hash the returned 39 bytes and invoke the core Wasm export
`answer` expecting 42. No Registry, account, shell or managed worker is needed.

Run from a trusted checkout with Bun. Use a fresh private directory for each
trial and one owner process per database. The HTTP rehearsal below binds
ephemeral IPv4 loopback ports on one machine.

1. On the desktop run `bun examples/paired-build/owner.ts PATH_TO_NEW_DB`.
   Review the profile and note the port. Keep the console open.
2. On the client run `bun examples/paired-build/desk.ts PORT`. Open its URL
   in a clean Chrome profile. Confirm the browser pin on the desktop and
   type `relay BROWSER_PIN` there. Verify the returned desktop pin before
   entering it in Chrome. Review the file and terms, then approve. Save the
   run ID and close the tab. The local relay can read every signed body.
3. Reopen the page, exchange fresh pins, enter the ID and inspect. If the
   submit reply was lost, type `status` on the desktop to recover the ID.
   Check one usage entry, the digest and the answer. Type `revoke` there.
   The old session must now fail. Pair again to read the committed result.
   Replacing a session lets admitted work finish. Revocation cancels pending
   work and fences its lease. A cancelled run stays terminal.
4. Repeat with `desk.ts off` and with an incorrect desktop pin. Require denial
   before source transfer. Use fresh pins after any failed exchange.
5. For an independent native build use a new journal and run
   `bun examples/paired-build/direct.ts PORT` on the client. Type the printed
   `direct` command on the desktop. After review enter `approve DESKTOP_PIN`
   on the client. To resume, restart the client, pair again and enter
   `inspect DESKTOP_PIN RUN_ID`. This Bun client bypasses the HTTP relay.
6. After worker loss reopen the same journal and check `status`. Pair again.
   Only the desktop can type `retry` after lease expiry. The scheduler allows
   three attempts within ten seconds of the first claim. Stop the desktop
   with `stop`, interrupt the desk and
   remove only the disposable trial directory after retaining the receipt.

For local checks set `LOOP_PAIRED_BUILD_TEST=1` and run
`bun test examples/paired-build examples/run-recovery`. Run
`node examples/paired-build/browser.mjs` with Chrome and playwright-core
available (or set `PLAYWRIGHT_CORE` to its installed path).

#### Paired build over iroh

Build the [transport](../crates/loop-captp/examples/paired_build.rs) with
`cargo build --locked -p loop-captp --features iroh-transport --example paired_build`.
Use its absolute path for BINARY. To repeat the tests over direct loopback
QUIC, also set `LOOP_PAIRED_IROH` to that path for the Bun tests and run
`node examples/paired-build/browser.mjs BINARY` for Chrome. The browser
uses a local HTTP bridge. Neither local test reaches an external relay.

For a manual loopback trial use these commands in separate terminals.

```text
bun examples/paired-build/node.ts loopback BINARY JOURNAL
bun examples/paired-build/laptop.ts loopback browser BINARY
```

The [desktop](../examples/paired-build/node.ts) takes `relay CODE` for the
browser or `direct CODE` for the native client. Replace `browser` with
`native` in the second command for that path. Verify the entire code on
each end. It pins both the iroh endpoint and the signing key. Follow the
review and recovery steps above, restarting the client for each new pair.
The desktop accepts only this job protocol on the pinned connection. The
local operator retains cancellation, retry and shutdown.

For a separately approved network trial, replace `loopback` on **both**
machines with one of the following modes. Confirm the endpoints, machines,
networks and disclosure of this public fixture before starting either process.

- `approved-relay` uses the browser bridge. Both endpoints disable direct
  IP transport and use a single relay at `use1-1.relay.n0.iroh.link` over
  secure WebSocket on TCP 443. The remote relay sees connection metadata.
- `approved-direct` uses the native client. The same relay coordinates
  rendezvous, with QUIC address discovery on UDP 7842 and ephemeral IPv4
  peer UDP. Before application admission, iroh can share interface addresses
  and probe peer-advertised NAT candidates, including private addresses.
  On separate networks these may reach unrelated LAN devices. Keep both
  codes private and require consent for those probes before choosing this
  mode. Once both ends select IP, they replace the probe endpoints
  with IP-only endpoints on the same ports. Failure to rebind or reconnect
  ends the attempt before job transfer. The build cannot fall back to relay.

Both modes disable peer discovery and router port mapping. The transport
reports the selected path and cumulative QUIC byte counters on standard
error. Record these on each machine alongside the result and independent
network evidence. Browser counters measure only signed HTTP bodies.
Loopback proves no cross-network reachability. Keep private work out of
this fixture. It exercises trusted core Wasm compilation without hostile-code
isolation or Component qualification.

#### Guided Windows trial

Use the [desktop guide](../examples/paired-build/guided-owner.ts) on the
machine with the compiler and the [laptop guide](../examples/paired-build/guided.ts)
on the client. BINARY is the reviewed transport above. Each desktop journal
belongs to one route. Use fresh paths for new jobs and keep both files when
resuming. For an isolated trial run both commands on one Windows machine.

```text
bun examples/paired-build/guided-owner.ts loopback BINARY RELAY_DB DIRECT_DB
bun examples/paired-build/guided.ts loopback BINARY
```

Each command opens a local page in the default browser. Keep its URL private.
The fragment grants control of this local guide. The browser must support
WebCrypto Ed25519 and WebAssembly. The Windows launcher can bundle the
laptop entry for Bun, the browser entry `guide.ts` as `guide.js`, the
matching `guide.html` and the reviewed `paired_build.exe` beside the Bun
runtime. No compiler is needed on the laptop.

Only after approving the traffic above, replace `loopback` with
`approved-network` on both devices. The guides still wait for explicit
route selection and pairing before starting the transport.

1. Choose the same route on both pages. On the laptop select **Start pairing**.
   Copy its entire code privately to the desktop. Confirm the recipient and
   review the file before selecting **Approve and pair**. Copy the desktop
   code back to the laptop.
2. For a new job, review the file on the laptop and select **Approve and build**.
   The laptop polls that run until the result is ready. Check the large **42**,
   one accepted build, the digest and the selected path on each device. Keep
   the run ID private. For an existing job paste the ID if needed and select
   **Recover run**. The desktop page also shows the saved ID.
3. Use **New pairing** on each device for fresh codes without cancelling the
   job. To check revocation select **Revoke access** on the desktop and
   **Check again** on the laptop. Recover a committed result with fresh codes.
   A cancelled job stays terminal. Use **Stop** to close each local controller.

Restore a closed tab with Ctrl+Shift+T. The laptop creates new keys when
pairing again. Run IDs survive tab loss in the launcher process. After the
process exits use the desktop journal to recover the ID. Pairings expire
after five minutes. The local controller closes after ten minutes without
requests. A missing helper, stalled startup or lost reply requires checking
the route and existing run before any new submission.

After a desktop restart, select the original route to check the journal
before pairing. An expired lease fences the old worker. If time and attempts
remain, stop the guide before opening that journal in the desktop console.
Check `status`, confirm the peer again and use `retry` only for the same run.
A deadline or attempt limit ends recovery even if the journal still says
`running`. Preserve the journal. Cancelling a connection leaves the outcome
open. Recover by ID before considering any new work.

**Copy receipt** copies the selected mode, outcome, accepted build count and
fixture fee, plus attempt counts on the desktop. It omits pairing material,
IDs, file contents, paths and hashes. Keep the page private. This summary
cannot prove the actual network path or authorize a retry.

Run `node examples/paired-build/guided.mjs BINARY` with the Chrome prerequisites
above for the two local pages, tab loss, recovery across a new client process,
revocation, lost replies, an expired journal and switching routes. Set
`LOOP_GUIDE_EVIDENCE` to a new empty directory to save only the two receipt
panels. The check uses disposable journals and stays on loopback.

### Private service recovery on one Node

Run `LOOP_SERVICE_TEST=1 bun test examples/service-recovery` after building
the workspace packages with Bun. In PowerShell set `$env:LOOP_SERVICE_TEST='1'`
before running the tests. The [loopback test](../examples/service-recovery/node.test.ts)
uses a local `wasm-tools parse` (tested with 1.263.0), two existing Spillway
Components and a disposable SQLite file. No listener starts by default.

The [Node owner](../examples/service-recovery/node.ts) approves listening on
`127.0.0.1:0`, a pinned revision and the expected checkpoint. The host checks
the bytes and probes the import-free worker before installing the endpoint.
Only the in-process controller can inspect bindings, grant or revoke a bearer
handle, replace the worker or drain it. An authenticated `GET /health` probes
the worker and the current lease. A `POST /transfer/{operation}/{recipient}/{head}`
asks the Component whether water can flow at the supplied level difference
(0–32). Only then may the current owner hand off the gate. A committed retry
must match the sender, recipient and level.

The [resource store](runtime/captp-iroh.md#recovering-an-owned-service-resource)
records the Component digest and writer epoch alongside the owner and state
version. Replacement compares both counters in one write. A stale approval
or rejected artifact leaves the current writer in place. Drain refuses new
work and lets the admitted call finish. Restart reads the durable checkpoint
and needs fresh grants. Rolling back code advances the epoch and preserves
ownership, receipts and revocations. A former listener cannot commit.

This proof trusts the local controller, clients and tools. It covers one
intact store, one request at a time and service restart on the same machine.
The separate process tests cover crashes around commit. It does not qualify
peer authentication, public serving, managed capacity or replicated recovery.

## Inputs and authority

Use versioned source/build records; `@loop-kit/workspace` is internal tooling,
not a required public npm dependency. Pin source closure,
dependencies, literal recipe, toolchain image, target/profile and declared
environment inputs. The request pins issuer-qualified principal, connection,
project, selected executor and idempotency key. Credentials remain server-side;
the recipe carries secret references only where the reviewed executor allows them.
Account switching cannot retarget a submitted job.

Apply [identity rules](../docs/reference/identity-and-distribution.md): API-specific
audience/scope, live project membership and connection status. Recheck mutation
authority at commit. Every blob read checks project access even when a caller
knows its digest. Bound uploads, source files, logs, concurrent jobs, execution
time, output bytes and retention; record configured limits with acceptance.
No stubbed authorization in shared/private staging.

Build a pinned [workspace selection](derived-workspace-and-meta-graph.md),
not a moving branch. For Loop-owned objects, propose revisions against their
recorded bases. Only a Git-backed writer requires a base commit and checked
Git change request. A successful build cannot advance either writer by itself.
Source and artifacts occupy different records;
a source edit invalidates the derived association. No last-writer-wins dual-main
sync. Dependency-lock changes remain outside the current text projection until
their mapping and conflict rules have a separate accepted contract.

## Jobs and persistence

### Local recovery proof

Run `bun test examples/run-recovery` from the repository root. The
[SQLite scheduler](../examples/run-recovery/runs.ts) runs a bounded text
transformation on a disposable host. The host supplies the trusted account,
project, environment and clock. A submission key within that scope pins the
exact source and versioned recipe. Reopen the database and call `inspect`
with the same scope and run ID to see queue time, limits, attempts, heartbeats,
lease deadlines and accepted bytes. Closing the client leaves the job intact.

The [process tests](../examples/run-recovery/process.test.ts) kill a worker
after upload and advance a test clock. A replacement claims the same run
after expiry. Each attempt has its own upload and private lease token.
Cancellation and completion compete for one SQLite transaction. Only a
winning completion commits a result and its usage row.

The [write tests](../examples/run-recovery/effects.test.ts) lose the reply
from a second local database. The scheduler records `reconciling` before
dispatch, even if it crashes before delivery. Only a matching provider
receipt resolves the write. Cancellation preserves that receipt and prevents
result acceptance. Without a receipt the run stays blocked indefinitely.

These fixtures share a trusted machine and retain uploads until teardown.
They exercise recovery without a network, identity service, compiler or
billing system. The following managed service requirements remain proposed.

### Managed jobs

Persist submission before scheduling and atomically insert its outgoing event.
Use `queued -> running -> succeeded | failed | cancelled` with `reconciling` for
uncertain provider outcomes. Store attempt ID, lease/fence generation, executor
job ID, source identity and terminal receipt. A retry of the same request returns
the same job; a new source/recipe has a new request identity.

Workers claim jobs with a lease/fence. Old workers cannot publish after lease loss.
After restart or lost submit response, reconcile by executor identity before
launching again. If the executor cannot look up/deduplicate a submission, preserve
an unknown outcome and require reconciliation; do not claim one execution.
At-least-once events carry stable IDs/cursors. Consumers deduplicate them.

Cancel records intent, revokes new effects and asks the executor to stop. Resolve
cancel/success races against a transactional terminal transition. A completed
artifact can remain in storage for diagnosis without becoming an accepted result.
Do not erase committed external effects or report that a lost response means the
build never ran. New deliveries cannot reopen a terminal job.

An authorized client can inspect status and consume bounded sequenced logs with
resume/gap behavior. Disconnecting the client does not transfer job ownership or
silently cancel it. Revocation cancels associated work according to the recorded
disconnect/lease policy; offline nodes cannot learn revocation at once.

## Executor and artifact boundary

The executor receives an immutable input image plus selected toolchain, network,
filesystem and secret policy. Keep host/service credentials outside guest reach.
Use a real VM/container boundary appropriate to untrusted builds. A process and
path allowlist alone do not establish hostile-code confinement. Record the
provider's actual isolation constraints and cleanup behavior.

On completion verify output size/hash, expected Component exports/imports/profile,
toolchain/recipe identity and source association before accepting the receipt.
A hash is content identity, not builder authentication or reproducibility proof.
Keep signed provenance separate where available. Run the exact bytes through the
async document fixture. Real-provider receipts cannot come from mock executors.

Reuse host application compiler repair knowledge behind a standalone executor adapter;
keep host application HTTP/session policy and asset mutation in host application. Loop Cloud imports
public versioned Loop packages, not host application server internals or copied SDK source.
Prepare a cloud checkout when this gate is selected; no repository move is needed.

## Git and registry extension

The existing local change-request adapter remains usable without Loop accounts.
For hosted submission use a GitHub App installed on selected repositories, with
server-held installation credentials and project/repository/path mapping. Verify
base commit and before-file hashes; reconcile deterministic branch/draft PR by
request identity. No auto-merge. Check webhook signatures/delivery IDs; verify CI
commit bytes and advance heads by CAS. Preserve provenance to stop feedback loops.

The first private registry indexes one official publisher's pinned manifests,
docs and artifacts. Download, install, grant and activation remain separate.
Third-party native plugins, commerce, visual workflows, a VM scheduler, overnight
agents and persistent game hosting require later slices.

## Acceptance

Run one real submit/build/download/invoke path and crash the worker before submit,
after executor acceptance, during logs, before receipt commit and after commit.
Replay deliveries and stale fences; prove no duplicate accepted result, lost event
or cross-project fetch. Test wrong tenant/audience, revoked membership/connection,
quota exhaustion, secret-free diagnostics, cancel races and corrupted output.

Use model/property tests for state-transition sequences and request idempotency;
fuzz bounded request/log/artifact decoders. Inject provider failures/lost replies
to prove reconciliation rather than a happy-path mock. Run the local profile's
acceptance on returned bytes. Public deployment remains gated on configured
identity and tenant tests; retain explicit missing gates if only local work passes.

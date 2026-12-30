# WIT-First CapTP over `polymorph:iroh/endpoint` (`LK-1`)

> **Status:** Proposed RFC with a portable Rust protocol core, native loopback iroh tests and a two-process Wasmtime fixture. [Paired service discovery](#paired-service-discovery) also exercises a browser through a disposable HTTP relay. The generated WIT bridge, browser iroh transport and product deployment remain proposed.
>
> **Related:** [VISION.md](../../VISION.md), [ARCHITECTURE.md](../../ARCHITECTURE.md), [contracts/captp/wit/captp.wit](../../contracts/captp/wit/captp.wit), [crates/loop-captp](../../crates/loop-captp/Cargo.toml), [live native iroh tests](../../crates/loop-captp/tests/iroh_live.rs), [two-process Wasmtime fixture](../../crates/loop-host/tests/remote_resource.rs), Taskboard `LK-1` (related: `LK-45`, `LK-54`, `LK-64`).

## 1. Observable Outcome & Scope

This specification proposes Loop's **WIT-first CapTP / Level-3 Capability-RPC protocol** and its intended `polymorph:iroh/endpoint` boundary. The Rust prototype currently demonstrates native loopback RPC over `iroh`; it does not establish browser, relay, cloud, or product support. The target protocol is intended to let a Loop node export narrowly attenuated, revocable capabilities to remote peers with:

1. **Zero-RTT-waste promise pipelining:** Dependent calls (`db = auth.login(); rows = db.query()`) batch onto one network round-trip instead of N sequential round-trips.
2. **Causal E-order preservation via embargoes:** Capabilities that bounce back to their originating vat short-circuit locally without overtaking in-flight network calls.
3. **Zero-trust 3rd-party handoffs (wormhole routing):** Alice introduces Bob to Carol's scoped capability via `(EndpointID, one-time nonce)` so Bob dials Carol directly without Alice proxying bytes and without Carol trusting Alice to vouch for Bob's identity.
4. **Transport-agnostic WIT resources:** Guest Wasm Components interact exclusively with standard WIT `own<T>` and `borrow<T>` resource handles—never seeing `iroh`, QUIC streams, endpoint IDs, or CapTP table indices.

### Owned Boundaries & Non-Goals

- **Implemented Rust prototype:**
  - [`contracts/captp/wit/captp.wit`](../../contracts/captp/wit/captp.wit) is the proposed WIT contract; it is not yet wired to generated bindings or a Wasmtime component bridge.
  - [`crates/loop-captp`](../../crates/loop-captp/Cargo.toml) contains the `wasm32`-clean Rust protocol state machine and transport seam. Its deterministic loopback tests cover the protocol invariants below.
  - With the optional `iroh-transport` feature, [`iroh_transport.rs`](../../crates/loop-captp/src/iroh_transport.rs) supplies a native QUIC adapter. [`iroh_live.rs`](../../crates/loop-captp/tests/iroh_live.rs) exercises native loopback endpoint connections and security behavior; [`remote_resource.rs`](../../crates/loop-host/tests/remote_resource.rs) launches two test processes, each with a Wasmtime store and its own iroh identity, and tests a lease resource fixture. That fixture is test WAT plus Rust host callbacks, not the proposed WIT bridge or real tool provisioning.
- **Explicit non-goals / not established by this slice:**
  - Adopting Cap'n Proto's `.capnp` schema compiler or literal `capnp-rpc` crate (WIT is the intended interface definition language).
  - Production browser or relay transport, general remote-network deployment, production endpoint/key management, product integration, or generated WIT-to-CapTP resource shims.
  - Ambient node discovery, global capability registries, or unauthenticated RPC.

---

## 2. Three-Layer Architecture & Key Isolation

```text
+-------------------------------------------------------------------+
| Top Layer: Application Guest Components (WIT-only)                |
|   Uses standard WIT resources: own<document>, borrow<exec-ctx>    |
|   Zero knowledge of iroh, QUIC, EndpointIDs, or CapTP tables      |
+-------------------------------------------------------------------+
                 | WIT resource method calls & drops
                 v
+-------------------------------------------------------------------+
| Middle Layer: CapTP Vat Component (crates/loop-captp, wasm32)     |
|   - Per-peer 4-table router (Questions, Answers, Imports, Exports)|
|   - Promise pipelining queue & Answer forwarding                  |
|   - Disembargo E-order barrier for short-circuited capabilities   |
|   - One-time 3rd-party handoff mint/redeem store                  |
+-------------------------------------------------------------------+
                 | contracts/captp/wit/captp.wit (transport)
                 v
+-------------------------------------------------------------------+
| Proposed boundary: polymorph:iroh/endpoint (Host / Platform)     |
|   - Intended endpoint identity and transport abstraction           |
|   - Native Rust adapter currently uses iroh QUIC on loopback      |
|   - Browser iroh and product adapters remain proposed             |
+-------------------------------------------------------------------+
```

### Non-Extractable Identity Keys

The proposed `polymorph:iroh/endpoint` contract keeps endpoint signing keys behind the platform adapter; the WIT draft exposes a public `endpoint-id`. This is a design goal, not an implemented browser/WebCrypto or host-keystore guarantee. The native `iroh` adapter derives its CapTP endpoint ID from iroh's endpoint identity; its tests do not prove the proposed WIT bridge's key-isolation properties.

---

## 3. Four-Table Import/Export State Machine & Distributed GC

Each authenticated peer connection (`PeerSession`, one per remote `EndpointID`) maintains **four integer-indexed tables** inspired by Cap'n Proto Level-3 RPC:

| Table | ID Type | Allocated By | Tracks | Removed When |
| --- | --- | --- | --- | --- |
| **Questions** | `QuestionId(u32)` | Local vat (caller) | Outbound calls (`Bootstrap`, `Call`, `Accept`) awaiting a `Return` frame and serving as targets for pipelined calls. | Local caller consumes/drops the promise AND sends `Finish(question_id, release_result_caps)`. |
| **Answers** | `AnswerId(u32)` | Remote peer (its `QuestionId`) | Inbound calls being executed locally, plus their resolved result (bytes or exported capability) so pipelined calls targeting this `AnswerId` can resolve without waiting for the round-trip. | Remote peer sends `Finish(question_id)` (or peer disconnects). |
| **Imports** | `ImportId(u32)` | Remote peer (its `ExportId`) | Live remote capabilities held by this vat, with a local `ref_count: u32` tracking how many times the remote peer has exported this capability to us. | Local `ref_count` reaches 0 and we transmit `Release(import_id, released_count)`. |
| **Exports** | `ExportId(u32)` | Local vat | Local capabilities handed out over this connection, with `ref_count: u32` and a `revoked: bool` gate. | Peer sends `Release(export_id, count)` bringing `ref_count` to 0 (or peer disconnects). |

### Wire Frame Catalog

All frames travel over one ordered, length-delimited bidirectional stream per peer (QUIC stream on `polymorph:iroh/endpoint`):

1. `Bootstrap { question_id }` — Request the peer's scoped bootstrap capability (if any; hosts may reject with `Denied` if no bootstrap object is exposed).
2. `Call { question_id, target, method, payload, send_results_to }` — Invoke `method` on `target`, where `target` is either:
   - `MessageTarget::ImportedCap(ImportId)` (remote's `ExportId`), or
   - `MessageTarget::PromisedAnswer { question_id: AnswerId, transform: Vec<PipelineStep> }`.
3. `Return { answer_id, release_param_caps, body }` — Complete an inbound `Answer`:
   - `ReturnBody::Results { payload, cap_table }` (wire capabilities encoded as `CapDescriptor`: `SenderHosted(ExportId)`, `SenderPromise(ExportId)`, `ReceiverHosted(ImportId)`, `ReceiverAnswer { question_id, transform }`, or `ThirdPartyHosted(HandoffTicket)`),
   - `ReturnBody::Exception(RpcError)`,
   - `ReturnBody::Canceled`,
   - `ReturnBody::ResultsSentElsewhere`,
   - `ReturnBody::TakeFromOtherQuestion(AnswerId)`.
4. `Finish { question_id, release_result_caps }` — Caller releases its `Answer` table slot on the callee. If `release_result_caps` is true, any capabilities returned in `Return` are immediately released without needing separate `Release` frames.
5. `Release { id: ExportId, reference_count: u32 }` — Decrement the remote peer's `Export` reference count by `reference_count`. When `ref_count == 0`, the export entry is removed and the underlying local capability reference is dropped.
6. `Disembargo { target, context }` — E-order causal barrier for short-circuited capabilities (`SenderLoopback(EmbargoId)` echoed back as `ReceiverLoopback(EmbargoId)`).
7. `Provide { question_id, target, recipient: EndpointId }` — Ask the capability's host vat (Carol) to mint a one-time 3rd-party handoff ticket for `target`, bound to `recipient` (optional or wildcard-free depending on policy; see Section 6).
8. `Accept { question_id, nonce }` — Sent by Bob on a direct connection to Carol to redeem a one-time handoff nonce into a live capability in Carol's `Return`.
9. `Abort(RpcError)` — Fatal protocol error; tears down the peer session immediately.

### Reference-Counted Distributed GC Invariants

- **Sender-incremented refcounts:** Every time Vat A sends `CapDescriptor::SenderHosted(export_id)` to Vat B, Vat A increments `exports[export_id].ref_count += 1` *before* transmitting the frame. When Vat B receives it, Vat B increments `imports[export_id].ref_count += 1`.
- **No lost-release races:** Because `Release` carries the exact `reference_count` delta (`u32`) rather than a boolean "delete", a `Release(id, 1)` crossing a newly in-flight `SenderHosted(id)` on the wire leaves `exports[id].ref_count == 1` instead of prematurely freeing the live export.
- **Deterministic disconnect cleanup:** If the transport closes or returns `Disconnected` / `Abort`, the vat immediately:
  1. Fails all pending `Questions` for that peer with `RpcError::Disconnected`.
  2. Clears all `Answers` and pending disembargoes for that peer.
  3. Clears all `Imports` from that peer (marking any surviving guest handles broken).
  4. Drops all `Exports` allocated to that peer so local resources are deterministically freed without leaking host handles.

---

## 4. Promise Pipelining Wire Mechanics

Standard RPC requires 2 RTTs for `db = auth.login(creds); rows = db.query(sql)` because the client waits for `login()` to return a handle before sending `query()`.

In Loop's CapTP state machine:

1. Caller invokes `auth.login(creds)` on `ImportId(1)`:
   - Allocates `QuestionId(1)` in `Questions`.
   - Enqueues `Call { question_id: 1, target: ImportedCap(1), method: "login", payload: creds }`.
   - Immediately returns a local `PromiseHandle(QuestionId(1))` without blocking on the network.
2. Caller immediately pipelines `db.query(sql)` onto `PromiseHandle(QuestionId(1))`:
   - Allocates `QuestionId(2)` in `Questions`.
   - Enqueues `Call { question_id: 2, target: PromisedAnswer { question_id: 1, transform: [] }, method: "query", payload: sql }`.
3. **Single flush / 1 RTT:** Both `Call(1)` and `Call(2)` fly in the same outbound batch over the `polymorph:iroh/endpoint` QUIC stream.
4. Callee processes `Call(1)` (`AnswerId(1)`):
   - Executes `auth.login(creds)` -> produces local capability `db`, exports it as `ExportId(2)`, stores `AnswerState::ResolvedCap(local_db_id)` in `Answers[1]`, and sends `Return(1, SenderHosted(ExportId(2)))`.
   - Immediately processes `Call(2)` (`AnswerId(2)`): looks up `Answers[1]`, sees `ResolvedCap(local_db_id)` (or if `AnswerId(1)` is still async-pending, appends `Call(2)` to `Answers[1].pipelined_queue` and drains it in FIFO order the moment `AnswerId(1)` resolves), executes `db.query(sql)`, and sends `Return(2, rows)` in the **same response batch**.
5. If `AnswerId(1)` fails with `Exception(e)` or the resolved capability is revoked, every queued/subsequent pipelined call targeting `AnswerId(1)` immediately fails closed with `BrokenPromise` or `Revoked` without invoking any target handler.

---

## 5. Embargoed Promises for E-Order Causal Ordering

CapTP preserves **E-order** (partial causal order): if Vat A sends message `M1` to capability `C` and then sends `M2` to `C`, `C` must execute `M1` before `M2`.

### The Bounce-Back Short-Circuit Race

Suppose Vat A owns local object `X` (exported to Vat B as `ExportId(10)`):
1. Vat A calls `echo = bob.bounce(X)`, receiving `Promise(Q1)`.
2. Before `Q1` resolves, Vat A pipelines `M1` onto `Q1`: `Q1.op("first")`. `M1` travels over the network to Vat B (which will forward `M1` back to Vat A's `ExportId(10)`).
3. Vat B resolves `Q1` with `CapDescriptor::ReceiverHosted(ImportId(10))`—telling Vat A "this promise actually points to your own local object `X`!"
4. Vat A now knows `Q1` is local object `X` and wants to short-circuit future calls directly to `X` in memory.
5. **Race without embargo:** If Vat A immediately invokes `M2 = X.op("second")` locally, `M2` executes *before* `M1` finishes bouncing back from Vat B over the network—violating E-order!

### The `Disembargo` Protocol

When a `Return` resolves a `Question` to a `ReceiverHosted` capability owned by the local vat **and** at least one pipelined call was sent on that `Question`:

1. Vat A creates an **embargo** (`EmbargoId`) wrapping local object `X` and transitions `Q1`'s local target to `Embargoed(EmbargoId)`.
2. Vat A sends `Disembargo { target: PromisedAnswer(Q1), context: SenderLoopback(EmbargoId) }` to Vat B—*behind* `M1` on the ordered QUIC stream.
3. Any local call `M2` issued by Vat A on the resolved handle while the embargo is active is pushed onto `embargoes[EmbargoId].queued_calls` instead of executing immediately.
4. Vat B receives `M1` first, forwards `M1` back to Vat A (`ExportId(10)`), and *then* receives `Disembargo(SenderLoopback(EmbargoId))`.
5. Vat B echoes `Disembargo { target: ImportedCap(10), context: ReceiverLoopback(EmbargoId) }` back to Vat A—strictly *behind* the forwarded `M1` on the ordered return stream.
6. Vat A receives `M1` and executes `X.op("first")`. Next, Vat A receives `Disembargo(ReceiverLoopback(EmbargoId))`, lifts the embargo, and drains `queued_calls` (`X.op("second")`) locally in FIFO order. All subsequent calls execute directly on `X` with zero network hops.

---

## 6. Zero-Trust 3rd-Party Handoffs (Wormhole Routing)

Suppose **Alice** holds remote capabilities to **Bob** and **Carol**, and wants Bob to read a scoped file capability `F` hosted on Carol—without Alice proxying file bytes and without Carol trusting Alice to vouch for Bob's identity.

### Protocol Sequence

```text
Alice                          Carol (hosts file F)               Bob
  |                                    |                           |
  |-- Provide(target=F, recipient=Bob)->|                           |
  |                                    |-- Mint 256-bit CSPRNG     |
  |                                    |   one-time nonce bound to |
  |                                    |   (F, expected_peer=Bob)  |
  |<-- Return(HandoffTicket {          |                           |
  |       target_endpoint: CarolID,    |                           |
  |       nonce, capability_key }) ----|                           |
  |                                    |                           |
  |-- Call(bob.use_file(ticket)) --------------------------------->|
  |                                    |                           |
  |   [Alice is now out of the loop]   |<== Direct iroh QUIC ======|
  |                                    |    (Bob authenticated as  |
  |                                    |     BobID by Ed25519 TLS) |
  |                                    |<-- Accept(nonce) ---------|
  |                                    |-- Constant-time verify,   |
  |                                    |   check peer == BobID,    |
  |                                    |   check F not revoked,    |
  |                                    |   atomically consume nonce|
  |                                    |--- Return(Export(F)) ---->|
  |                                    |<== Direct F.read() =======|
```

### Intended Security Properties

The following are protocol goals; the WIT bridge and proposed platform adapters are not implemented, so this RFC does not claim their end-to-end guarantees. The native Rust iroh tests cover live loopback authentication, handoff and revocation behavior, but do not verify browser key isolation or production deployment.

- **Zero-trust introduction:** The intended adapter authenticates Bob's endpoint identity during the transport handshake. The protocol binds a minted `HandoffNonce` to `(local_cap_id, expected_recipient_endpoint, contract_key)`. Alice can only delegate authority she *already holds* (`F`); a completed implementation must ensure Carol independently verifies Bob's identity and enforces the single-use nonce.
- **No byte proxying:** After `Accept` succeeds, Bob holds a direct `ImportId` on the Bob↔Carol `PeerSession`. Every subsequent `F.read()` flows exclusively between Bob and Carol; Alice sees **0 frames and 0 bytes**.
- **Fail-closed nonce validation:**
  - Unknown/forged nonces return `RpcError::InvalidHandoff` (constant-time comparison).
  - Replayed nonces return `RpcError::InvalidHandoff` because `Accept` removes the nonce atomically on first redemption (even if a second attempt comes from the same peer).
  - Wrong-recipient redemption (`peer != expected_recipient`) fails closed with `RpcError::InvalidHandoff` without leaking whether the nonce exists.
  - If `F` is revoked before redemption, `Accept` fails closed with `RpcError::Revoked` and consumes/purges the pending ticket.

---

## 7. Mapping WIT `own<T>` and `borrow<T>` onto CapTP Handles

Guest Components author against ordinary WIT interfaces (for example [`contracts/document-tool/wit/document.wit`](../../contracts/document-tool/wit/document.wit)):

```wit
resource document {
  read: async func() -> result<snapshot, failure>;
  write: async func(expected-revision: string, source: string)
    -> result<snapshot, failure>;
}
```

The CapTP Vat Component bridges WIT resources to CapTP handles as follows:

| WIT Concept | CapTP Vat Representation | Lifetime & GC | Attenuation / Handoff Rules |
| --- | --- | --- | --- |
| `own<T>` (remote) | `WitResourceHandle::Owned(ImportRef { peer, import_id, key })` | Holds +1 local refcount. Dropping `own<T>` in the guest decrements refcount and emits `Release(import_id, 1)` when zero. | Eligible for transfer (`SenderHosted` / `ReceiverHosted`) or 3rd-party `Provide` handoff if local policy permits delegation. |
| `own<T>` (local export) | `ExportEntry { local_id, key, ref_count, revoked }` | Local object stays alive while `ref_count > 0` and `!revoked`. Explicit `revoke()` immediately rejects all future calls even before remote `Release` arrives. | Host may wrap in an attenuator (e.g., read-only view) before exporting. |
| `borrow<T>` | `WitResourceHandle::Borrowed { target, call_scope_id }` | Scoped strictly to one inbound/outbound call frame. Cannot be stored past call return; no long-lived `Export` refcount is retained after `Return`. | **Non-transferable:** attempting to mint a 3rd-party handoff or re-export a `borrow<T>` fails closed (`RpcError::Denied`). |
| Nominal WIT interface (`namespace:package/interface@version`) | `CapabilityKey` validated on export, import, handoff, and dispatch | Checked independently of structural payload shape; a capability for `loop:document-tool/documents@0.1.0` can never be coerced into `loop:exec/sandbox@0.1.0`. | Matches `loop-core`'s `CapabilityKey` nominal identity rules. |

---

## 8. Failure Modes, DoS Bounds & Security Checklist

1. **Forged / replayed handoff nonce:** Rejected with `RpcError::InvalidHandoff`; never creates an export entry.
2. **Revoked export:** Setting `revoked = true` on a local capability immediately rejects both direct `Call(ImportedCap)` and queued/subsequent pipelined `Call(PromisedAnswer)` with `RpcError::Revoked`, and blocks pending `Accept` redemptions.
3. **Peer disconnect / `Abort`:** Deterministically drains all 4 tables (`Questions`, `Answers`, `Imports`, `Exports`) and pending embargoes for that peer; fails pending promises with `RpcError::Disconnected`.
4. **Refcount underflow / unknown table IDs:** `Release` with `reference_count == 0`, `reference_count > current`, or unknown `ExportId` / `AnswerId` is treated as a `ProtocolViolation` and aborts the peer session fail-closed.
5. **Bounded tables (production requirement):** The Vat enforces configurable caps on max concurrent `Questions`, `Answers`, `Imports`, `Exports`, `pipelined_queue` depth, and pending `HandoffTicket` count so a malicious peer cannot exhaust host memory.

---

## 9. Prototype Verification & Acceptance Evidence

The `loop-captp` protocol core has no OS/network dependency and is `wasm32`-clean. The deterministic in-memory protocol suite [`captp_protocol.rs`](../../crates/loop-captp/tests/captp_protocol.rs) verifies the listed protocol invariants. Separate native integration coverage is in [`iroh_live.rs`](../../crates/loop-captp/tests/iroh_live.rs); the two-process Wasmtime resource fixture is [`remote_resource.rs`](../../crates/loop-host/tests/remote_resource.rs). The latter two use native loopback QUIC, not browser, relay, or product networking. The `rtts == 1` assertion below is from the deterministic loopback fabric, not a measured public-network RTT.

- **4-table routing & refcounted GC:** Verified export/import creation, multi-reference sharing, `Finish` + `Release` teardown returning all 4 tables to zero entries.
- **Promise pipelining:** The deterministic transport counts one round trip for `auth.login() -> db.query()` (`rtts == 1`), compared with two without pipelining.
- **Embargoed E-order short-circuit:** Capability bounced from Alice -> Bob -> Alice with an in-flight pipelined call `first` and a post-resolution local call `second` executes strictly in `["first", "second"]` order via `Disembargo` loopback.
- **Zero-trust 3rd-party handoff:** Alice introduces Bob to Carol's scoped file capability via `(CarolEndpointId, nonce)`; Bob dials Carol directly and reads the file while asserting Alice proxies **0 frames** of Bob↔Carol traffic.
- **Negative/security suite:** Forged nonce rejected, replayed nonce rejected, wrong-recipient nonce rejected, revoked export rejects direct and pipelined calls, `borrow<T>` handoff denied, and dropped peer deterministically cleans up all 4 tables.

### Typed application over direct native iroh

Run `cargo test --locked -p loop-host --test remote_resource -- --nocapture`.
The [counter fixture](../../crates/loop-host/tests/typed_counter/mod.rs) instantiates
one compiled [Component](../../crates/loop-host/tests/typed_counter/consumer.wat)
against local and remote providers. Wasmtime generates the
[WIT bindings](../../crates/loop-host/tests/typed_counter/consumer.rs). The
test supplies the CapTP method mapping. Each run opens an owned counter,
borrows it for read, add and read, then drops it. A read-only grant returns
`none` for add and leaves the value unchanged.

The [owner process](../../crates/loop-host/tests/typed_counter/server.rs)
checks the authenticated endpoint against the test harness grant before
creating a vat. Each connection gets one stream, one export, one outstanding
request and a three-call budget. The fixture uses the native frame codec
directly and waits for Finish before accepting another request. It rejects
capability arguments and checks both vats drain on release or disconnect.
Reported byte counts include frame lengths and exclude QUIC overhead.

The test holds one write for cancellation before dispatch and drops another
reply after commit. On reconnect a fresh grant fences the old handle even
when import indices repeat. With a single writer, reading the value and
checking the owner's write count establishes that the client never replayed
the uncertain write. These bounds and fault injections are test policy.
General adapter quotas and multi-writer recovery remain open for this adapter.

### Recovering an owned service resource

Run `bun test examples/service-recovery`. The [local host](../../examples/service-recovery/service.ts)
keeps one resource per stable service ID in a disposable SQLite store. A trusted
controller installs a new endpoint by advancing a durable epoch. It supplies
the approved client identity when granting a process-local handle. Discovery
names and receipts grant no access. A transfer changes the owner and records
the operation ID, sender and recipient in the same transaction that checks
the epoch, membership and ownership version. The recipient needs a fresh
handle to transfer the resource again.

The [process tests](../../examples/service-recovery/process.test.ts) kill the
owner before commit or after commit but before reply. A replacement process
opens the same history at another endpoint. Alice reconciles with a fresh
grant and retries only on confirmed absence. Bob independently observes one
ownership change. The [lease tests](../../examples/service-recovery/service.test.ts)
also keep the former writer alive, reuse its endpoint name, revoke a client
and simulate a partition with an exclusive database lock. While the store is
unreachable, reconciliation returns `unknown` on lock contention and writes
fail. Missing history prevents restart.

This proof assumes one intact store with permanent receipts and trusted
local clients. It exercises process failure and simulated isolation. It
does not test network authentication, replicated storage, CapTP delivery
or external effects. Reliable delivery alone cannot establish exactly-once
execution.

### Paired service discovery

Run these checks from the checkout with Rust, Bun, Node, Chrome and
`playwright-core` available. Set `PLAYWRIGHT_CORE` to its absolute module path
if Node cannot resolve it. Pass the example executable as the script's first
argument for a custom Cargo target directory.

```sh
cargo test --locked -p loop-captp --features iroh-transport --test directory --test paired_direct -- --nocapture
bun test tooling/cloud-auth/node-directory.test.ts tooling/cloud-auth/node-relay.test.ts
cargo build --locked -p loop-captp --example paired_owner
node scripts/test-paired-browser.mjs
```

Each run uses a new pair. The controller exchanges both full public identities
outside discovery and approves a read of an execution profile and a fixed clock.
The [owner](../../crates/loop-captp/src/directory.rs) checks the authenticated
peer, service key, generation and expiry before opening a stream. Replacement,
withdrawal, expiry or unpairing fences the next call. Release drains one export.
Transport loss drains the session. Neither action removes the offer.

The [direct test](../../crates/loop-captp/tests/paired_direct.rs) looks up both
offers locally, denies a third authenticated endpoint and uses separate streams
on one loopback iroh connection. It counts CapTP frames with length prefixes.
The [browser test](../../scripts/test-paired-browser.mjs) discovers both through
`GET /api/node-services` on a disposable issuer-backed account. The route exists
only when the host binds a [directory](../../tooling/cloud-auth/node-directory.ts)
to a specific invitation. Removing the invitation blocks subsequent lookups.
An existing read still succeeds until the owner withdraws that offer.

Chromium sends signed requests through a separate loopback HTTP forwarder to
the [fixture](../../scripts/paired-fixture.mjs). It verifies the caller before
passing requests to the Rust vat. Replies bind the request and both endpoint
keys. Missing or stopped relay service leaves no direct fallback. On forced
shutdown the controller explicitly signals loss to the owner, which drains a
live export. This does not test automatic failure detection. The receipt
counts the account response and signed bodies on each hop, excluding headers
and transport overhead. The relay sees the identities embedded in listings,
service descriptions and read results. No account cookie, source, jobs or
shell operations cross it. This cleartext test uses fresh WebCrypto keys and
a single ordered session. It provides no confidentiality, persistent pairing,
browser iroh, remote build execution or public-network evidence.

### Next Follow-Up Slices (Out of Scope Here)

1. Implement the proposed WIT `transport` binding and generated WIT-to-CapTP resource bridge shims for domain worlds such as `loop:document-tool` and future `ExecutionContext` (`LK-45`) / Workspace Engine (`LK-64`). The existing native Rust iroh adapter is not this bridge.
2. Implement and verify browser iroh and production relay adapters, plus any intended product integration; native loopback tests do not establish those capabilities.

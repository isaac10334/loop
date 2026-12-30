# `loop-captp`

Portable, `wasm32`-clean WIT-first CapTP (Level-3 Capability-RPC) protocol state
machine designed to run over `polymorph:iroh/endpoint` (see
[`specs/runtime/captp-iroh.md`](../../specs/runtime/captp-iroh.md) and
[`contracts/captp/wit/captp.wit`](../../contracts/captp/wit/captp.wit)).

## What this spike proves

- **Four-table import/export state machine** (`Questions`, `Answers`, `Imports`,
  `Exports`) per authenticated peer with reference-counted distributed GC
  (`Release` / `Finish`).
- **Promise pipelining** collapsing dependent remote calls
  (`auth.login() -> db.query()`) into **1 RTT**.
- **Embargoed promises (`Disembargo`)** preserving E-order causal ordering when
  a capability short-circuits back to its originating vat.
- **Zero-trust 3rd-party handoffs** (`Provide` / `Accept` via
  `(EndpointId, HandoffNonce)`) allowing Alice to introduce Bob directly to
  Carol's capability without Alice proxying bytes.
- **Fail-closed security invariants** for forged/replayed/wrong-recipient
  nonces, revoked exports (direct and pipelined), `borrow<T>` non-transferability,
  and deterministic 4-table cleanup on peer disconnect.

## Check a guest resource on two native hosts

From a repository checkout with Rust installed, run:

```sh
cargo test --locked -p loop-host --test remote_resource -- --nocapture
```

The [test](../loop-host/tests/remote_resource.rs) starts a second process. Both
hosts instantiate the same [Component](../loop-host/tests/remote/lease.wat).
The control pipe exchanges public endpoint details and synchronizes the test.
Borrowed reads and ownership transfers travel over direct loopback iroh QUIC.
The guest gets a `lease`, not a socket, endpoint ID or CapTP table index.

Dropping a proxy releases one reference. Returning an owned lease to its
issuer uses `ReceiverHosted` and consumes the issuer’s resource once, even
with another reference outstanding. The test also checks expired borrows,
replay after release, revocation, and a read after disconnect. A later grant
uses a fresh export. The bridge belongs to this fixture, not a production
host API. It uses one session and does not test reconnect or interrupted
transfer recovery. Forced relay and browser transports are unsupported by
this test. Building the portable router for Wasm does not verify either one.

The same command runs a [typed counter application](../../specs/runtime/captp-iroh.md#typed-application-over-direct-native-iroh)
locally and across two processes. Its serial test transport exercises peer
authorization, quota exhaustion, cancellation and reconnect after a lost reply.

## Discover paired services

The [directory](src/directory.rs) exposes one owner's read-only offers to a
paired endpoint. Supply independent pins and authenticated transport identities.
An account may see a snapshot. Only the owner opens a session and chooses which
service to export. Withdraw a service to fence its existing readers, or unpair
to fence them all. Disconnect each session when its stream ends.

Run the [paired read checks](../../specs/runtime/captp-iroh.md#paired-service-discovery)
for direct iroh and Chromium. The HTTP relay sees all fixture data. Keep it on
loopback with disposable identities.

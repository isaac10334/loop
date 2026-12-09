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

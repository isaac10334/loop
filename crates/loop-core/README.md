# loop-core

Portable, deterministic Rust micro-kernel primitives for Loop.

`loop-core` contains no Tokio, Wasmtime, Wry/Tao, filesystem, network, or
process I/O dependencies and compiles cleanly for `wasm32` targets.

## Modules

- `capability`: nominal capability/version identity validation and an in-memory
  object-capability host state machine (registrations, scopes, leases,
  deterministic once-only disposal) verified against
  `conformance/capability-host@1.0/vectors.json`.
- `document`: portable document budgets, rights, snapshot/failure models,
  in-memory transactional storage, and compare-and-swap (CAS) policy.
- `json`: strict bounded finite JSON decoder that rejects duplicate decoded
  keys and excessive nesting.
- `surface`: bounded semantic UI frame and event validator/state machine
  aligned with `contracts/ui/wit/surfaces.wit`.

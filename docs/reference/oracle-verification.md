# Cheat-resistant oracle verification

Loop uses property-based, independent-model, and mutation-calibrated oracles
to verify stateful capability contracts without letting tests mirror
implementation code. This reference records the TypeScript dogfood suite
(`@tanstack/oracles` + `oracle-gaps`), Rust equivalents for `crates/loop-host`
and `crates/loop-cli`, design lessons for the black-box WIT-boundary runner
(`LK-51`), and the CLI/SDK integration decision.

## TypeScript dogfood: `@loop-kit/component-polyengine` document CAS

The first repository oracle owns
[packages/component-polyengine/src/documents.ts](../../packages/component-polyengine/src/documents.ts):
`createDocumentOwner` (nominal grants, per-use policy authorization,
generation invalidation, serialized CAS, mid-flight cancellation/revocation,
and `pendingOperations` accounting) and the four WIT trust-boundary
validators (`checkSource`, `checkDocumentResult`, `checkExpectedRevision`,
`checkDocumentFailure`).

- Oracle file:
  [packages/component-polyengine/oracles/documents.oracle.ts](../../packages/component-polyengine/oracles/documents.oracle.ts)
- Isolated Vitest config:
  [packages/component-polyengine/vitest.oracle.config.ts](../../packages/component-polyengine/vitest.oracle.config.ts)
- Run oracle tests directly: `bun run test:oracles`
- Run full mutation gap check: `bun run oracle:gaps:documents`

Oracle files use the `.oracle.ts` suffix under `oracles/` so `bun test ./test`
never executes them, `tsconfig.build.json` never emits them into `dist/`, and
published package tarballs exclude them.

### What the `oracle-gaps` loop caught

The existing 66-line unit test file
([packages/component-polyengine/test/documents.test.ts](../../packages/component-polyengine/test/documents.test.ts))
covered basic happy paths and a small seeded loop, but left significant
behavioral and boundary mutants alive.

1. **Initial run (`c4075b7e16e8`, seed `20261205`):** 208 mutants generated,
   163 killed, **45 gaps**, 0 unowned warnings:
   - **29 `crashed` gaps:** Mutated production threw or returned `undefined`
     during setup (`createDocumentOwner`, `owner.snapshot`, `owner.inspect`, or
     malformed `DocumentOperationError.failure`). `@tanstack/oracles` treats
     uncaught driver crashes as gaps rather than kills, forcing the driver to
     capture every production error and malformed return as structured
     observation data judged by the law.
   - **6 `extra-work` gaps:** Short-circuit guards in `record()` and
     `checkDocumentFailure()` (lines 25, 27, 34) produced identical results
     when mutated, but increased deterministic site evaluations (for example
     `10 -> 14`, `11 -> 14`, `45 -> 52`, `92 -> 94`). Adding
     `work: { ratio: 1.01 }` to `document-boundary-budgets` killed all of them
     under the deterministic `work bound` law without timing flakiness.
   - **5 `not-distinguished` + 1 `not-infected` gaps:**
     - `checkDocumentResult` line 15 (`||` -> `&&`): passing `null` as a
       non-string hid the mutant because `null.length` threw `TypeError`
       (matching `err instanceof Error`); passing `123` exposed the mutant.
     - `createDocumentOwner` line 59 (`checkSource(options.source)` deleted):
       no test exercised oversized initial source rejection.
     - `issue` line 76 (`principal.length > 256` -> `>= 256`): no test
       exercised an exact 256-character principal.
     - `issue` line 74 (`!rights || typeof rights !== "object"` and
       `Object.hasOwn` checks): observing `TypeError.message` distinguished
       `"Invalid document grant fields"` from `"Invalid document grant"`.
   - **4 `unreached` / dead-code gaps:**
     - `read` line 82 (`return snapshot()`): no constructed history exercised a
       successful `read`.
     - `record` lines 25 and 27 (`return invalid()`): `invalid()` returns
       `never`, so the `return` keyword was unreachable. Removing `return` and
       changing `revoked: false` in the private `grants` `WeakMap` to optional
       `revoked?: true` (line 78, never checked for strict `=== false`)
       eliminated redundant code while preserving behavior.
2. **Final run (`6eba11bb7aba`, seed `20261205`):**
   - `oracle-gaps: baseline pass oracles/documents.oracle.ts: 64 tests`
   - `nondeterministic: 0`
   - **204 mutants, 204 killed (100%), 0 crashed, 0 gaps, 0 unowned warnings**
     in 8.9s.
   - First law to reject: `nominal grant, revocation, and serialized CAS`
     (128), `UTF-8 byte budgets and strict WIT failure payload shape` (72),
     `work bound` (9).

### Workspace tooling note (Bun + Vite 8)

Under Bun's non-hoisted `node_modules` layout, `@tanstack/oracles@0.0.1`
(`oracle-gaps`) resolves `vite` and `esbuild` from the target package's parent
tree. Root `devDependencies` therefore include `@tanstack/oracles`,
`fast-check`, `vitest`, `vite`, and `esbuild`.

## Rust verification recommendation (`crates/loop-host` and `crates/loop-cli`)

Rust crates cannot use `@tanstack/oracles` directly, but the same
cheat-resistant verification architecture maps cleanly to mature Rust crates:

| Concept in `@tanstack/oracles` | Rust equivalent | Target crates |
| --- | --- | --- |
| `oracleProperty` + fast-check sequences | `proptest` + `proptest-state-machine` (`ReferenceStateMachine` / `StateMachineTest`) | `crates/loop-host` (document owner, capability registry, lease/revocation tables) |
| `oracle-gaps` mutation calibration | `cargo-mutants` (`cargo mutants --package loop-host`) | `crates/loop-host`, `crates/loop-cli` |
| Bound `calibrations` | Explicit negative tests injecting a corrupted transition or disabled guard that must fail the state-machine invariant | Both |
| `work: { ratio }` site-count budget | Deterministic counters (host-call count, Wasmtime fuel consumed, or UTF-8 scan count) asserted in the reference model | `crates/loop-host` |

Key lessons to carry into Rust suites:

1. **Record errors explicitly:** Assert exact `Result::Err(DocumentFailure::...)`
   variants rather than `is_err()`, or mutants that swap `denied` for
   `revoked` or `invalid-source` will survive.
2. **Constructed boundary sequences alongside random search:** Seed `proptest`
   with explicit regressions for exact UTF-8 byte limits, 256-byte/char
   principals, and concurrent CAS races rather than raising case counts.
3. **Keep reference models independent:** Place reference state machines in
   `tests/` integration modules so they can only call public crate APIs and
   cannot import internal helper logic.

## Black-box WIT-boundary oracle runner (`LK-51`)

`LK-51` implements a prototype language-agnostic black-box oracle runner for
`loop:document-tool@0.1.0` (`world tool`, `replace-text`) across both native
Wasmtime and browser Web Worker hosts:

- **Native Wasmtime library and integration suite:**
  [crates/loop-host/src/wit_oracle.rs](../../crates/loop-host/src/wit_oracle.rs)
  and [crates/loop-host/tests/wit_oracle.rs](../../crates/loop-host/tests/wit_oracle.rs).
- **CLI subcommand:** `loop oracle <component.wasm>`
  ([crates/loop-cli/src/oracle.rs](../../crates/loop-cli/src/oracle.rs)) with
  `--seed`, `--sequences`, `--steps`, `--max-fuel`, repeatable
  `--calibration-guest <id>=<path>`, `--out <receipt.json>`, and `--json`.
- **Browser Web Worker + cross-host parity runner:**
  [tooling/wit-oracle-browser/run.ts](../../tooling/wit-oracle-browser/run.ts)
  drives the same compiled `.wasm` Component bytes and the same SplitMix64 seed
  in a Chrome dedicated Worker via `@loop-kit/component-polyengine`, with
  `--parity` to verify matching artifact SHA-256 and seed against native
  Wasmtime.

### Verify custom worlds against independent examples

[Custom WIT calls](../public/cli.md#call-your-own-wit-world-without-host-access) use a separate `wit-cases` profile. Pass `--project` **and** `--cases` to `loop oracle` with a built Component. Without them, `loop oracle` retains the document profile below. The custom runner doesn't generate a reference model. Supply 1–32 `{call,expect}` pairs from a specification or independent implementation. A pass covers those examples only. The [CLI tests](../../crates/loop-cli/tests/typed_world.rs) include a changed implementation, a changed signature and a real unoptimized Rust guest checked against a host SHA-256 calculation.

The host verifies the versioned binding against one project-local WIT file and checks Component subtyping against the selected world. This proves structural compatibility, not who authored the Component. It only invokes exports named in that world. Each example gets a fresh store. The shared compiled Component holds no mutable guest state. The fuel account covers initialization, the export and post-return. Set `max_fuel` from 1 to 8,000,000,000 per case; the CLI can tighten that limit. A call has at most two linear memories of 32 MiB each. Wasmtime's separate host transfer fuel starts at 4 MiB and decreases for lists of compound values. The host checks result types before the call (4,096 expanded type nodes, depth 32) and limits repeated field names and compound list elements separately. It checks actual value counts and JSON size after Wasmtime lifts the result. Transfer fuel only approximates allocations. These limits do not bound process memory or elapsed time. Use trusted local projects and candidates, not untrusted build scripts or Components.

The Component can be up to 32 MiB. The WIT file, input or entire case file, and each JSON result are limited to 256 KiB each. Arguments and results allow up to 65,536 values and 32 nested levels. A receipt is at most 1 MiB. Duplicate object keys, unknown fields and invalid numbers fail before comparison. The runner converts each expectation through its result type, so `0.1` for a WIT `f32` compares at single precision. Typed comparisons distinguish `-0.0` from `0.0`, including in compound results. A mismatch emits a failing receipt and exits unsuccessfully. Admission errors, traps and exhausted fuel stop the run without a verdict.

The `sha256` field covers the compact UTF-8 JSON encoding of `receipt`, excluding the envelope and trailing newline. The receipt includes WIT and Component byte hashes, the WASI policy and trapped imports, the effective fuel limit, calls, observed values and fuel usage. Oracle receipts also pin the original cases bytes and include individual verdicts. Repeat with the same inputs and CLI build; do not assume fuel costs are stable across engine upgrades. `--out` never overwrites a prior receipt.

### Properties enforced across the WIT boundary

1. **Zero guest-internal visibility:** The runner observes only WIT import
   invocations (`document.read` / `document.write`), export return
   values/failures, host-observed storage snapshots, deterministic Wasmtime fuel
   consumption (`DocumentProgram::last_fuel_consumed`), and post-drop handle /
   worker accounting.
2. **Deterministic seeded sequence generation & independent reference model:**
   Both hosts share the same 64-bit SplitMix64 PRNG and independent state model
   covering ASCII/Unicode/no-op replacements, rights attenuation (`EDITOR` /
   `VIEWER` / zero-rights), stale-generation leases, deterministic mid-flight
   CAS conflicts, mid-flight revocation and generation replacement,
   pre-cancelled leases, 1 MiB output byte-budget overflow, and permanent
   revocation across 11 declared reach states.
3. **Injected-fault & broken-component calibrations:** Every run executes
   built-in fault-injection calibrations (`corrupt-return-format`,
   `swallow-conflict-as-denied`, `drop-write-mutation`, `extra-host-call`,
   `exceed-fuel-budget` on native, and `leaked-resource-handle` /
   `leaked-worker-resource`) plus optional real broken Wasm Components
   (`loop_document_guest_v2.wasm`, `loop_document_runaway_guest.wasm`,
   `loop_document_budget_guest.wasm`) proving the oracle rejects broken guests
   and contains traps with zero leaked handles/workers.
4. **Structured deterministic JSON receipts (`schemaVersion: 1`):** Both hosts
   emit `OracleReceipt` JSON (`schemaVersion`, `runner`, `host`, `profile`,
   `seed`, `artifact`, `config`, `passed`, `summary`, `laws`, `reach`,
   `missingReachStates`, `calibrations`, `failures`) suitable for CI and
   Taskboard gates.

### Example commands

```powershell
bun tooling/document-component.ts
cargo run --locked -p loop-cli -- oracle target/document-tool/loop_document_guest.wasm `
  --seed 20261207 --sequences 2 --steps 14 `
  --calibration-guest guest-v2=target/document-tool/loop_document_guest_v2.wasm `
  --calibration-guest runaway=target/document-tool/loop_document_runaway_guest.wasm `
  --calibration-guest budget=target/document-tool/loop_document_budget_guest.wasm `
  --json
bun tooling/wit-oracle-browser/run.ts --seed 20261207 --sequences 2 --steps 14 --parity
```

## Go / no-go: CLI and SDK integration

- **NO-GO on bundling `@tanstack/oracles` into `loop` CLI or public `@loop-kit/*`
  SDKs:** `@tanstack/oracles` is `0.0.1` preview and requires Node, Vitest 4.1,
  Vite, `esbuild`, and TypeScript AST mutation. Embedding TS-only mutation
  plumbing in the Rust `loop` CLI or shipping it in browser-compatible
  `@loop-kit/*` packages would violate Loop's Rust-first micro-kernel and
  lightweight package boundaries.
- **GO on internal workspace adoption and native `LK-51` CLI support:**
  1. Keep `@tanstack/oracles` + `oracle-gaps` as a dev-only workspace gate for
     high-risk stateful TypeScript contracts (starting with
     `@loop-kit/component-polyengine`, next `@loop-kit/host`).
  2. Adopt `proptest-state-machine` + `cargo-mutants` in Rust CI for
     `crates/loop-host`.
  3. Build the language-agnostic **black-box WIT-boundary oracle runner**
     (`LK-51`) as the reusable verification command in `loop` CLI.

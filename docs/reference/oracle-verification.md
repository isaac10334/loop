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

## Black-box WIT-boundary oracle design (`LK-51` lessons)

`LK-51` extends this pattern to **any Wasm Component** (TypeScript, Rust,
Python, or other guest languages) tested solely across its WIT capability
boundary:

1. **Zero guest-internal visibility:** The runner observes only WIT import
   invocations, export return values/errors, host-observed state transitions,
   and trap/cancellation containment. An agent cannot weaken assertions or mock
   internal helpers inside the guest.
2. **Deterministic host barriers for async/CAS races:** Just as
   `documents.oracle.ts` uses a deterministic `beforeOperation` barrier instead
   of `setTimeout`, the WIT runner should provide controllable host-import
   barriers so mid-flight revocation, generation advance, and two-writer CAS
   races replay identically from a single seed.
3. **Fault-injection calibrations before judging guests:** Every WIT oracle
   suite should include at least one bound calibration (either a known-broken
   fixture component or a corrupted observation trace) proving the law rejects
   violations before testing candidate components.
4. **Deterministic work budgets via Wasmtime fuel and host-call counts:** Map
   `@tanstack/oracles`'s `work: { ratio }` site-count law to Wasmtime fuel and
   host-import call ceilings so performance regressions and missing fast paths
   fail deterministically without wall-clock flakiness.
5. **Structured JSON receipts:** Emit a versioned JSON receipt containing
   `seed`, `laws`, declared-state `reach` counts, calibration verdicts, and
   pass/fail counts so CI and taskboard gates can verify runs mechanically.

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

# Rust-First Micro-Kernel Inclusion Criteria and Package/Crate Audit

> **Status:** Proposed decision document for owner review (`LK-50`). No packages,
> crates, exports, or tests have been deleted or moved in this slice. Upon owner
> sign-off, this document supersedes the "retain all nine TypeScript packages"
> clause of [Multilingual architecture and layout](multilingual-architecture-and-layout.md)
> while preserving Option C (contract-first hybrid), canonical root `contracts/`,
> shared `conformance/`, and the `loop-core` / `loop-host-native` Rust split.

**Baseline:** `origin/main` at `7fb5747` (9 TypeScript packages totaling 3,651
source LOC / 1,965 test LOC; 2 Rust crates totaling 6,261 source LOC / 460
integration-test LOC). The counts, proposed removals and pre-publication
assumptions below apply only to that revision. Packages have since shipped;
check [current ownership](../ARCHITECTURE.md) and the [version policy](../RELEASING.md#version-bump-policy)
before changing any public surface.

## Decision summary

Keep Loop's trusted core lean and **Rust-first** (`loop-core`,
`loop-host-native`, `loop-cli`), and focus TypeScript on its two settled roles:
**(1) browser host/platform adapter** and **(2) supported guest/application
language SDK**.

| Disposition | Targets | Net effect |
| --- | --- | --- |
| **Keep (core / SDK / browser adapter)** | `@loop-kit/capabilities`, `@loop-kit/host` (narrowed), `@loop-kit/host-browser`, `@loop-kit/component-polyengine` (isolated, swappable), `crates/loop-cli` | Preserves zero-dep TS contract identity, TS lifecycle/SDK ergonomics, browser host bootstrap, and isolated browser Wasm execution. |
| **Keep & trim (move unused helpers downstream)** | `@loop-kit/ui` (drop 306 LOC of zero-consumer editor/shell/theme helpers in `descriptors.ts` and `theme.ts`) | Cuts 38% of `@loop-kit/ui` back to the verified semantic surface/frame/event contract (`contracts/ui/wit/surfaces.wit`). |
| **Merge** | `@loop-kit/renderer-dom` (153 LOC, browser-only) → `@loop-kit/host-browser` | Eliminates a single-consumer browser package with identical dependencies (`host`, `ui`). |
| **Defer / narrow (`LK-6`, `#39`)** | `@loop-kit/scripting` (57 LOC, 0 runtime consumers) | Mark `private: true` / defer npm publication until a maintained guest consumer exists; keep canonical WIT in `contracts/scripting/`. |
| **Demote to optional adapter (or fold)** | `@loop-kit/host-native` (201 LOC, TS-to-Rust stdio bridge) | Do not expand into a TS native runtime; keep strictly as an optional `native-ts` bridge or move framing into CLI host-tools. |
| **Port to Rust (staged)** | `@loop-kit/workspace` (574 LOC, CLI/tooling-only today) + HK1 `resolveHostPlan` / `canonicalHostJson` in `@loop-kit/host` | Makes Rust (`loop-core`) the single authority for snapshots, build recipes, change requests, and host-plan resolution; shrinks CLI Bun round-trips. |
| **Split in Rust (`LK-5`)** | `crates/loop-host` (2,986 LOC) → pure `loop-core` (`wasm32`-clean) + `loop-host-native` (Wasmtime/Tokio/Wry); remove duplicate `wasmtime` dep from `loop-cli/src/plugin.rs` | Establishes the pure Rust micro-kernel core, enables Rust execution of `conformance/capability-host@1.0`, and stops duplicating Wasmtime setup. |

---

## 1. Rust-First Micro-Kernel Inclusion Criteria

Every package, crate, or exported module in this repository must justify its
existence against an explicit layer and at least one **hard inclusion gate**.
Code that fails these gates belongs in an example, a downstream host
application, or should be deleted.

### 1.1 Layer ownership (Rust-first vs. TypeScript)

| Layer | Primary language | Allowed responsibilities | Forbidden responsibilities |
| --- | --- | --- | --- |
| **Micro-kernel core (`loop-core`)** | **Rust** (`wasm32-unknown-unknown`-clean, no OS/async/Wasmtime I/O) | Nominal contract/version validation, OCap grant/scope/lease state machine, deterministic CAS/policy invariants, semantic frame/event validation, canonical host-plan resolution, meta-graph/snapshot/change-request models. | Tokio, Wasmtime, Wry/Tao, filesystem/network/process I/O, UI rendering, product persistence, cloud vendor SDKs. |
| **Native host & CLI (`loop-host-native`, `loop-cli`)** | **Rust** | Wasmtime/WASI embedding, memory/fuel/byte-budget enforcement, Tokio cancellation, optional `desktop` (Wry/Tao) shell, CLI orchestration, Wasm Component plugin execution, future `polymorph:iroh` + CapTP transport. | Duplicated pure policy logic that belongs in `loop-core`, product-specific widgets/layouts, ambient guest grants. |
| **Browser host adapter (`@loop-kit/host-browser`, `@loop-kit/component-polyengine`)** | **TypeScript** | Browser bootstrap, semantic DOM rendering, WebGPU session ownership, dedicated Web Worker Wasm Component execution (`Polyengine` or future replacement). | Native OS/process APIs, CLI orchestration, server/cloud state, implicit ambient authority. |
| **JS/TS guest & app SDK (`@loop-kit/capabilities`, `@loop-kit/host`, `@loop-kit/ui`)** | **TypeScript** | Idiomatic TS capability identities, in-process scope/lease lifecycle for JS/TS apps, semantic UI frame/event builders matching `contracts/ui/wit/surfaces.wit`, typed host-kit config DSL (`defineConfig`, `defineHostKit`, `defineHostPlugin`). | General state-management frameworks, editor property/shortcut/theme toolkits, Git/GitHub/workspace persistence, speculative engine wrappers with zero consumers. |
| **Downstream / examples** | Consumer's choice | Saved workspaces, product layouts/docking, themes, asset references, action palettes, keyboard shortcut maps, domain-specific services, cloud vendor adapters. | Anything requiring changes to Loop wire identities or bypassing host grant checks. |

### 1.2 Objective inclusion gates (at least one required)

A new or retained **package or crate** must satisfy **at least one** of the
following four gates, AND justify why it cannot live as a module inside an
existing package/crate of the same layer:

1. **Nominal WIT or wire-contract boundary:** Owns or directly binds a
   canonical, versioned contract in root `contracts/` (for example,
   `contracts/ui/wit/surfaces.wit`, `contracts/document-tool/wit/document.wit`,
   `contracts/host-kit-v1.json`) with identity-preserving validation.
2. **Enforced authority, budget, or disposal invariant:** Enforces a testable
   security, revocation, cancellation, memory/byte-budget, or deterministic
   disposal invariant backed by denial/lifetime tests or shared `conformance/`
   vectors.
3. **Hard host-portability or supply-chain seam:** Isolates a distinct runtime
   target (`wasm32-unknown-unknown` vs. native Wasmtime vs. browser DOM/Worker)
   or isolates a replaceable third-party dependency (such as `@polyengine/*` or
   `wry`/`tao`) so core consumers never inherit it.
4. **Proven multi-consumer reuse (≥2 independent consumers):** Actively imported
   by at least two independent consumers (outside its own tests and release
   inventory checks), OR one maintained external downstream application plus one
   first-party runtime/CLI consumer.

### 1.3 Anti-sprawl rules

- **No sub-200 LOC single-consumer packages** unless they provide a strict
  zero-dependency contract boundary (Gate 1 + Gate 3, like
  `@loop-kit/capabilities`).
- **No speculative pre-0.1 public packages** with zero runtime consumers. Keep
  experimental helpers private (`private: true`) or in `experiments/` until a
  real consumer proves the shape.
- **No vague `core`/`common`/`utils` TS packages** (preserving
  [packages/AGENTS.md](../packages/AGENTS.md)). Merging means folding a
  single-consumer adapter into its owning runtime package (for example,
  `renderer-dom` → `host-browser`), never creating an `@loop-kit/core` bag.
- **One canonical source of truth for pure logic:** When Rust (`loop-core`) and
  TypeScript both implement a pure contract (for example, capability-host
  lifecycle or semantic frame validation), behavior must be pinned by shared
  language-neutral vectors in `conformance/`. Pure CLI/meta-graph logic that
  browsers do not need runs in Rust only—do not maintain dual TS+Rust
  implementations without a browser consumer.

---

## 2. Audit of All 9 TypeScript Packages (`packages/`)

All measurements below come from `origin/main` (`7fb5747`). "Internal
consumers" excludes self-tests, `bun.lock`, `tooling/architecture-policy.json`,
`tooling/release.test.ts`, and `skills/catalog.json`.

### 2.1 Quantitative inventory

| Package | Src files / LOC | Test files / LOC | Workspace & external deps | Actual repo consumers | Canonical WIT / wire contract | Proposed verdict |
| --- | ---: | ---: | --- | --- | --- | --- |
| `@loop-kit/capabilities` | 1 / 89 | 1 / 22 | *(none)* | `@loop-kit/host`, `@loop-kit/scripting`, `conformance/runners/ts`, `examples/lifecycle-monitor`, `crates/loop-cli` templates/scaffolds, `tooling/host-kit-verification` | `WitContractSource`, nominal `id`/`version` | **Keep** |
| `@loop-kit/host` | 6 / 965 | 6 / 712 | `capabilities` | `host-browser`, `host-native`, `renderer-dom`, `crates/loop-cli/host-tools/*`, `crates/loop-cli` templates/scaffolds, `conformance/runners/ts`, `examples/lifecycle-monitor`, `tooling/host-config` | `conformance/capability-host@1.0`, `contracts/host-kit-v1.json` | **Keep (narrow) + Port `kits/resolve.ts` to Rust (staged)** |
| `@loop-kit/ui` | 5 / 809 | 2 / 191 | *(none)* | `host-browser`, `host-native`, `renderer-dom`, `component-polyengine`, `scripting`, `examples/lifecycle-monitor`, `crates/loop-cli/templates/kits/app.ts` | `contracts/ui/wit/surfaces.wit` | **Keep & trim (move 306 LOC unused helpers downstream)** |
| `@loop-kit/host-browser` | 2 / 223 | 3 / 125 | `host`, `ui` | `crates/loop-cli/src/kit_commands.rs`, `tooling/host-config/cli.test.ts`, docs/specs | `loop:kit/browser@0.1.0`, `loop:profile/browser-*` | **Keep (absorb `renderer-dom`)** |
| `@loop-kit/renderer-dom` | 1 / 153 | 1 / 20 | `host`, `ui` | `crates/loop-cli/src/kit_commands.rs` (browser scaffold only), `tooling/host-config/cli.test.ts`, `tooling/host-browser/acceptance.ts` | `loop:renderer/dom@0.1.0`, `loop:surface/semantic@0.1.0` | **Merge into `@loop-kit/host-browser`** |
| `@loop-kit/component-polyengine` | 7 / 580 | 6 / 320 | `ui`, `@polyengine/runtime@0.6.7`, `@polyengine/protocol@0.3.1` | `crates/loop-cli/host-tools/supervise.ts`, `tooling/host-browser/acceptance.ts`, `tooling/host-kit-verification/translation-tamper.ts` | `contracts/document-tool/wit/document.wit`, `conformance/semantic-document@0.1.0` | **Keep (isolated browser Wasm adapter; swappable per `#19`)** |
| `@loop-kit/workspace` | 4 / 574 | 3 / 475 | *(none)* | `crates/loop-cli/host-tools/{evaluate,development}.ts`, `tooling/{workspace,github-change-port,foreground-component-proof}.ts` (**0 browser/app consumers**) | `loop-source-v1`, `loop-build-recipe-v1`, `loop-change-v1` | **Port to Rust (staged); retain thin TS wire types only if browser authoring needs them** |
| `@loop-kit/host-native` | 1 / 201 | 3 / 93 | `host`, `ui` | `crates/loop-cli/host-tools/native.ts`, `crates/loop-cli/src/kit_commands.rs`, `tooling/host-config/fixtures/native-startup-isolated.test.ts`, `tooling/host-kit-verification/relocated-cli.ts` | u32-LE JSON native surface bridge, `loop:kit/native@0.1.0` | **Demote to optional adapter (do not expand); evaluate folding into CLI/host** |
| `@loop-kit/scripting` | 1 / 57 | 1 / 7 | `capabilities`, `ui` | **0 runtime/CLI/example consumers** (only `scripts/check-typescript-packages.ts` smoke test) | `contracts/scripting/{wit/services.wit,engine/world.wit}` | **Defer npm publication / mark private (`LK-6`, `#39`)** |

### 2.2 Per-package findings and rationale

1. **`@loop-kit/capabilities` (89 LOC) — KEEP**
   - **Gates passed:** Gate 1 (nominal contract identity), Gate 3 (zero-dependency
     leaf package usable by contract-only packages without pulling in runtime),
     Gate 4 (≥5 consumers).
   - **Why keep separate from `@loop-kit/host`:** Merging it into `host` would
     force pure contract/plugin definitions to depend on the full 965-LOC host
     runtime. At 89 LOC and zero dependencies, maintenance friction is near zero.

2. **`@loop-kit/host` (965 LOC) — KEEP (NARROWED) + STAGED RUST PORT OF `kits/resolve.ts`**
   - **Gates passed:** Gate 2 (scopes, retained/transferred/borrowed leases,
     deterministic disposal), Gate 4 (7+ consumers).
   - **Split responsibility observed:** `runtime.ts` + `contracts.ts` implement
     the TS in-process capability host (`conformance/capability-host@1.0`),
     whereas `kits/resolve.ts` (56 dense LOC) implements pure HK1 host-plan
     validation, topological ordering, and `planId` hashing—currently invoked by
     Rust `loop-cli` through a Bun subprocess (`host-tools/evaluate.ts`).
   - **Action:** Keep `createHost`, `createResourceOwner`, `toLegacyHandle`,
     `headless()`, `bootstrapHeadless`, and the typed config authoring helpers
     (`defineConfig`, `defineHostKit`, `defineHostPlugin`). Once `loop-core`
     (`LK-5`) exists, port `resolveHostPlan` / `canonicalHostJson` validation
     into `loop-core` so `loop-cli` resolves plans natively in Rust without
     duplicating plan-graph logic.

3. **`@loop-kit/ui` (809 LOC) — KEEP & TRIM (MOVE 306 LOC DOWNSTREAM)**
   - **Gates passed (core subset):** Gate 1 (`contracts/ui/wit/surfaces.wit`),
     Gate 2 (bounded frame/event validation, stale-revision/disabled-control
     rejection in `RecordingSurface`), Gate 4 (6+ consumers).
   - **Bloat found:** Direct grep confirms that two files in `packages/ui/src/`
     have **zero consumers anywhere in the repository outside their own unit
     test (`packages/ui/test/descriptors.test.ts`)**:
     - `packages/ui/src/descriptors.ts` (270 LOC): `ActionDescriptor`,
       `invokeAction`, `matchesActionShortcut`, `CollectionSource` /
       `collectionView`, `PropertyDescriptor` / `ValueReference` /
       `readReference`, `createUiController` (a generic Redux-like store).
     - `packages/ui/src/theme.ts` (36 LOC): `SemanticTokens`.
   - **Why trim:** These 306 LOC (38% of `@loop-kit/ui`) are product-shell and
     editor-toolkit abstractions—explicitly non-kernel responsibilities under
     both `ARCHITECTURE.md` and `VISION.md`. Keep `IconRef` / `validateIconRef`
     only if `nodes.ts` (`UiNode.icon`) retains it; move the rest downstream
     before npm publication.

4. **`@loop-kit/host-browser` (223 LOC) — KEEP (ABSORB `renderer-dom`)**
   - **Gates passed:** Gate 2 (fresh per-launch host/scope, registration receipt
     verification, WebGPU device/buffer/canvas lifetime in `gpu.ts`), Gate 3
     (browser platform seam).
   - **Role:** Core half of TypeScript's settled browser host/platform adapter.

5. **`@loop-kit/renderer-dom` (153 LOC) — MERGE INTO `@loop-kit/host-browser`**
   - **Gates failed:** Fails anti-sprawl rule (153 LOC, 1 file, 20 LOC test,
     identical dependencies `[@loop-kit/host, @loop-kit/ui]` to
     `@loop-kit/host-browser`, hardcoded `targets: ["browser"]`, zero
     independent consumers outside browser host kits).
   - **Migration impact (pre-npm):** Export `semanticDom`, `createDomSurface`,
     `validateDomFrame`, `setup` (or `setupSemanticDom`), and `DomSurface` /
     `SemanticDomPorts` directly from `@loop-kit/host-browser`. Update
     `crates/loop-cli/src/kit_commands.rs` (browser scaffold drops one package
     dep), `tooling/architecture-policy.json`, `tooling/release.test.ts`, and
     docs. Keep `semanticDom` as an explicit plugin registration inside
     `host-browser` so non-DOM browser apps (e.g., pure WebGPU canvas) still opt
     in explicitly rather than getting implicit DOM side effects.

6. **`@loop-kit/component-polyengine` (580 LOC) — KEEP (ISOLATED, SWAPPABLE BROWSER ADAPTER)**
   - **Gates passed:** Gate 1 (`contracts/document-tool/wit/document.wit`,
     `conformance/semantic-document@0.1.0`), Gate 2 (dedicated worker
     termination, pin verification, import denial, CAS revision checks), Gate 3
     (isolates `@polyengine/runtime@0.6.7` + `@polyengine/protocol@0.3.1`).
   - **Maintenance risk (`#19`):** Pins external Polyengine packages that lack a
     public pre-lift canonical allocation hook. Must remain isolated from core
     packages and replaceable if Loop switches browser Wasm execution engines.
   - **Secondary cleanup note:** `documents.ts` (`createDocumentOwner`) is a
     `document-tool` profile owner rather than a generic worker engine
     primitive; keep it here for now (it is actively tested by `LK-48` oracles
     and `LK-11` Chrome parity), and separate profile owners from the worker
     engine if a second browser Component profile lands.

7. **`@loop-kit/workspace` (574 LOC) — PORT TO RUST (STAGED)**
   - **Audit finding:** Zero browser apps and zero external TS apps import
     `@loop-kit/workspace`. Every consumer (`crates/loop-cli/host-tools/*`,
     `tooling/workspace.ts`, `tooling/github-change-port.ts`,
     `tooling/foreground-component-proof.ts`) is CLI or repo tooling.
   - **Rust-first alignment (`VISION.md`):** Append-only source snapshots,
     derived workspaces, pinned build recipes, and the programmable
     change/rollout engine are core **Rust-first** micro-kernel/meta-graph
     responsibilities. Keeping their only implementation in TS forces `loop-cli`
     to spawn Bun (`host-tools/evaluate.ts`, `host-tools/development.ts`) just
     to hash snapshots and drive foreground promotions.
   - **Staged plan:** Keep `@loop-kit/workspace` working today; port
     `SourceSnapshot`, `BuildRecipe`, `ChangeRequest`, and the foreground
     generation state machine into `loop-core` (or a dedicated Rust
     `loop-workspace` crate) with shared JSON vectors in `conformance/`. Once
     `loop-cli` uses the Rust implementation natively, either retire the TS
     package (if no browser editor consumes it) or narrow it to pure wire-type
     definitions.

8. **`@loop-kit/host-native` (201 LOC) — DEMOTE TO OPTIONAL ADAPTER (EVALUATE FOLDING)**
   - **Audit finding:** `packages/host-native/src/index.ts` is not a native
     runtime; it is a 201-LOC TS client for the u32-LE JSON stdin/stdout bridge
     to Rust `NativeSurface` (`crates/loop-host/src/native_kit/surface.rs`),
     plus the 7-line `native()` kit config helper.
   - **Rust-first alignment:** Native desktop/Wasmtime hosts belong in Rust
     (`loop-host-native`), not TypeScript. The only reason `host-native` exists
     in TS is the `loop:profile/native-ts` profile (trusted Bun app driving a
     Rust Wry window).
   - **Options for owner review:**
     - *Option A (Recommended):* Keep `packages/host-native` private/optional
       (non-core), clearly scoped as the `native-ts` Bun-to-Rust bridge, and
       forbid adding native OS/Wasmtime features to it.
     - *Option B:* Move `connectNativeSurface` / `encodeNativeFrame` into
       `crates/loop-cli/host-tools/native.ts` (its only production caller) and
       export the 7-line `native()` config helper from `@loop-kit/host`,
       retiring the standalone `@loop-kit/host-native` package.

9. **`@loop-kit/scripting` (57 LOC) — DEFER NPM PUBLICATION / MARK PRIVATE (`LK-6`, `#39`)**
   - **Gates failed:** 57 LOC, 7 LOC test, **zero** runtime, CLI, example, or
     downstream consumers in the repo. Its WIT inputs already live canonically
     in `contracts/scripting/`.
   - **Action (connects to `LK-6` / `#39`):** Do not delete in this slice, and
     do **not** publish `@loop-kit/scripting` to npm as a 57-LOC standalone
     package. Mark `private: true` (or defer publication) until a maintained
     guest consumer proves whether `createGuestSdk` belongs in a dedicated
     guest-SDK package or alongside `@loop-kit/ui` guest bindings.

---

## 3. Audit of All Rust Crates (`crates/`)

### 3.1 Quantitative inventory

| Crate | Src files / LOC | Integration tests LOC | Heavy / platform deps | Current responsibilities | Proposed verdict |
| --- | ---: | ---: | --- | --- | --- |
| `crates/loop-host` | 9 `.rs` / 2,986 (+2 `.html` / 30) | 1 / 332 (`semantic_document.rs`) | `wasmtime = 48.0.0`, `wasmtime-wasi = 48.0.0`, `tokio`, optional Windows `wry = 0.56.1` + `tao = 0.37.0` | Mixes pure policy/validation (`document_runtime/policy.rs`, `native_kit/surface.rs`, `Rights`/`Grant`) with Wasmtime embedding, Tokio `Notify`, legacy `application.wit`, and Windows Wry/Tao WebView windows. | **Split (`LK-5`) into `loop-core` (pure, `wasm32`-clean) + `loop-host-native` (Wasmtime/Tokio/Wry)** |
| `crates/loop-cli` | 8 `.rs` / 3,275 (+ `host-tools/*.ts`, `templates/`, `assets/`) | 1 / 128 | `loop-host` (`desktop`), `wasmtime = 48.0.0` *(duplicate!)*, `clap`, `tokio`, `minijinja`, `dialoguer`, `ctrlc` | CLI UX, legacy Rust component scaffolding (`dev.rs`), host-kit orchestration (`kit_commands.rs` + Bun `host-tools`), import-free CLI Wasm plugins (`plugin.rs`), Windows upgrade/uninstall (`manage.rs`). | **Keep as CLI binary; remove duplicate `wasmtime` dep by routing `plugin.rs` through `loop-host-native`; progressively replace Bun `host-tools` with `loop-core`** |

### 3.2 Module-level split map for `crates/loop-host` (`LK-5`)

Direct inspection of `crates/loop-host/src/` shows clean extraction seams with
two small coupling points (`tokio::sync::Notify` and `wasmtime::component`
derives) that must be decoupled during `LK-5`:

| Current file (LOC) | Pure portable logic → `loop-core` (`wasm32`-clean) | Native I/O / runtime logic → `loop-host-native` |
| --- | --- | --- |
| `lib.rs` (346) | `Rights`, `NoteError`, pure grant-state transitions (or superseded by generic OCap grant/scope state machine) | `Runtime`, Wasmtime `bindgen!` for `application.wit`, `Engine`/`Store`/`Linker`/`WasiCtx`, `StoreLimits` |
| `desktop.rs` (142) + `desktop.html` (27) | *(none)* | Windows `wry`/`tao` desktop feature for legacy `application.wit` |
| `document_runtime/policy.rs` (295) | `DocumentStorage` trait, `MemoryDocument`, `DocumentRights`, `DocumentOwner`, `DocumentGrant`, `Snapshot`, `Failure`, CAS revision & byte-budget checks (without `wasmtime::component::*` derives) | `Cancellation` (`tokio::sync::Notify`) and Wasmtime `ComponentType`/`Lift`/`Lower` wrapper conversions |
| `document_runtime/mod.rs` (528) | Constants (`SOURCE_BYTE_BUDGET`, `HOSTCALL_BYTE_BUDGET`, interface IDs), `Profile` enum | Wasmtime 48 async component instantiation, `ResourceTable`, `SurfacePort` async adapter, pre-lift budget checks |
| `document_runtime/conformance.rs` (649) + `tests.rs` (238) | Pure policy unit tests + future Rust runner for `conformance/capability-host@1.0/vectors.json` | Wasmtime integration & denial/cancellation conformance tests |
| `native_kit/surface.rs` (423) | Strict duplicate-key-rejecting JSON `decode`, bounded semantic UI frame/event validator (`contracts/ui/wit/surfaces.wit`) | `NativeSurface` async event queue (`tokio::sync::Notify`) |
| `native_kit/mod.rs` (36) + `desktop.rs` (329) | *(none)* | `NativeOptions`, `SurfaceOptions`, Windows `wry`/`tao` WebView runner (`run_component`, `run_surface`) |

### 3.3 `crates/loop-cli` hygiene findings

1. **Duplicate Wasmtime dependency:** `crates/loop-cli/Cargo.toml` depends
   directly on `wasmtime = "=48.0.0"` solely for `crates/loop-cli/src/plugin.rs`
   (244 LOC, import-free `invoke-v1` CLI plugins). Moving the pure-component
   executor helper into `loop-host-native` keeps all Wasmtime `Engine`/`Config`/
   `StoreLimits` hardening in one audited crate.
2. **Bun `host-tools/` coupling:** `kit_commands.rs` and `config_process.rs`
   shell out to Bun (`crates/loop-cli/host-tools/{evaluate,development,supervise,native}.ts`)
   to run `@loop-kit/host` (`resolveHostPlan`) and `@loop-kit/workspace`
   (`createSourceSnapshot`, `createForegroundDevelopment`). Porting those pure
   contracts into `loop-core` lets `loop-cli` validate snapshots, recipes, and
   plans natively without spawning Bun for non-TS projects.

---

## 4. Target Minimal Layout (Before vs. After Approved Cuts)

### Current surface (11 artifacts: 9 TS packages + 2 Rust crates)

- **TS (`packages/`):** `capabilities`, `host`, `ui`, `scripting`, `workspace`,
  `host-browser`, `renderer-dom`, `host-native`, `component-polyengine`
- **Rust (`crates/`):** `loop-host`, `loop-cli`

### Target surface after staged cuts (7–8 artifacts: 4–5 TS packages + 3 Rust crates)

- **Rust (`crates/`) — core micro-kernel & native/CLI:**
  1. `loop-core`: pure `wasm32-unknown-unknown`-clean kernel (identities,
     OCap scopes/leases/grants, semantic UI frame/event validation, document
     CAS policy, HK1 plan resolver, workspace snapshots/recipes/change requests).
  2. `loop-host-native` (with optional `desktop` feature + thin `loop-host`
     compat re-export if needed): Wasmtime 48/WASI embedding, Tokio
     cancellation, import-free Component plugin runner, Wry/Tao desktop, future
     `polymorph:iroh` + CapTP transport.
  3. `loop-cli`: `loop` CLI binary (thin orchestration over `loop-core` +
     `loop-host-native`, no direct `wasmtime` dep).
- **TypeScript (`packages/`) — browser host adapter + JS/TS guest/app SDK:**
  1. `@loop-kit/capabilities`: zero-dep nominal capability identities (89 LOC).
  2. `@loop-kit/host`: TS in-process capability host, scopes/leases, `headless()`,
     and typed config DSL (`defineConfig`, `defineHostKit`, `defineHostPlugin`).
  3. `@loop-kit/ui`: trimmed semantic UI surface/frame/event contract (~500 LOC,
     aligned with `contracts/ui/wit/surfaces.wit`).
  4. `@loop-kit/host-browser`: browser host bootstrap, WebGPU session ownership,
     and absorbed `semanticDom` / `createDomSurface` renderer (~375 LOC).
  5. `@loop-kit/component-polyengine`: isolated, swappable browser Web Worker
     Wasm Component adapter (`#19`).
  - *(Optional/private until resolved)*: `@loop-kit/host-native` (optional
    `native-ts` Bun bridge, or folded into CLI host-tools) and
    `@loop-kit/scripting` (private/deferred per `LK-6` / `#39`).
  - *(Retired from TS once Rust port completes)*: `@loop-kit/workspace` (or
    narrowed to wire types only if a browser editor requires it).

---

## 5. Staged Migration Plan (Zero Destructive Cuts Without Sign-Off)

| Stage | Scope | Compatibility & risk | Verification gate |
| --- | --- | --- | --- |
| **Stage 0 (this doc)** | Owner review of inclusion criteria, open decisions (§6), and follow-up cards. | Zero code changes; read-only audit. | `bun run docs:check`, `bun run knowledge links` |
| **Stage 1: Pre-npm TS cleanup** | (a) Merge `@loop-kit/renderer-dom` → `@loop-kit/host-browser`; (b) trim zero-consumer helpers from `@loop-kit/ui` (`descriptors.ts` non-icon exports, `theme.ts`); (c) mark `@loop-kit/scripting` `private: true` per `LK-6`/`#39`. | Zero external npm breakage (nothing published yet). Updates `tooling/architecture-policy.json`, `crates/loop-cli` scaffolds, `tooling/release.test.ts`, and `skills/catalog.json` + regenerated `crates/loop-cli/assets/skills.mjs`. | `bun run verify`, `bun run conformance`, `cargo test --locked` |
| **Stage 2: Rust core split (`LK-5`)** | Extract pure `loop-core` (`wasm32-unknown-unknown`-clean) and `loop-host-native` from `crates/loop-host`; move `loop-cli/src/plugin.rs` Wasmtime runner into `loop-host-native`; wire `conformance/capability-host@1.0/vectors.json` to Rust. | Preserve all wire/WIT identities and Windows installer/CLI smoke behavior. | `cargo check --locked -p loop-core --target wasm32-unknown-unknown`, `cargo test --locked`, `cargo clippy --workspace --all-targets -- -D warnings`, `scripts/test-cli.ps1` |
| **Stage 3: Port CLI/workspace pure logic to Rust** | Port `SourceSnapshot`, `BuildRecipe`, `ChangeRequest`, foreground state machine, and HK1 `resolveHostPlan` into `loop-core` with shared `conformance/` JSON vectors; switch `loop-cli` off Bun for pure validation/planning. | Keep TS `@loop-kit/workspace` working until Rust parity vectors pass; retire or narrow TS copy afterward. | Shared TS+Rust `conformance/` vectors + `bun run verify` + `cargo test --locked` |
| **Stage 4: Engine & guest SDK convergence** | Resolve Polyengine supply-chain & pre-lift budget gap (`#19`) behind the isolated browser-component seam; revisit `@loop-kit/scripting` once a real JS/TS Wasm guest consumer exists (`LK-6`). | Isolated to browser worker adapter and guest SDK. | Chrome semantic-document parity (`bun tooling/host-browser/acceptance.ts --semantic-parity`) |

---

## 6. Open Owner Decisions & Proposed Follow-Up Cards

Before any destructive cut or file move, please confirm these four concrete
choices (replying "approve all recommendations" is sufficient):

1. **Merge `@loop-kit/renderer-dom` into `@loop-kit/host-browser`?**
   - *Recommendation:* **Yes.** Same deps, browser-only target, 153 LOC, zero
     independent consumers, and nothing is published to npm yet.
2. **Trim zero-consumer helpers (`ActionDescriptor`, `matchesActionShortcut`,
   `collectionView`, `PropertyDescriptor`, `createUiController`,
   `SemanticTokens`) from `@loop-kit/ui`?**
   - *Recommendation:* **Yes** (retaining `IconRef` / `validateIconRef` if
     `UiNode.icon` stays in the surface schema). Re-extract only if ≥2
     downstream apps prove a shared contract.
3. **What should happen to `@loop-kit/host-native` (201 LOC)?**
   - *Recommendation:* **Option A** (keep as an optional, non-core `native-ts`
     bridge adapter without expanding it) for now, or **Option B** (fold
     `connectNativeSurface` into `crates/loop-cli/host-tools/native.ts` and
     `native()` into `@loop-kit/host`) if you want an even leaner 5-package TS
     workspace immediately.
4. **Mark `@loop-kit/scripting` `private: true` (defer npm publication) and
   stage `@loop-kit/workspace` for Rust port into `loop-core`?**
   - *Recommendation:* **Yes** to both.

### Proposed follow-up cards (to file after owner sign-off)

- **Follow-up 1 (Stage 1a):** Merge `@loop-kit/renderer-dom` into
  `@loop-kit/host-browser` and update `tooling/architecture-policy.json`, CLI
  browser scaffolds, and docs.
- **Follow-up 2 (Stage 1b):** Trim zero-consumer editor/shell/theme helpers from
  `@loop-kit/ui` and update `packages/ui/README.md` + tests.
- **Follow-up 3 (Stage 1c, links `LK-6` / `#39`):** Mark `@loop-kit/scripting`
  `private: true` pending a maintained guest consumer.
- **Follow-up 4 (Stage 2, extends `LK-5`):** Split `crates/loop-host` into pure
  `loop-core` (`wasm32`-clean) + `loop-host-native`, move `loop-cli/src/plugin.rs`
  Wasmtime execution into `loop-host-native`, and run
  `conformance/capability-host@1.0/vectors.json` in Rust.
- **Follow-up 5 (Stage 3):** Port `workspace` snapshots/recipes/change-requests
  and HK1 `resolveHostPlan` to `loop-core` with shared `conformance/` vectors
  and switch `loop-cli` off Bun for pure planning.

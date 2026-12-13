# Loop Vision and North Star

> **Status:** Directional architecture and product intent. This document explains
> the full system Loop is growing toward—why it spans a minimal Rust-first
> capability micro-kernel, a composable meta-graph with derived workspace views,
> a programmable change/rollout engine, Loop Cloud, and a self-hosted Loop
> Harness. It is **not** a claim of current support—check
> [architecture](ARCHITECTURE.md), [support](docs/public/support.md) and
> [specifications](specs/README.md) for what is implemented or formally
> specified today.

## When to read and how to maintain this document

Routine bounded edits, bug fixes and mechanical maintenance can skip this file.
Read it before designing new WIT contracts, capability boundaries, package/crate
cuts, runtime or execution-environment primitives, verification tooling,
cloud/registry schemas, or multi-repo and agent-harness features.

**Governance rule for agents:** Trust the ambitious scope in this document—do
not shrink or second-guess the long-term north star. Contain complexity by
keeping day-to-day implementation slices strictly practical, modular, minimal
and verified. Whenever a collaborative session settles a new vision pillar or
direction change, update the relevant section here and append a brief dated
entry to the [Vision changelog](#vision-changelog) below.

## Core thesis: distributed micro-kernel, composable meta-graph, and programmable change

Loop is best understood as a **distributed micro-kernel OS paired with a
composable software graph**, organized conceptually across four layers in one
ecosystem (`loop-core`, `loop-kit`, `loop-cloud`, `loop-harness`—conceptual
layers today, not a mandate for premature package renames):

1. **Minimal Rust-first capability micro-kernel:** Keep the trusted core small,
   sharp and relentlessly verified. Core kernel, capability/OCap machinery,
   meta-graph and CLI logic lean **Rust-first** (standing on the Rust Wasmtime,
   Bytecode Alliance and `iroh` ecosystem), while **TypeScript** remains
   first-class as a supported guest/application language SDK and as the browser
   host/platform adapter where JS/TS is required. Application, tool and agent
   logic talks exclusively to typed WIT contracts and explicit object-capabilities
   (`own<T>` / `borrow<T>`) with bounded lifetimes and deterministic disposal—never
   ambient filesystem, network or credential authority.
2. **Sharp boundary between Host Kits and Guest Components:**
   - **Host Kits / Host Providers** are trusted host-language code (e.g., Rust or
     TypeScript in the host, sourced from npm, crates.io or Loop Registry) that
     defines and enforces what real authority a host grants.
   - **Guest / Wasm Component Providers** are sandboxed Wasm Components
     fulfilling WIT interfaces—low-trust, cheap to isolate, and eligible for
     policy-governed live hot-swapping.
   - Configuring and assembling hosts is its own first-class **Host Kit**
     discipline. For binary toolchains and language/package plugins, Loop
     draws patterns from open-source ecosystems such as **Moonrepo** and
     **Dagger** while grounding its own plugin model in **Wasm Components and
     the Loop registry/marketplace**—allowing multiple toolchain plugins to run
     together behind one abstract capability contract. Crucially, the `loop` CLI
     ships a **`proto` toolchain plugin** (which also bridges `asdf`,
     immediately unlocking 1,000+ tools) by default, starting with trusted
     host-machine execution + explicit checksums/approvals and expanding to
     optional microVM/container/remote OCap execution. Build, dependency and
     orchestration logic is authored in **supported real languages (compiled to
     Wasm Components)** rather than a bespoke DSL like Starlark or sprawling YAML.
3. **Pluggable Primary Truth Store + Bidirectional Sync/View Integrations (Bit-inspired):**
   Loop's append-only **Source of Truth** is primary (a pluggable storage/truth
   contract over projects, components, WIT contracts, versions, forks, issues,
   presence metadata and receipts), rather than treating Git as the native data
   model. **Git, GitHub, blob-storage backups and external registries are
   programmable integrations and views** (supporting bidirectional sync,
   ingress and egress via apps and automations under configurable conflict
   policy—just as a local filesystem is a view, so is a GitHub repo). A
   workspace is a **portable, programmable runtime and graph entity**, not a
   static pile of files: filesystem trees are derived payload views supporting
   **partial workspace clones**—so an end user can run a Loop app without
   downloading 99% of its source, check out and modify a single component
   locally or inside an embedded browser/native workbench, fork it, and either
   propose changes upstream or keep their own variant.
4. **Antifragile, "alive" software lifecycle & embeddable marketplace:**
   Loop aims for an **antifragile**, transparent development lifecycle rather
   than static, fragile repos: live presence/claiming metadata above the
   codebase (who—human or agent—is editing/claiming what), optional
   programmable multiplayer & CRDT editing plugins (e.g., Yjs/Loro or
   streamlined manual merge), real-time codegen daemons, and an **embeddable
   shared component/widget/plugin marketplace** that any Loop app can drop in
   so multiple products share features effortlessly.
5. **Agent-native & local-model-friendly design:**
   Low cognitive load, clean modularity, multi-level cached official AI
   summaries (TextFold-style detail folding, prompt-injection-resistant,
   crowdsourced/cached on Loop Cloud), and deep support for squeezing high
   quality out of local models (such as Qwen-class models via RustingStrata /
   llama.cpp, LoRAs, and zero-token-cost context prefill steering).
4. **Programmable, deterministic change, conflict and live-rollout engine:**
   Nothing updates silently or magically when an upstream contract or component
   changes. All ingress, conflict resolution, migration and rollout behavior
   flows through one **programmable, deterministic change engine** where orgs
   and projects attach **sandboxed policy and migration functions** (Wasm
   Components). Stateless Wasm Components with unchanged contracts may hot-swap
   live in milliseconds (even without refreshing a browser page) when policy and
   checks pass; stateful or contract-changing updates require **coded,
   verifiable migrations**, configurable rollout pacing (milliseconds to days)
   and explicit human gates.
5. **True self-hosting ("closing the loop"):** Loop is built to eventually
   host, build, verify and orchestrate *itself* inside Loop workspaces, Loop
   Cloud and Loop Harness—usurping temporary external harnesses (such as
   DeepSeek Harness and the `dsh-taskboard` stepping-stone fork) over time.
   Unattended 24/7 agent loops start pragmatically on the owner's **local home
   machine** first and graduate to cloud VMs as Loop Harness matures.
6. **Stand on the shoulders of giants:** Ambitious scope does not mean building
   everything from scratch. Reuse proven foundations wherever they fit—Wasmtime,
   Bytecode Alliance Component Model tooling, wasmCloud (`wash`), Moonrepo /
   Dagger toolchain plugin patterns, PostgreSQL, Better Auth, established cloud
   IaC (Terraform, Pulumi, Nitric, Alchemy/Effect) and battle-tested
   verification suites—focusing Loop's own code on the minimal capability seams,
   meta-graph, change engine and orchestration glue.

## Four-layer target stack (directional)

### 0. High-performance Application Framework, Game Engine & Multi-Renderer SDK

Alongside the core micro-kernel and cloud/harness platform, Loop's **Application
Framework & SDK** is a first-class pillar—designed for low cognitive load,
high performance, multithreading, deep profiling, fast agent iteration and
verifiability across **browser DOM, native desktop, TUI, and GPU/game
renderers**. Application and game/simulation workloads share ~85% of the same
UI, input, state-machine, reactivity/incremental-dataflow and capability
substrate, with domain-specific simulation/physics capabilities (including
explicit determinism contracts/traits) layered cleanly on top. The `loop` CLI
itself aims to be a Vite+-style runtime/package-manager-agnostic multitool with
an `npx`-style registry executor (`loop ez`) and portable command-palette/TUI
capabilities.

A visitor should be able to change the official site itself. Pick the page
background, inspect the Component that draws it, fork it in the Playground,
then preview the result on the live page. Keep the change across visits or
restore the original in one step. A floating widget gets a bounded surface;
a site-wide theme changes approved tokens. Neither controls the surrounding
page or the recovery UI. Ship the same Loop UI panels in a second host and
let the installed CLI reopen the workspace without a Loop source checkout.

Manual editing comes first. A visitor can bring a model key to an optional
agent through a trusted credential broker. A replaceable API adapter may be
a Component that receives a narrow request capability, never the key. Show
exactly what leaves the workspace for inference or a remote Rust build, who
will run it and the cost limit. Review a proposed diff before applying it;
verify the build receipt against the selected snapshot before preview.

### 1. Minimal runtime and distributed OCap substrate

Today Loop focuses on local leases, scopes, explicit provider grants,
revocation and deterministic disposal across browser and native hosts (see
[architecture](ARCHITECTURE.md) and [runtime reference](docs/reference/runtime.md)).

Directionally, that same object-capability model extends across machine and
network boundaries:

- **Rust-first micro-kernel discipline:** Audit and prune the package/crate
  surface so core stays lean in Rust while TypeScript focuses on browser host
  adapters and JS/TS language ergonomics; move product-specific code downstream.
- **Local attenuation and checkpoints:** Narrowed capability handles, named
  provider substitution and versioned draft/promotion lifecycles so guests and
  agents can preview work safely without mutating live authority.
- **Distributed capability-RPC over `polymorph:iroh/endpoint`:** Pairing
  cryptographic node identity and peer-to-peer/relay QUIC transport with a
  WIT-first capability-RPC state machine (borrowing Cap'n Proto Level 3 / CapTP
  mechanics: promise pipelining, four-table import/export GC, embargoes and
  zero-trust third-party handoffs).
- **Consequence:** Any machine—a browser client, a desktop app, a developer's
  home box or a hosted backend—can act as a zero-trust capability host exporting
  narrow, revocable interfaces to authorized callers anywhere.

### 2. Unified execution environments and portable cloud infrastructure

Loop plans capabilities for describing, leasing and driving heterogeneous
**execution environments** anywhere:

- **Fast Wasm Component execution** (multiple runtime profiles tuned to distinct
  WIT worlds, isolation budgets and cold-start requirements).
- **MicroVMs, containers and remote host sandboxes** across home machines,
  local VMs and cloud infrastructure—supporting CI/CD task runners, isolated
  build executors, long-running services and autonomous coding agents.
- **Pragmatic, self-hostable cloud infrastructure today:** Stand up Loop Cloud
  on proven backend foundations (PostgreSQL, Better Auth, S3/OCI-compatible
  blob storage) deployed with portable IaC (evaluating Terraform, Pulumi,
  Nitric, or Alchemy/Effect) so anyone can clone and self-host on their
  preferred cloud. Loop is *not* building a general IaC replacement from scratch
  right now; migrating Loop Cloud's own backend onto Loop capabilities happens
  later, once Loop's official provider ecosystem earns it. SQLite and local CAS
  suit single-node self-hosting. Managed deployments must use their configured
  shared backends and fail closed if unavailable. Prove fresh-instance recovery
  of metadata and artifacts, and fence stale workers before enabling replicas.
- **Deferred optimization—local cloud simulation:** Emulated or staging cloud
  topologies (for agent-driven cost/latency/scale optimization without real
  cloud spend) remain a valuable later-stage capability, explicitly deferred
  until core cloud deployment and staging receipts exist.

Existing cloud build proposals live in [specs/cloud-build.md](specs/cloud-build.md);
broader execution-environment contracts enter `specs/` as bounded RFCs with
explicit isolation, cancellation and cost/quota evidence.

### 3. Loop Cloud: pluggable truth store, meta-graph, and derived workspaces

**Loop Cloud** is the hosted and self-hostable platform for accounts, private
projects, storage and execution. The **Registry** records releases and their
lineage: source revisions, contracts, artifact digests, provenance and forks.
The **Marketplace** is a portable way to search those records, compare
providers and preview a change. The **Playground** edits a workspace. Each
surface should show the same pinned release and the same proposed changes.

For example, one physics contract might offer a Wasm Component, a Rust crate
and a browser npm package. The Registry can point to an external package
without republishing it. The workspace engine should produce a reviewable
plan for a specific host: exact dependencies, lockfile and binding changes,
requested grants, rebuilds and a way back. A listing cannot run an installer.
Trusted host code needs separate approval before build or execution; a guest
still needs explicit imports. Reverting a binding cannot undo external effects.

Use this path for Loop's own development. Start with a Git-backed project,
fork a revision in Cloud, build it, review it locally and send a change back
to GitHub. Preserve identity and history through export and restore before
asking anyone to rely on a managed store alone. The **Loop meta-graph** builds
on [identity and distribution](docs/reference/identity-and-distribution.md):

- **Tenant-isolated identity and least-privilege integrations:** Multi-org
  authentication, scoped GitHub App installations, signed webhooks,
  blob-storage backups, content-addressed artifacts, provenance receipts and
  self-hostable export/import boundaries.
- **Pluggable truth contract vs. sync/ingress integrations:** Keep the primary
  append-only source-of-truth contract clean and pluggable; treat GitHub,
  external registries and storage backups as declarative sync/ingress adapters.
- **Derived workspace views and component/provider composition:** Materialize
  filesystem workspace snapshots on demand, share ~80% of code across apps via
  Bit-style composed components and explicit Host Kit / Guest Component
  providers, and reconcile edits back via append-only change logs.
- **Semantic contract intelligence:** Automatically maintained official AI
  summaries at multiple levels of detail (brief, contract surface, deep
  implementation), semantic search for similar contracts, and adapter-path
  discovery traversing one to two composition hops to bridge compatible
  interfaces.

### 4. Loop Harness: 24/7 multi-repo agentic engineering, verification and live rollouts

Built directly on Loop and Loop Cloud, **Loop Harness** is the intended product
family for asynchronous, high-reliability autonomous and human-in-the-loop
software development—letting humans work at the knowledge, design, feedback,
issues and metrics layer rather than writing giant interactive prompts:

- **Event-driven automations across repositories:** Agents and deterministic CI
  runners triggered automatically by dependency updates, contract changes, build
  failures, scheduled GTD/hygiene reviews, security audits or cross-project
  requests—starting on a local home machine and scaling to cloud VMs.
- **A work surface across machines:** Resume the same workspace and run history
  from another authorized host. Make presence, ownership and offline conflicts
  visible; keep workspace data and execution permissions separate.
- **Local models and opt-in compute pools:** Start with a local model provider
  and explicit resource budgets. A short-lived invite can enroll a friend's host
  only after the host owner approves. Enrollment grants no ambient repository,
  credential or shell access; hosts choose eligible workloads and can leave or
  revoke participation.
- **Cross-project dependency orchestration:** When Project B depends on a missing
  capability in Project A, the harness files a typed upstream contract request,
  chooses an explicit unblocking strategy (implementing a tracked
  mock/shim/`NotImplemented` adapter or parking Project B's task durably), and
  automatically wakes and reconciles Project B once Project A lands the feature.
- **Cheat-resistant verification and black-box WIT-boundary oracles:** Heavy
  emphasis on deterministic, hard-to-game verification—property-based,
  independent-model and mutation-calibrated oracles (`@tanstack/oracles` /
  `oracle-gaps` for TypeScript, `proptest-state-machine` + `cargo-mutants` for
  Rust, and a language-agnostic **black-box WIT-boundary oracle runner** that
  verifies any Wasm Component purely through its capability surface), plus
  premade security and architecture audits.
- **Programmable rollout policy, coded migrations and reliability scorecards:**
  Append-only run ledgers scoring reliability, merge rates, regressions and
  rework across repos, tasks and agent routes. Rollouts and auto-merges are
  strictly human-gated by default, with rich, code-defined org policies
  controlling hot-swaps, staged rollout speeds, coded migrations and approval
  gates.

## Architectural guardrails (non-negotiable)

Managing massive ambition in an agent-maintained codebase is a **complexity-containment**
problem. These guardrails keep the codebase from decaying into spaghetti:

1. **Bottom-up typed contracts:** Every new capability lands as an explicit,
   reusable contract with documented invariants, failure modes, authority checks
   and disposal semantics—never ad-hoc ambient shortcuts.
2. **Evidence before claims:** Directional items here earn support claims only
   when backed by executable specs, denial tests and reproducible receipts in
   [ENGINEERING_PLAN.md](ENGINEERING_PLAN.md) and [docs/public/support.md](docs/public/support.md).
3. **Self-hostable seams and downstream ownership:** Keep product persistence,
   org policy defaults and cloud vendor details behind explicit adapters so both
   managed Loop Cloud and self-hosted deployments share the same portable core.
4. **Close the loop incrementally and cut dead weight:** Prove small vertical
   slices on Loop itself (local harness, pinned recipes, oracle verification)
   before scaling to multi-tenant cloud, and regularly prune packages or
   abstractions that fail clear micro-kernel inclusion criteria.

## Vision changelog

- **2026-12-05:** Established initial four-layer vision covering distributed OCap
  over `polymorph:iroh` + CapTP, unified Wasm/microVM execution environments,
  Loop Cloud semantic registry, and Loop Harness.
- **2026-12-05:** Clarified core identity around a **distributed micro-kernel OS**
  and **Bit-inspired composable meta-graph with derived workspace filesystem views
  and append-only reconciliation**; documented self-hosting meaning,
  stand-on-shoulders reuse policy, multi-language/black-box WIT oracle testing,
  and vision governance rules.
- **2026-12-05 (Design Quiz Settlements):** Settled 6 core forks: (1) pluggable
  append-only primary truth store with Git/GitHub/blob storage as sync/ingress
  integrations; (2) Rust-first micro-kernel core with TypeScript focused on
  browser host adapters and JS/TS guest/app SDK; (3) sharp distinction between
  trusted Host Kit providers vs. sandboxed Guest Component providers, Moonrepo/Dagger
  toolchain plugin inspiration, and a programmable deterministic change, rollout
  and coded-migration engine; (4) `dsh-taskboard` explicitly confirmed as a
  disposable stepping stone to be usurped by Loop Harness; (5) code-defined,
  case-by-case rollout/hot-swap/migration policies with strong human gates;
  (6) home-machine-first 24/7 execution graduating to cloud VMs later.
- **2026-12-05 (Toolchains, Deep Specs & Technical Site):** Recorded Wasm-Component
  plugin model borrowing from Moonrepo/Dagger with a default `proto` (+ `asdf`,
  1,000+ tools) binary toolchain plugin in `loop` CLI; adopted dense, domain-grouped
  architectural specs in `specs/` (mapped in `specs/README.md`) while keeping
  Taskboard cards lean/actionable; planned a more technical developer-facing
  Loop Kit website showcasing both current capabilities and clearly labeled
  "Coming Soon" architectural vision.
- **2026-12-06 (Partial Workspaces, Multi-Plugin Toolchains & Code-Defined Builds):**
  Clarified that workspaces are graph entities (filesystems are derived payload
  views) supporting partial clones and an end-user-to-author continuum (edit one
  component of a running app, fork, push upstream or keep); confirmed GitHub as
  ingress-only with configurable policy; defined an abstract multi-plugin
  toolchain capability (trusted host + checksums first, optional microVM/remote
  isolation second) and code-defined builds in supported real languages (Wasm
  Components) instead of YAML or a bespoke scripting DSL.
- **2026-12-07 (Antifragile Workspace Engine, Marketplace, App/Game SDK & Local Models):**
  Clarified GitHub as a full programmable bidirectional view/integration (not
  narrowly ingress-only); added the embeddable shared component marketplace,
  antifragile live presence/multiplayer/codegen workspace daemon, Application
  Framework + Game Engine (~85% shared) & TUI/`npx`-style CLI pillar, and
  TextFold-style multi-level cached official summaries + local-model steering.
- **2026-12-10:** Clarified managed storage and replica gates, marketplace
  composition on the official site, and Loop Harness's portable work surface,
  local inference and opt-in compute pools.
- **2026-12-13:** Distinguished Cloud, Registry, Marketplace and Playground;
  connected site authoring to CLI workspaces, brokered agent access, remote
  builds and reviewable provider selection across host and guest targets.

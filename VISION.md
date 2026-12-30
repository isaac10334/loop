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
   sharp and relentlessly verified. Rust owns the kernel, native host and CLI
   adapters (Wasmtime, Bytecode Alliance and `iroh`). Put portable decisions in
   shared Components, not a second engine per client. **TypeScript** remains
   first-class as a supported guest/application language SDK and as the browser
   host/platform adapter where JS/TS is required. Application, tool and agent
   logic talks exclusively to typed WIT contracts and explicit object-capabilities
   (`own<T>` / `borrow<T>`) with bounded lifetimes and deterministic disposal—never
   ambient filesystem, network or credential authority.
   Each guest language qualifies for a particular WIT world, toolchain and
   runtime. No language has priority across worlds. Preserve existing Rust,
   TypeScript and optional MoonBit guests. A guest build does not imply that
   its compiler runs in a browser.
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
     together behind one abstract capability contract. Keep `proto` and its
     `asdf` bridge in the native executor, not the portable planner. Prove real
     acquisition and offline recovery for each advertised tool before making
     that provider a default. Start with approved native execution and expand to
     optional microVM/container/remote OCap execution. Build, dependency and
     orchestration logic is authored in **supported real languages (compiled to
     Wasm Components)** rather than a bespoke DSL like Starlark or sprawling YAML.
3. **Workspaces over independently versioned objects.** A **graph** records
   objects and their relationships. A **workspace** selects and composes them.
   A **view** projects what a person or agent needs. A **host** supplies granted
   operations. A **variant** proposes changes to selected objects and bindings.
   A directory is one view, not the boundary of a change. The
   [workspace engine](specs/derived-workspace-and-meta-graph.md) should let a
   fork take an upstream fix while retaining its own edits. Trace contract
   impact across consumers and accept related revisions together without
   merging unrelated workspaces. Loop-native history is append-only. GitHub,
   file services and custom APIs are adapters, not mandatory infrastructure.
   Start with whole objects and allow domain providers to expose finer edits.
   Let users [preview combinations](specs/workspace/variant-protocol.md) and
   set upstream update policies per target. Local predictions remain provisional
   until the accepted writer validates the combined result.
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
6. **Programmable, deterministic change, conflict and live-rollout engine:**
   Nothing updates silently or magically when an upstream contract or component
   changes. All ingress, conflict resolution, migration and rollout behavior
   flows through one **programmable, deterministic change engine** where orgs
   and projects attach **sandboxed policy and migration functions** (Wasm
   Components). Stateless Wasm Components with unchanged contracts may hot-swap
   live in milliseconds (even without refreshing a browser page) when policy and
   checks pass; stateful or contract-changing updates require **coded,
   verifiable migrations**, configurable rollout pacing (milliseconds to days)
   and explicit human gates.
7. **True self-hosting ("closing the loop"):** Loop is built to eventually
   host, build, verify and orchestrate *itself* inside Loop workspaces, Loop
   Cloud and Loop Harness—usurping temporary external harnesses (such as
   DeepSeek Harness and the `dsh-taskboard` stepping-stone fork) over time.
   Unattended 24/7 agent loops start pragmatically on the owner's **local home
   machine** first and graduate to cloud VMs as Loop Harness matures.
8. **Stand on the shoulders of giants:** Ambitious scope does not mean building
   everything from scratch. Reuse proven foundations wherever they fit—Wasmtime,
   Bytecode Alliance Component Model tooling, wasmCloud (`wash`), Moonrepo /
   Dagger toolchain plugin patterns, PostgreSQL, Better Auth, established cloud
   IaC (Terraform, Pulumi, Nitric, Alchemy/Effect) and battle-tested
   verification suites—focusing Loop's own code on the minimal capability seams,
   meta-graph, change engine and orchestration glue.

## The 0.4 development target

Open a small part of Loop Kit in a browser, change a provider and build it
without uploading source. Open the same selection in the CLI. For a Windows
build, explicitly lease a compatible personal Node. Share a variant with a
second contributor, reconcile their edits and recover the workspace on an
independent self-host. Neither opening a workspace nor publishing a package
should silently move work, disclose source or grant execution.

Use [one portable engine](specs/derived-workspace-and-meta-graph.md#one-engine-several-hosts)
across these hosts. Keep proven portable Rust algorithms behind the same
boundary. The host owns admission, I/O, credential custody and enforcement.
A host must be able to refuse the very engine it runs. Make [changing providers](specs/host-kits.md#selecting-and-changing-providers)
a normal, inspectable operation.

The Playground should let people edit offline and compare the same inputs
across [language and execution routes](specs/toolchain-and-execution-context.md#guest-languages-and-playground-routes).
Use direct browser tools for fast JavaScript and TypeScript previews and WAT
assembly. Offer an isolated x86 VM for compatible offline compilers. Show
which route produced a preview, core Wasm or a typed Component. Sending source
to a paired Node or Cloud builder requires an explicit choice and grant.
Blood remains a guest experiment with no privileged host role.

The first shared workspaces use variants, review and expiring presence. Text
co-editing belongs in an optional editor. Loop Cloud and a personal host should
both serve them. Managed compiler VMs and Fleet scheduling can follow personal
Nodes. Loop Kit builds itself first; using Harness to develop Loop Kit and
Harness is a 0.5 goal, not a condition for shipping 0.4.

## How Loop should develop itself

The previous release builds the next one. A contributor starts from a verified,
released CLI, not the binary under test. Only advance the [seed pin](scripts/cli-pin.json)
after independently verifying the published replacement. This does not make the
old CLI a runtime dependency of the new one.
The repository is the reference workspace. Task discovery, the terminal UI,
agent commands and CI should resolve the same named task to the same inspectable
plan. Run that plan with the released bootstrap and the candidate. Keep Bun,
Cargo and other pinned tools as executors and as a recovery route. A partial
workspace must build a real deliverable and reconcile an edit, not just render a
dependency graph.

Build the candidate into an isolated directory with the seed. Have the candidate
build a successor there and compare both against independent Bun/Cargo results.
Record exact inputs and observable differences, including nonreproducible bytes.
Never overwrite the running executable. If a planner or upgrade fails, return to
the verified seed and last good workspace without loading the broken extension.

A fast check must still catch a newly added failing test. Reuse pure results
only when the full input set, toolchain, target, policy and dependency outputs
match. Explain misses. Authenticate shared results separately from blob integrity.
Use independent oracles and deliberate broken implementations to check important
claims. Review one immutable release candidate, verify the bytes consumers
actually get and update examples, compatibility and recovery instructions with
that release. Publication is an effect, never a cached task result.

## Four-layer target stack (directional)

### 0. High-performance Application Framework, Game Engine & Multi-Renderer SDK

Alongside the core micro-kernel and cloud/harness platform, Loop's **Application
Framework & SDK** is a first-class pillar—designed for low cognitive load,
high performance, multithreading, deep profiling, fast agent iteration and
verifiability across **browser DOM, native desktop, TUI, and GPU/game
renderers**. Share input, state transitions and incremental updates where
real applications and simulations demonstrate the same need. Keep simulation
rules, determinism requirements and persistence with the application. The
`loop` CLI should expose the same operations through a command palette, a
terminal UI and scriptable commands across toolchains.

**Interaction profiles** let two people edit the same document with different
controls. Point at a resize handle, choose **Configure interaction here** and
try a wider grab area on a practice copy. Ask why resize won over move. Apply
the change to this object, a logical region, a pane or a family of editors.
Keep personal overrides separate from shared content. Ordinary profiles are
versioned data. A custom behavior can propose an edit but cannot grant itself
permission to apply it. The host always retains a way to reset the controls.

An author should define an operation once. A gesture can preview it; a keyboard,
accessibility action or agent can request it directly. A drag with hundreds of
samples should produce one undoable edit or none. If the document changes,
preserve the proposal for comparison rather than overwriting someone else's
work. Replay physical input to test what was clickable and accepted operations
to test what changed. Neither test replaces the other.

Reconcile paint, hit targets, accessible actions and hints from the same
revision. Explain what recomputed and why. Keep pointer capture and previews
local, persist accepted edits, and deliver bounded updates to real-time audio
and rendering. A moving playhead should not rebuild an editor or wait for a
network write. A simple button should not require a gesture state machine.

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

The first serious test of that promise is the official site and its own
Registry. The browser IDE should build the visitor's source, not hash the text
and call it a build. Capability Studio should fetch a pinned Component and run
it behind an admitted interface. Compare Rust and TypeScript guests against a
trusted host implementation in the same unchanged app. A visitor can trace an
input to a provider, see why a grant was denied, fork one live instance and
recover after a bad change. The CLI should explain the same decision as a
keyboard-accessible prompt or a stable machine-readable result. Approval,
inspection, execution and publication are different outcomes.

For a demanding renderer, keep resources on the GPU. Link typed shader
functions, run compute over changed regions and draw from the same resident
buffers. Camera motion should not resend the world. Keep program linking,
per-frame pass dependencies and build caching distinct. Test incremental
results against a full reference, measure missed frame deadlines and recover
from device loss. World rules, art and simulation content belong to the app.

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
- **Distributed capability calls:** Let a guest ask for a named service without
  embedding an IP address. The host selects an eligible provider. Iroh locates
  and authenticates a known endpoint; CapTP carries calls and references. A
  separate grant limits which operations the caller can perform. Keep the
  [native Rust iroh proof](crates/loop-captp/README.md) distinct from the
  proposed `polymorph:iroh/endpoint` Component adapter. Preserve promise
  pipelining, ordered delivery during handoff and reference cleanup across
  transports. Test each route before advertising it.
- **Placement:** A desktop or managed node could offer the same typed service.
  The operator still needs to know which machine holds its state, who can see
  the inputs, what happens when it goes offline and how to withdraw access.
  Keep ordinary HTTPS for public discovery, webhooks and downloads.

**Self-evolving software** means a running application can propose a change to
one of its own providers without granting itself new powers. A guest submits
source to a scoped builder. A separate manager can stage the result on a slot
it owns, compare effects against a checkpoint and ask the host to activate it.
Bind approval to the exact artifact, grants and current generation. At cutover,
fence preceding calls, migrate logical state, rebind resources and commit one
recoverable generation. A failed edit must not interrupt sibling instances.
Rollback creates a new generation; it cannot resurrect revoked rights.

CapTP carries references and calls, not automatic trust or durable job state.
Prove native and browser paths, direct and forced-relay routes, resource drop
and handoff during interruption. On reconnect, reauthorize before issuing new
handles. If a write might have committed, reconcile its receipt before retrying.

### 2. Unified execution environments and portable cloud infrastructure

Loop plans capabilities for describing, leasing and driving heterogeneous
**execution environments** anywhere:

- **Fast Wasm Component execution** (multiple runtime profiles tuned to distinct
  WIT worlds, isolation budgets and cold-start requirements).
- **MicroVMs, containers and remote host sandboxes** across home machines,
  local VMs and cloud infrastructure—supporting CI/CD task runners, isolated
  build executors, long-running services and autonomous coding agents.
- **Self-hostable Cloud:** Start with [Compose](deploy/docker-compose.yml)
  locally and extend the [Terraform starter](deploy/terraform/main.tf) for
  staging. Use PostgreSQL and S3-compatible blobs in managed mode; fail closed
  if unavailable. SQLite and local storage remain single-node options. Prefer
  a maintained issuer such as Better Auth. Keep Loop roles, usage accounting
  and entitlements independent of an optional billing adapter such as Polar.
  Self-hosting must not require a commercial subscription.
- **Recovery before scale:** Exercise worker loss, stale leases, partitions and
  restore locally with disposable services now. Require fencing before replicas.
  Defer broad cost and latency simulation until measured staging runs exist.

A **Loop Node** is a host that offers selected services, including bounded
execution contexts. Bundle the local Node with the CLI. Listening, remaining
resident and advertising to paired devices are separate choices. Start with
a browser workspace leasing a build on its owner's desktop. A friend's opt-in
machine or managed worker can follow. The portable plan names inputs,
toolchain, limits and expected outputs. The Node decides whether to accept it. The caller also decides which
node may see source and which results it trusts. A narrow lease is not remote
shell access. Isolate native compilers and build scripts separately from the
Component they produce. Keep deployment credentials outside the build.

Start with one independently operable server, a public read registry, private
projects, isolated workers and tested off-host recovery. A build should survive
its browser tab. Show queue age, worker heartbeat, attempts and the verified
result in the same Loop UI dashboard. Reclaim abandoned jobs without asking
the user to resubmit. Reject a late commit from the previous worker. Keep
project details private and use an independent monitor to notice when the
whole server goes away. Prove these paths before adding paid distribution.

**Loop Fleet** should
place builds, persistent Component services and multiplayer sessions across
owned, rented and consenting third-party nodes. A build can queue; a service
needs health checks and draining; an authoritative match needs measured player
latency, simulation deadlines and a recovery policy. An extra worker increases
throughput, not availability of the database. Qualify a second writer or a
standby only after testing contention, lost connectivity and recovery.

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

- **Tenant-isolated identity and least-privilege integrations:** A replaceable
  provider authenticates a person. Loop maps the verified issuer and subject to
  a stable principal and decides membership and access on each request. Neither
  email nor a browser-selected organization grants access. Keep machine tokens
  separate. Scope GitHub App installations to selected repositories and verify
  signed webhooks. Preserve blob backups, content-addressed artifacts,
  provenance receipts and portable export/import for self-hosted restores.
- **Explicit ownership:** Select the accepted writer per project or object.
  A Loop-native fork can follow an externally maintained dependency. Exchange
  proposed changes through adapters without creating two silent writers.
  Before moving Loop's own primary history to managed Cloud, restore a pinned
  workspace, artifacts and fork lineage independently of Git and the service.
- **Shared evidence:** Index reproducible fixes, compatibility results, failed
  builds and migration recipes by exact contract, revision and toolchain. A
  search result or generated summary suggests a candidate, never a grant or
  proof. Let an agent inspect provenance and rerun the check locally. Respect
  tenant visibility; never publish private source, logs or prompts by default.

The official public Registry should use the same release identities and
verification rules as a private installation or an offline bundle. Distinguish
public discovery from permission to fetch private bytes, execute code or sell a
license. Let operators meter compute, storage and transfer with visible limits,
reservations and cancellation. A subscription can buy capacity, not capabilities.
Introduce third-party sales only with publisher identity, license and update
terms, receipts, refunds, abuse handling and a viable payout process. Preserve
local operation, portability and a useful free path without a billing account.

### 4. Loop Harness: 24/7 multi-repo agentic engineering, verification and live rollouts

**Loop Harness** should first replace daily agent chat and prompting. A task
should open with its goal, relevant code, decisions, blockers and latest evidence.
A contributor should be able to question that context, correct it and resume
without rewriting the brief. Measure repeated instructions and corrections, not
just the size of the generated diff. Open a
workspace, run two conversations, inspect a tool request, review a proposed
change and resume after restart. Let an agent propose a new inspector through
the same preview, approval and rollback path as any other extension. Keep model
streaming separate from delegating a whole run to an existing agent backend.
Grow from that daily workflow toward asynchronous engineering:

- **Event-driven automations across repositories:** Agents and deterministic CI
  runners triggered automatically by dependency updates, contract changes, build
  failures, scheduled GTD/hygiene reviews, security audits or cross-project
  requests—starting on a local home machine and scaling to cloud VMs.
- **Workspace-owned work:** A host leases an attempt; closing a view detaches
  the viewer. Resume from a compatible checkpoint on another authorized host
  with fresh grants. Fence old attempts and reconcile uncertain effects before
  retrying. Show what is running, unreachable or interrupted. Neither a managed
  account nor continuous connectivity is required for local work.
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
- **2026-12-13:** Defined graph, workspace, view, host and variant; clarified
  fork updates, per-object authority, workspace-owned runs, daily Harness use,
  reusable verification evidence and recovery before Cloud adoption.
- **2026-12-13:** Selected programmable granularity, target-specific upstream
  policies and composition previews with separate authoritative validation.
- **2026-12-19:** Made the repository, public Registry and editable site the
  reference consumers. Connected scoped runtime compilation, recoverable
  provider changes, resident GPU rendering and remote execution across Loop
  Nodes. Distinguished worker capacity, service availability and commerce.
- **2026-12-20:** Added personal interaction profiles, shared operations and
  independent input and command replay. Separated endpoint routing from
  authority and made durable, observable compilation a priority before sales.
- **2026-12-25:** Selected MoonBit for new guests by qualified WIT world,
  retaining Rust for hosts and the kernel and explicit guest language choices.
- **2026-12-26:** Separated replaceable sign-in from Loop-owned authorization
  and made resuming work without repeating the brief a Harness acceptance goal.
- **2026-12-28:** Prioritized one portable workspace engine, reversible providers,
  browser builds, personal Nodes, shared variants and Kit self-build for 0.4.
  Moved Harness-led self-development to 0.5.
- **2026-12-30:** Replaced the MoonBit preference with qualification by WIT
  world and execution route. Chose multilingual offline Playground builds
  with explicit remote execution and retained Rust for the kernel and host.

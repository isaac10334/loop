# Loop Kit

[![TypeScript CI](https://github.com/isaac10334/loop/actions/workflows/typescript.yml/badge.svg)](https://github.com/isaac10334/loop/actions/workflows/typescript.yml)
[![Knowledge Checks](https://github.com/isaac10334/loop/actions/workflows/knowledge.yml/badge.svg)](https://github.com/isaac10334/loop/actions/workflows/knowledge.yml)
[![Status: Pre-alpha](https://img.shields.io/badge/status-pre--alpha-d97706)](docs/public/support.md)
[![License: MIT OR Apache-2.0](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-2563eb)](LICENSE-MIT)
[![Docs](https://img.shields.io/badge/docs-reference-0f766e)](https://isaac10334.github.io/loop/docs/)
[![Discord](https://img.shields.io/badge/Discord-Join%20community-5865F2?logo=discord&logoColor=white)](https://discord.gg/pbrqMSXbWM)

**Loop Kit lets you swap parts of a game, app or tool without rewriting the code that uses them.** A game can read live input during play and a recorded trace during a test. Both providers implement the same typed contract. The host chooses the provider, controls what it can access and releases its resources when the session ends.

[Try a live edit](https://isaac10334.github.io/loop/#workspace) · [Run locally](#run-a-local-service) · [Use the TypeScript SDK](#a-quick-look-at-the-api) · [Check host support](docs/public/support.md)

## Get started

### Open the shutter

In the [browser workspace](https://isaac10334.github.io/loop/#workspace), change how much of the moth print appears with each click. You need no install or account.

1. Choose **Acquire** to load the bundled layout provider, then **Configure 20 px** and **Bind**.
2. Choose **Authorize**. Review the permission to supply the step for this session, accept it and choose **Activate**.
3. Choose **Expand +20 px**. The preview grows from **100 px to 120 px**. Choose **Revoke** to disable expansion, then **Undo expansion** to return to 100 px.

**Reset workspace** clears the binding and history so you can try 10 px. The edit stays in this tab. Reloading requires fresh permission.

### Run a local service

The public CLI is [v0.3.0 for Windows x64](https://github.com/isaac10334/loop/releases/tag/v0.3.0). The [0.4.0 candidate](#trying-it-from-source) is a source build. This example starts a new project with the public CLI and [Bun](https://bun.sh/) 1.3.14.

[Read the PowerShell installer](https://isaac10334.github.io/loop/install.ps1) first. The command below downloads and immediately runs it as your user. It installs the latest GitHub release, updates your user PATH and sets up Rust. To pin v0.3.0, [save the script](docs/public/installation.md#save-and-review-the-installer) or [verify the portable ZIP](docs/public/installation.md#portable-zip).

```powershell
powershell -c "irm https://isaac10334.github.io/loop/install.ps1 | iex"
```

Open a **new terminal** outside any workspace. Check for `loop 0.3.0` and confirm that `loop doctor` finds Bun before creating the project.

```powershell
loop --version
loop doctor
loop create ticker --kit headless --yes
loop inspect ticker --json
```

[Review the generated files, install dependencies and run the service](docs/public/quickstart.md#run-a-headless-service). The configuration runs with your user permissions. Expect `Headless application ready` and a message every five seconds. From another terminal in the parent of `ticker`, run `loop stop service-local --root ticker --target service` to stop it.

If PowerShell can't find `loop`, try `& "$env:LOCALAPPDATA\Loop\bin\loop.exe" --version` for a managed install. If you're upgrading, keep your project pins, locks and checkpoints together. [Test on a copy and roll back](docs/public/installation.md#upgrade-or-roll-back) with the matching CLI and data.

Prefer a [Rust game](docs/public/quickstart.md#1-create-inspect-build-and-run-a-native-rust-game-host) or a [browser app](docs/public/quickstart.md#run-the-installed-browser-starter)? Both starters include a way to check the result and stop the app.

### Explore Loop Cloud

[Browse kits](https://isaac10334.github.io/loop/cloud/) and compare versions in the read-only public Registry without an account. The Cloud desk is an optional, invitation-only pilot. Use your invitation to open the desk and check your organization and project access. Neither the shutter nor the local service uploads your project.

> **Pre-alpha** · The TypeScript runtime and Rust Wasmtime host remain separate implementations. Check the [capability support matrix](docs/public/support.md) before relying on a particular bridge, renderer or guest profile.

---

## Why this exists

Most interactive tools, editors, and games end up tightly coupled to their host environment, their UI framework, and hidden global state. Swapping a storage backend, isolating an untrusted script, or running the same logic in a browser, a desktop window, and a headless test harness turns into a rewrite.

Loop Kit approaches this from a few narrow, composable primitives:

- **Typed capability contracts** (`@loop-kit/capabilities`) — stable contract identities paired with TypeScript service shapes, independent of package versions.
- **Explicit resource ownership and scopes** (`@loop-kit/host`) — capabilities are acquired as handles inside a scope; revoking a scope or disposing a host deterministically tears down everything it owns.
- **Host-controlled authority** — guests and scripts only get the bindings a host explicitly grants them. Plain metadata objects never grant authority on their own.
- **Renderer-independent UI** (`@loop-kit/ui`, `@loop-kit/host-browser`) — portable semantic surface trees and interaction events, with concrete renderers plugged in at the host layer.
- **Bounded authored execution and portable workspaces** (`@loop-kit/scripting`, `@loop-kit/workspace`) — explicit guest bindings, immutable source snapshots, build receipts, and checked change requests.
- **Rust-first micro-kernel & WebAssembly Component Model path** (`crates/loop-core`, `crates/loop-host`, `crates/loop-captp`, `crates/loop-cli`) — a `wasm32`-clean portable Rust core (capability-host, workspace/HK1 contracts, multi-plugin toolchain context, code-defined Wasm Task DAG, and append-only meta-graph/derived views), a Wasmtime/Wry native host, a `wasm32`-clean WIT-first CapTP capability-RPC state machine, and the native `loop` CLI.

## A quick look at the API

Try the published TypeScript SDK in a new directory with [Bun](https://bun.sh/). No CLI, checkout or WebAssembly required:

```sh
bun add --exact @loop-kit/host@0.1.3 @loop-kit/capabilities@0.1.3
```

Save this as `hello.ts` and run `bun hello.ts`. It prints `Hello, world`, releases the handle and closes the scope and host.

```ts
import { defineCapability } from "@loop-kit/capabilities";
import { createHost } from "@loop-kit/host";

interface Greeting {
  greet(name: string): string;
}

const greeting = defineCapability<Greeting>({
  id: "unit:hello/greeting",
  version: "1.0.0",
});

const host = createHost();
host.provide(greeting, {
  create: () => ({ greet: (name) => `Hello, ${name}` }),
});

const scope = host.scope();
const handle = await scope.acquire(greeting);
console.log(handle.value.greet("world"));

await handle.release();
await scope.revoke();
await host.dispose();
```

## Trying it from source

For the **0.4.0 source candidate**, use the [Windows development setup](crates/loop-cli/WINDOWS.md#development-checkout-no-installed-loop-required) to build the CLI separately from the installed `loop`. To check the TypeScript SDK, run these commands in the checkout with [Bun](https://bun.sh/).

```powershell
bun install --frozen-lockfile
bun run build
bun run typecheck
bun test
```

For a project outside the checkout, use the [Windows v0.3.0 release](https://github.com/isaac10334/loop/releases/tag/v0.3.0) and the [quickstart](docs/public/quickstart.md). The [installation guide](docs/public/installation.md) lists the matching versions on npm and crates.io. See [runnable examples](docs/public/examples.md) for other routes.

You can also inspect portable workspace snapshots without executing any project code:

```powershell
bun run workspace snapshot <directory> <output.json>
```

See [workspace contracts](packages/workspace/README.md), the [WIT/content mapper proof](tooling/fixtures/wit/README.md), and [portable development](docs/portable-development.md) for how that fits together.

## Repository layout

### TypeScript packages

| Package | Path | Purpose |
| --- | --- | --- |
| `@loop-kit/capabilities` | [`packages/capabilities`](packages/capabilities/README.md) | Typed runtime identities for capability contracts |
| `@loop-kit/host` | [`packages/host`](packages/host/README.md) | In-process provider registration, scopes, handles, and lifecycle |
| `@loop-kit/ui` | [`packages/ui`](packages/ui/README.md) | Portable semantic surfaces and guest interaction contracts |
| `@loop-kit/scripting` | [`packages/scripting`](packages/scripting/README.md) | Bounded scripting execution contracts and guest SDK |
| `@loop-kit/workspace` | [`packages/workspace`](packages/workspace/README.md) | Immutable source snapshots, build receipts, and checked change requests |
| `@loop-kit/host-browser` | [`packages/host-browser`](packages/host-browser/README.md) | Browser host adapter, semantic DOM renderer (`semanticDom`), and WebGPU session helper |
| `@loop-kit/host-native` | [`packages/host-native`](packages/host-native/README.md) | Native host adapter |
| `@loop-kit/component-polyengine` | [`packages/component-polyengine`](packages/component-polyengine/README.md) | Polyengine component adapter |

### Rust crates, contracts, tooling, and docs

| Path | Purpose |
| --- | --- |
| [`crates/loop-core`](crates/loop-core) | Portable `wasm32`-clean micro-kernel core: capability-host conformance, workspace/HK1 plan resolution, toolchain execution context, Wasm Task DAG engine, and append-only meta-graph / derived workspace views |
| [`crates/loop-host`](crates/loop-host) | Native Wasmtime Component Model, sandboxed Wasm Task DAG planner host, and desktop/headless host |
| [`crates/loop-captp`](crates/loop-captp/README.md) | `wasm32`-clean WIT-first CapTP Level-3 capability-RPC state machine (4-table routing, refcounted GC, 1-RTT promise pipelining, embargoes, zero-trust 3rd-party handoffs) |
| [`crates/loop-cli`](crates/loop-cli) | Native authoring CLI (`plugin`, `toolchain`, `plan`, `dag`, `workspace`, and host-kit scaffolding) |
| [`contracts/`](contracts) | Canonical WIT contracts (`ui`, `document-tool`, `captp`, `workspace-toolchain`, `workspace-dag`, `application`, `scripting`) |
| [`experiments/wasip3`](experiments/wasip3) | Isolated async Component Model probe and current JS limitations |
| [`docs/`](docs/README.md) | Public guides, reference docs, and alpha execution notes |
| [`specs/`](specs/README.md) | Proposed and implemented specifications and design gates |
| [`skills/`](skills) | Repo-local skills for writing, host kits, and GitHub workflows |
| [`site/`](site) | Static landing page and generated SDK documentation builder |

## Investigating the architecture

If you are reading the repo to see how the pieces fit together (or deciding whether the model makes sense for what you build), these are the best starting points:

- [VISION.md](VISION.md) — directional north star across the distributed micro-kernel, meta-graph, Loop Cloud, and Loop Harness
- [Public overview](docs/public/overview.md) and [core concepts](docs/public/concepts.md) — high-level mental model and vocabulary
- [Capability support matrix](docs/public/support.md) — honest breakdown of what is implemented, tested, or still planned
- [ARCHITECTURE.md](ARCHITECTURE.md) — dual TypeScript/Rust paths, authority boundaries, and host vs. downstream ownership
- [DECISIONS.md](DECISIONS.md) — settled architectural decisions and rationale
- [QUESTIONS.md](QUESTIONS.md) — open product and trust questions still being worked out
- [Generated SDK docs](https://isaac10334.github.io/loop/docs/) — browseable reference built from `site/`
- [Roadmap](docs/public/roadmap.md) — where this is headed once the foundations settle

## Contributing

Contributions, design critiques, and bug reports are welcome — especially around capability ergonomics, lifecycle edge cases, and renderer/host boundaries.

1. Read the [development workflow](docs/reference/agent-workflow.md) for branch/PR conventions and repo tooling.
2. Run focused checks while iterating on a package:
   ```powershell
   bun run repo context <package>
   bun run repo check
   bun run repo verify <package>
   ```
3. Before pushing, run the [local preflight](docs/reference/agent-workflow.md#validation-and-review).
   It selects the Rust and SDK checks from the diff against `origin/main` and
   reuses unchanged local results. Use `--plan` to preview or `--fresh` after
   changing the local installation. Run `bun run verify` for a fresh SDK gate.
   ```powershell
   bun run repo preflight
   ```
4. If you edit docs or knowledge pointers, check links with `bun run knowledge links` (and `bun run knowledge check` for vault edits).

### Rust host and CLI

You do not need an installed `loop` binary to develop the Rust side. The
[self-build target](VISION.md#how-loop-should-develop-itself) is simple: a
verified previous release builds its successor. Test both side by side before
changing the seed. This is a build dependency, not a second CLI your users
must install. Today the independent recovery path starts with Bun and Cargo.
After `bun install --frozen-lockfile`:

- `scripts/build-cli.ps1` rebuilds SDK output, embedded tools, and the CLI.
- `scripts/install-dev.ps1` installs or updates a separate `loop-dev` command without touching any stable `loop.exe`.
- `scripts/test-cli.ps1 -Binary <path-to-built-cli>` runs relocated smoke checks.

#### Qualify a self-build on Windows x64

Start in a trusted checkout with Git, PowerShell 7.4+, Windows tar, MSVC C++
build tools and the Windows SDK. Review the [tool downloads](scripts/prepare-self-build.ps1)
and [build steps](scripts/test-self-build.ps1) first. Run in a separate process
with a short scratch path on a volume with room for a full debug build.

```powershell
pwsh -NoProfile -File scripts/test-self-build.ps1 -AllowAcquisition
```

The [CI job](.github/workflows/self-build.yml) runs the same command. It exports
committed HEAD into a fresh directory. Local edits stay outside the proof.
The launcher checks both [published seed](scripts/cli-pin.json) hashes and
both Bun 1.3.14 hashes. Rustup uses its upstream checksum from the same server
and installs Rust 1.98.0 with WASI into private homes. This trusts the Rust
distribution service. Downloads, package preparation, Cargo build scripts and
tests run as your user. Offline flags do not isolate native code from the network.

After export, only private tools and Windows system directories remain on PATH.
Bun runs TypeScript and prepares the embedded SDK. Cargo precompiles test dependencies to fit the
seed's five-minute task limit. The seed runs workspace tests and builds the CLI.
The launcher copies that executable away, cleans the CLI package and requires
the copy to build a successor with a vacant output path. It checks the executable
separately because the graph receipt covers the check output. Both executables
must produce the same plan and input digest. The log reports their hashes without
assuming reproducible binaries. The seed accepts
only file inputs, so its private attempt inventory must never be reused.

The candidate reruns offline. An unlisted JS test and a transitive Rust error
must invalidate old previews and fail under both Loop and the direct tools.
A valid Rust edit changes the build key while the Bun key and unrelated Cargo
library stay stable. Native tests always run. A corrupted Bun lease must fail
before quarantine and repair from verified local bytes. The launcher removes
its scratch directory and leaves the installed CLI and shipping pin alone.

#### Run the workspace check

After bootstrap on Windows x64, run the same workspace check as CI with PowerShell 7:

```powershell
$cli = ./scripts/build-cli.ps1
& $cli task list --root .
./scripts/test-repo-dogfood.ps1 -Binary $cli -Check workspace
```

Run this only in a trusted checkout. The [launcher](scripts/test-repo-dogfood.ps1)
builds the locked planner, pins and approves the local Bun 1.3.14 executable in a
fresh private cache, then runs the root `check` task against its preview digest.
It needs a vacant `out/` directory. Offline tool selection is not a sandbox.
For the [prepared MoonBit guest](examples/moonbit-check/README.md), use
`-Check moonbit -Verbose` instead. Prepare both `good.wasm` and `broken.wasm`
with the example build before running. The launcher checks the good bytes with
the selected CLI, then replaces them in a temporary workspace. It requires a
stale-preview refusal, a wrong-result failure after replanning and a missing-tool
refusal. Rebuild the fixture after source edits.
`verify` reads a saved `plan.json` and `receipt.json`, not the launcher output.

For the [two-step Rust and SDK check](specs/code-defined-task-dag.md), omit
`-Check`. This compares direct execution with a fresh, offline root task after
removing the tool fixtures. Add `-NodeVersion 24.14.1` to also check the built
SDK with that local Node version. Review the first executable on PATH for each
tool before running. The launcher copies and approves those binaries locally.

Inspect the same catalog with [live MoonBit diagnostic panels](tooling/task-inspector/README.md).
The terminal and Chrome views can switch between reviewed Components and roll
back without restarting the inspector. Neither grants permission to run a task.

Validate Rust changes with:

```powershell
cargo fmt --all --check
cargo test --locked --workspace --all-features
cargo clippy --locked --workspace --all-features --all-targets -- -D warnings
```

See [Windows development setup](crates/loop-cli/WINDOWS.md#development-checkout-no-installed-loop-required) for prerequisites and PATH setup.

### Import-free CLI Components (preview)

The CLI can install a binary WebAssembly Component into an explicit local store,
verify it, and run it without Bun or project config. Supply the reviewed lowercase
SHA-256 digest as `<digest>`; it identifies bytes but does not authenticate their
publisher. Use a local store and source directory you control.

```text
loop plugin --store ./plugins install ./tool.wasm --sha256 <digest>
loop plugin --store ./plugins verify <digest>
loop plugin --store ./plugins run <digest> --input hello
```

Export exactly `invoke-v1: func(request: list<u8>) -> list<u8>` at the Component
root, with no imports. Install and verify check the ABI without instantiating the
Component; run checks it again and creates a fresh Wasmtime store with fuel and
memory limits. Successful commands return JSON; run returns `outputBase64`. The
artifact limit is 4 MiB and the input/output limits are 16 KiB each. This profile
is for local byte transforms (use `--input=-text` for leading hyphens), not
third-party execution as a service, trusted host-kit plugins, or toolchain
execution. The execution limits do not
bound the engine's compilation time or total process memory. There is no registry
lookup, implicit activation, or automatic download.

### Releases and packaging

Packaging, version-bump policy, dry-run checks, and publishing workflows live in [RELEASING.md](RELEASING.md) and [`.github/WORKFLOWS.md`](.github/WORKFLOWS.md).

## Community

Join the [Loop Kit Discord](https://discord.gg/pbrqMSXbWM) to ask questions, discuss the architecture or share feedback.

## License

Dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE).

# Use the Loop CLI

The legacy examples below describe the existing Rust Component application CLI,
reviewed November 4, 2026. The November 7 source build also includes explicit
host-config commands and bundled skills. Host-kit runtime and release gates remain
in progress; [the host-kit guide](host-kits.md) separates source commands from those
gates. Check `loop --version` and `loop --help` against the binary you selected.

## Install and check prerequisites

Loop currently distributes a Windows 11 x64 CLI. Follow [Windows setup](../crates/loop-cli/WINDOWS.md)
for the installer, pinned Rust toolchain, MSVC/Windows SDK and WebView2 requirements.
Then open a new terminal:

```powershell
loop --version
loop --help
loop doctor
```

Doctor reports tool availability; it does not compile a sample, validate every ABI,
or prove that an installed native application works. Building executes trusted
Cargo build scripts and JS tools with your user authority. Guest capability
restrictions do not sandbox those build tools.

## Discover and run a workspace task (source build)

Use a [development binary](../crates/loop-cli/WINDOWS.md#development-checkout-no-installed-loop-required).
In an interactive terminal `loop-dev` opens the task browser for the current
folder. With redirected input or output, no arguments prints usage and exits 2.
`loop-dev task browse --root hello` selects another folder. Type `help` to
refresh the list or `help inspect` to see the same JSON and digest as
`task plan inspect --json`. Help for a task clears the previous selection.
To execute, type `/inspect`,
`plan inspect`, `start`, then `logs`. `retry` repeats the selected plan; `cancel`
stops the supervised process and clears the selection. `quit` exits. For a Rust
build, dev watch or headless run, the browser selects offline mode and requires the full
`start trusted-host` command. Stopping a build cannot undo writes.

For scripts, select an explicit root. Discovery does not walk parents, import
configuration, start Bun, install tools or run build scripts.

```powershell
loop-dev task list --root hello --json
$p = loop-dev task plan inspect --root hello --json | ConvertFrom-Json
$p.plan  # inspect root, arguments, provenance, cost, requested rights and grants
loop-dev task run inspect --root hello --json --expect $p.digest
loop-dev task plan run --root hello -- --offline --headless
```

List, plan and read receipts use `schemaVersion: 1`. A plan grants nothing.
`--expect` rejects a changed preview. It pins the selected binding and literal
inputs, not the entire build tree. Manifest inspection grants only `read:manifest`.
`task run inspect` describes the binding, whereas `inspect` still validates
project metadata, plans and snapshots. Execution providers keep their own
output: put provider options after `--`, including `--json` for a host kit.

`loop-dev dev hello --once --offline` builds a trusted Rust TOML project with
frozen dependencies. It runs an application headlessly, checks a custom world,
or builds a game with previously approved tools. Omit `--once` to repeat on
source edits until Ctrl+C. Changes to the manifest require a restart. Build
scripts have your account's permissions; offline Cargo is not a sandbox.
Compare `help dev` with `task plan dev --json -- --offline`. For a single
preview, include `--once` in both the plan and the pinned invocation.
TypeScript TOML projects require online mode. Offline planning checks language
support but execution still requires the prepared local tools and dependencies.
Published 0.2.0 lacks the watcher; use `loop run hello --headless` for an app.
Where both formats exist, use `--config
loop.config.ts` to opt into a [trusted host kit](host-kits.md#configuration-is-executable-trusted-code).
A host task also needs an explicit `--target`; the legacy commands retain their
single-target selection. Raw Wasm paths still use `run` directly.

Direct `build`, `run` and `dev` do not read the optional task catalog. `loop task` rejects malformed catalogs and unknown providers rather than falling back. For a Rust game, `loop task plan run --root hello --json -- --headless --instance demo --json` previews the game host's own flags; the second `--json` belongs to that host.

For a custom **read-only** name, put this literal in `hello/loop.tasks.json`:

```json
{"version":1,"tasks":[{"id":"explain","provider":"local:manifest@1"}]}
```

Run `loop-dev task run explain --root hello --json`. The current extension
accepts pinned read providers, [linked Components](#review-a-linked-guest-source-build) and the [offline check](#run-a-reviewed-offline-check). IDs start with a
lowercase ASCII letter and contain at most 64 lowercase letters, digits or
hyphens. Duplicate names, reserved names (`dev`, `build`, `run`, `inspect`),
unknown providers, unexpected fields and unsupported arguments are errors.
The TOML and task files each have a 64 KiB limit. Literal task inputs must be
regular files with one link. The planner's root digest probes `Cargo.toml`,
`Cargo.lock` and `package.json` when present. Each must satisfy the same file
rule and fit within 1 MiB.

### Share a recipe and give it a local name

Two projects can select the same planner and name its task differently. For
example, put this binding in the `tasks` array of each project's version 1
`loop.tasks.json`. Change `quick` to a local name in the second project. The
following digest placeholders must be replaced with reviewed values.

```json
{
  "id": "review",
  "provider": "local:dag-check@1",
  "aliases": ["quick"],
  "recipe": {
    "plannerSha256": "sha256:<planner file digest>",
    "graphDigest": "sha256:<reviewed graph digest>",
    "runtime": "bun",
    "inputs": ["package.json", "src"]
  }
}
```

Use an existing planner or [author one](../examples/task-recipes/planner/src/lib.rs)
against [the planner world](../contracts/workspace-dag/wit/task-dag.wit).
Before pinning a new recipe, run `loop-dev plan --planner "$PLANNER" --planner-sha256 "$PIN" --workspace . --js-runtime bun --json`.
Inspect each node's arguments, dependencies, declared paths, outputs and
network flag, then copy `plan.graphDigest` and the union of the input roots.
A planner that depends on the workspace name can take `--workspace-name`
on capture, direct planning and the named check's provider arguments.

`task list` shows `quick -> review` even when the planner is absent. It never
runs configuration, a compiler or a planner. Use either name with
[`task capture`](#preview-a-named-check-offline) or the
[reviewed run](#run-a-reviewed-offline-check). Supply the planner file,
independent digest and runtime again. A recipe planner must be a regular file
of at most 8 MiB. Capture and native review apply the same 1 MiB limit to
the encoded graph, including its envelope. A renamed alias, changed input or
edited catalog requires a fresh execution approval. A graph with missing or
extra input roots fails before the host walks those roots. This check covers
declarations. Trusted native tools can still observe files outside that set.

Run `./scripts/test-task-recipes.ps1` after building the preview engine below.
The proof uses Bun 1.3.14, a temporary local tool cache and a separate
[locked planner](../examples/task-recipes/planner/Cargo.toml). It exercises
two projects with a throwing config, compares both names across three hosts
and runs the approved checks offline. No command changes the installed CLI.

### Preview a named check offline

Use `task capture` on a host with the graph planner, then take the resulting
query to a host with the [workspace engine](../contracts/workspace-engine/wit/preview.wit).
The query contains file digests, task arguments and the exact catalog. Review
those disclosures before sharing it. Neither command leases a tool.

The [three-host check](../scripts/test-workspace-engine.ps1) builds the engine
and runs a [complete example](../tooling/workspace-engine/proof.mjs) against
the repository's `check` task. It needs a source-built CLI, cached locked
Rust dependencies, `wasm32-unknown-unknown` on the chosen toolchain and
`wasm32-wasip2` on the repository toolchain. It uses `wasm-tools`, Wasmtime
with WAVE support, Node, the workspace's jco, Chrome and Playwright. Set
`PLAYWRIGHT_MODULE` to an installed Playwright entry point if Node cannot
resolve it. Run `./scripts/test-workspace-engine.ps1 -Binary target/debug/loop.exe`
from the repository root. The script prints the tested digests.

For your own check, prepare a UTF-8 selection document with `workspace` (a
[`WorkspaceGraph`](../crates/loop-core/src/meta_graph.rs)) and `selectedNodes`
(an array of root node IDs). Include dependencies, file digests and every
file under each declared input directory. The host supplies the observation.
The engine cannot discover files that the host left out of the graph.

```bash
loop-dev task capture check --root . --planner "$PLANNER" --planner-sha256 "$PLANNER_PIN" \
  --js-runtime bun-workbench --profile bun <selection.json >query.json
loop-dev task preview --root . --engine "$ENGINE" --sha256 "$ENGINE_PIN" <query.json
```

Retain independently reviewed pins in `sha256:<lowercase hex>` form. Capture
calls the planner's existing `plan(ctx)` export. Preview rereads the literal
catalog and checks it against the captured revision. It uses the selection
and graph in the query, without walking the local source tree. A planned
reply carries the JSON plan, partial view, declared inputs and a fingerprint.
A refusal carries a typed reason and exits nonzero. A missing import, bad
binary, wrong engine pin or trap fails before a receipt is available.
Recapture edited inputs and review them again. A preview fingerprint cannot
replace the [host's execution approval](#run-a-reviewed-offline-check).

### Check whether a DAG receipt still covers the declared inputs (source build)

`loop-dev dag verify` checks the historical plan, receipt and output bytes.
Use the following three flags together to check the source tree as well:

1. Add `--inputs` to `loop-dev plan --json`. Review the graph and retain
   `inputsDigest` independently. `--out` still saves just the plan.
2. Add `--expect-inputs DIGEST` to `loop-dev dag run` with the same planner,
   workspace and runtime. A mismatch stops the run before it leases a tool.
   A successful pinned run records this digest in `receipt.workspaceDigest`.
3. Add `--current-inputs` to `loop-dev dag verify --plan PLAN --receipt RECEIPT
   --workspace ROOT --json`. Compare `inputsDigest` with the retained value.
   Older or unpinned receipts fail this check. Replan and rerun after changes.

The digest covers the planner bytes, platform, JS profile, canonical graph,
root manifest summary and each declared input tree, including new files and
empty directories. It does not cover undeclared reads, the toolchain manifest
or ambient environment. Use a trusted, stable workspace. Keep plan and receipt
files outside input trees. A matching digest is neither execution approval nor
proof of a fresh run. See the [repository example](../scripts/test-repo-dogfood.ps1).

For a named read-only check in `task browse`, save `plan.json` and `receipt.json`
(each at most 64 KiB) at the workspace root outside the declared inputs. Add
`{"id":"verify","provider":"local:dag-verify@1"}` to the `tasks` array in
`loop.tasks.json`. `task plan verify --json` runs the same current-input check
and returns `plan.dag`. `task run verify --expect DIGEST --json` rechecks it
against that **task plan** digest without invoking the planner or tools.

### Require checks for specific changed files

Add `--changed PATH` for each file to all three commands above. Supply up to
128 distinct, portable workspace-relative paths with forward slashes. For
example, use the repository planner with `--js-runtime bun-workbench` on both
plan and run to test the Workbench report inspector. Pass
`--changed site/workbench/object-report.ts` to plan, run and verify.

Plan and verify return `declaredBy`, mapping each supplied file to the tasks
whose snapshots include it. The check uses exact names, not path prefixes.
An uncovered file stops the run before tool use with `E_DAG_UNCOVERED`.
For a missing file, deletion or rename, widen the review rather than dropping
the old path. To require the same scope in a named task, append
`-- --changed PATH` to both `task plan verify` and `task run verify`.

The file list is a caller assertion, not Git discovery. It is part of the named
task preview, not the DAG receipt. Reapply it when verifying. Loop runs the
whole selected graph. A declaration does not prove a test reads the file or
covers its behavior. The inspector suite does not check layout, the CLI or
browser integration. Keep those checks separate.

### Run a reviewed offline check

In a trusted workspace, add `{"id":"check","provider":"local:dag-check@1"}`
to the task catalog. The binding supplies no commands or permissions. Use the
explicit CLI, not the interactive browser, to provide a reviewed planner digest,
tool manifest and absolute private cache path outside the workspace. This
source-build example uses Bash and a previously approved `local-fixture` Bun
pin for the current platform.

```bash
check=(--planner "$PLANNER" --planner-sha256 "$SHA" --manifest "$MANIFEST"
       --cache-dir "$CACHE" --js-runtime bun-workbench
       --changed site/workbench/object-report.ts)
loop-dev task plan check --json -- "${check[@]}"
# Inspect plan.dag, then set REVIEW to the top-level digest you reviewed.
loop-dev task run check --expect "$REVIEW" --json -- "${check[@]}"
```

Check the workspace, planner, tool pins, commands, inputs and output paths.
The task digest binds the selected tools and the full preview, including your
arguments. The run recomputes that preview and requires independent cached tool
approvals. It executes the same graph as `dag run` and writes the graph's
outputs. Offline mode refuses tool downloads and network-requesting tasks;
it cannot prevent native code from using your account or network.

Save `plan.dag.plan` and `result.receipt` from the successful run as separate
JSON files for `dag verify`. Use the original `plan.dag.inputsDigest` to check
current inputs. For online acquisition, other providers or a different
workspace name, use the low-level commands instead.

### Review a Registry rollout without starting it (source build)

Use a stable directory containing the exact reader binaries `prior` and `candidate`
(1 byte to 128 MiB each) and the corresponding [operator menus](../deploy/README.md#local-curated-reads)
`prior.json` and `candidate.json` (up to 2 MiB each). This local review checks
Component releases only. It rejects menus with kit packages rather than omitting
them from the comparison. Add `loop.tasks.json`:

```json
{"version":1,"tasks":[{"id":"rollout","provider":"local:registry-rollout@1"}]}
```

Describe the intended local test in `rollout.json`. Only `local-test` and
`rehearsal` are accepted. Use a lowercase project slug and a port from 1024 to 65535.

```json
{"schema":1,"project":"studio","connection":"local-test","environment":"rehearsal","port":8788}
```

Run `loop-dev task plan rollout --root trial --json` or type `plan rollout` in
`task browse`. Check `plan.rollout.target`, both binaries and both menus against
independently retained pins. Review `added` and `removed` by release ID, even if
two IDs share component bytes. Empty menus, conflicting pins for the same ID and
unchanged binaries with the same release set fail review.

`loop-dev task run rollout --root trial --json --expect DIGEST` requires the
plan digest. It rereads the files, granting only `read:manifest` and `read:rollout`.
`pins-match` means the reviewed inputs still match. The target is a declaration,
not a connection. Loop does not inspect executable behavior, verify live visibility,
start services or authorize a switch. Before any separately approved rehearsal,
[check the running reader](../deploy/README.md#read-only-registry-process). Never
restore withdrawn releases just because an earlier menu listed them.

### Check a local rehearsal transcript (source build)

To review a completed SQLite recovery drill, put the two service binaries
(`prior` and `candidate`, each 1 byte to 128 MiB) and `events.jsonl` in a
trusted, stable directory. Use this `loop.tasks.json` there:

```json
{"version":1,"tasks":[{"id":"history","provider":"local:rehearsal@1"}]}
```

Run `loop-dev task plan history --root trial --json` or use `plan history` in
`task browse`. Compare `plan.rehearsal.head` with a digest retained independently
from the drill. Then use `loop-dev task run history --root trial --json --expect DIGEST`
with the **plan** digest. The run rereads the files and grants `read:manifest`
and `read:rehearsal` only. Neither command starts a binary or contacts a host.

The [checker](../crates/loop-cli/src/tasks/rehearsal.rs) accepts seven compact,
key-sorted JSON records with LF terminators, at most 64 KiB total. Each `id`
is lowercase SHA-256 over that record without `id` or LF. Each `prior` links
to the preceding ID, starting with `null`. It checks the two binary hashes,
public and private release identities, failed artifact probe despite healthy
status, rollback, same-candidate retry, fresh-directory recovery and cleanup.
`consistent` means the records agree. Anyone who can replace the evidence can
write a new chain. It does not attest to a probe, establish the current host
state or authorize promotion.

## Review provider bindings without activation

`loop-dev assembly bindings < request.json` reads one bounded JSON request
on stdin. It neither opens a store nor runs configuration, providers or tools.
The [workshop](../examples/kit-workshop/README.md#compare-the-provider-graph-before-activation)
builds requests from verified target plans, separately inspected artifacts
and explicit importer approvals. The [request types](../packages/host/src/kits/bindings.ts)
name the input fields and [the contract](../specs/host-kits.md#selecting-and-changing-providers)
defines each choice. The development host remains independent of the selected
target host and runtime.

Review `state.locks` for ordered choices and `order` for dependencies. Supply
a prior `state` as `previous` to see `lockDelta`, `grantDelta`, the proposed
action and the rollback digest. Preserve the original reviewed files for
rollback. A digest is an integrity check. The host still decides whether to
activate any implementation and verifies authority at use.

## Check an import-free Component before running it (source build)

```powershell
$plan = loop-dev ez .\echo.wasm --mode native --inspect --json | ConvertFrom-Json
if ($plan.supported) { loop-dev ez .\echo.wasm --mode native --expect $plan.digest --json }
```

Inspection resolves bytes and compiles the Component to check the ABI. It does
not instantiate or invoke it. `--expect` binds the review to the mode, input,
component digest and declared metadata. Keep `--input` identical in both calls.
`--json` disables prompting. For a registry digest, resolution downloads the
metadata and bytes. A URL override does not forward saved credentials.

This provider implements only import-free `invoke-v1(list<u8>) -> list<u8>`.
It runs once with a fuel limit and no host grants. A requested capability cannot
be bound with `--grant` alone. A core module, missing provider or trap now exits
unsuccessfully instead of producing a success receipt or placeholder view.
Default `tui` mode requires the guest to return a semantic frame; choose
`--mode native` for other output.

## Review a linked guest (source build)

Run `loop-dev compose app.loop.toml` to check the pinned application and
its bindings. For a headless run, supply the reviewed profile SHA with
`loop-dev run app.loop.toml --headless --approve-plan SHA --json`.
The profile pin covers the assembly. Review additional grants separately.
A task digest also binds the arguments and host selection.

For a task bound to that profile with provider `local:component@1`, type
`help preview` in the task browser, substituting your task ID for `preview`.
Use `plan preview -- --headless --approve-plan SHA` and append
`--lookup NODE:KEY=VALUE` only for an authorized lookup. The browser accepts
whitespace-separated arguments here. Review the binary, root, arguments and
availability. Planning grants nothing. Type `start trusted-host` then `logs`,
or `cancel` to discard the selection. For scripts see
`loop-dev skills show loop-component`.

Read `schemaVersion: 1` results from `ez --json`, linked runs, and named
profile commands. Only exit zero with `status: invoked` and `invoked: true`
confirms a successful call. Check the output or frame response too.
`inspected`, `approved` and `revoked` describe operations without a guest call.
On `denied`, `unsupported` or `failed`, check `diagnostics` and `repair`.
A null `invoked` means the failure leaves invocation uncertain. A typed guest error or a TUI render
failure after a guest returned has `invoked: true` and a nonzero exit.

## Create a desktop application

Choose a new, absent destination with a lowercase name:

```powershell
loop create hello --template desktop --language rust --yes
loop run hello
```

The starter has a Rust Component, scoped note access and a small native semantic
renderer. The desktop host uses Wasmtime and Tao/Wry/WebView2. Closing this example
closes its worker. This is separate from the TypeScript host package and from host applications built on Loop Kit.

Without explicit flags, create defaults to a Rust desktop application and a
generated host. Interactive invocation offers template/language selection.
Create refuses an existing destination rather than overwriting your source.

## Run headlessly and check grants

```powershell
loop run hello --headless --actions refresh,increment,delayed-increment,read-note,write-note
loop run hello --headless --actions write-note --writable
```

The first run uses the starter's read-only note grant; writing is denied. The
second explicitly selects writable note access in the CLI host. This flag is
specific to the existing note application, not general filesystem/document rights.
Headless output contains one JSON view per action; build and runtime diagnostics
go to stderr. Supported actions are `refresh`, `increment`, `delayed-increment`,
`read-note` and `write-note`. Desktop mode uses rendered interactions instead of
that action list.

A directory argument builds that explicit project. A raw supported `.wasm` file
uses the CLI's fixed application dispatch runtime; it is not a generic arbitrary-
world Component launcher. The CLI does not search parents for a project or run
all nested Components.

## Add a separate Component project

```powershell
loop add component helper --workspace hello --language rust
loop run hello/components/helper --headless --actions refresh,increment
```

Add creates an independent project under `components/helper` with its own manifest.
It does not rewrite the parent manifest, automatically compose/link the child or
inherit the parent's language. Choose the child path explicitly.

For a Component-only project:

```powershell
loop create calculator --template component --language rust --yes
loop build calculator --release
```

Component builds return a Wasm artifact rather than a desktop distribution.

## Build a standalone desktop directory

```powershell
loop build hello --release
.\hello\dist\hello\hello.exe
.\hello\dist\hello\hello.exe --headless
```

Keep the executable, `component.wasm` and accompanying README together. The
executable resolves the Component beside itself, so you can relocate the whole
directory without a source checkout or CLI installation. System WebView2 remains
a prerequisite. The bundled `--headless` mode runs its built-in count check; it
is not the full `loop run` action grammar.

Build refuses an existing `dist/hello` directory. Preserve or move the previous
bundle yourself before rebuilding. To check relocation, copy the entire bundle
to a new directory and run its executable there with `--headless`. That checks the
packaged guest on this machine. Installer and clean-machine checks are separate.

## Generated versus user-owned hosts

```powershell
loop create custom --template desktop --language rust --host user --yes
loop run custom
```

The user-owned host source lives under `host/`; generated host build source lives
under `.loop/host/`. The user host chooses its own grants. Nonheadless `loop run`
rejects `--writable` for a user-owned host; headless execution uses the CLI runtime
instead. Generated distributions pin an exact published `loop-host` crate version.

For Loop host development, `create --host-source <checkout>` selects a local
checkout for generated/user host compilation; `LOOP_HOST_SOURCE` is the fallback.
That override does **not** replace the runtime already compiled into the CLI's
normal generated-host `run` path. Keep local host paths out of released projects
and packages. See [Windows host development](../crates/loop-cli/WINDOWS.md#development-checkout-no-installed-loop-required).

## Project formats and experimental TypeScript

| File or option | Current meaning |
| --- | --- |
| `loop.toml` version 1 | Existing Rust CLI project, source/language, generated/user host and note grant. Read from the explicitly supplied directory. |
| `loop.package.json` version 1 | Separate literal text-source snapshot inventory used by workspace tooling, not current Rust CLI configuration. |
| `loop.config.ts` | Source-build trusted host-kit composition. Run/build require explicit `--config`; evaluation requires [explicit consent](host-kits.md#configuration-is-executable-trusted-code). Legacy commands do not load it. |
| `--template-dir` | UTF-8 MiniJinja source overlay during create, not a runtime plugin or sandbox. |

```powershell
loop create ts-preview --template component --language typescript --yes
loop build ts-preview
```

The TypeScript starter additionally needs Bun/Node and uses a **synchronous**
Component ABI, even though its JS export returns a Promise. It does not implement
the new async document profile. First TS build may install dependencies/create its
lock; later builds freeze an existing Bun lock. Current Cargo development build
commands do not themselves promise a locked/reproducible source receipt.

## Update or remove the managed CLI

```powershell
loop upgrade
loop uninstall
```

These hand off to the managed Windows installer. Wait for its completion and keep
other Loop processes closed. Uninstall preserves projects and Rust. Direct ZIP
copies are portable; managed update/uninstall applies only to managed installations.
The [installation guide](../crates/loop-cli/WINDOWS.md#upgrade-and-uninstall) owns
conflict, PATH and recovery details.

## Bundled skills and host-kit status

The November 7 source-built CLI includes the offline [bundled skill manager](reference/skills.md).
Run `loop skills list --json` to verify its catalog. Inspect, install, update, remove
and recover require explicit scope/root/adapter arguments. Mutations plan unless
you pass `--write`; the local CLI receipt covers all verbs with project/user fixture
roots and zero-write plans. The reference documents its parser, JSON results and
recovery limits. Codex app-server discovery passed for a project fixture; model
invocation and release relocation remain unverified. Older installed releases may
lack `loop skills`.

The legacy commands above do not install skills or evaluate typed config. The
source-built CLI implements the [explicit host-kit command grammar](host-kits.md#source-build-cli-workflow),
including config inspection, trusted evaluation, create/run/dev/build and owned
stop/restart. The [custom kit/provider example](../examples/host-kits/custom-provider/README.md)
records an actual evaluated CLI browser run, semantic interaction and lifecycle
hooks. Official kit integration and release gates remain partial; consult the
guide's [current acceptance limits](host-kits.md#current-acceptance-limits) before
claiming a working browser Component or native CLI distribution.

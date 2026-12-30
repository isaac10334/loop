# Loop Workbench

Inspect, edit and run the repository's portable Rust check and workspace tests in a local working copy. The source checkout stays untouched. This is a **trusted contributor tool**. Saved Rust and Bun code runs with your OS permissions. Use a private machine and a disposable directory. Don't open a third-party project, pass an untrusted session file, or share the launch URL.

## Try an edit

From the checkout in PowerShell 7 on Windows x64, prepare Bun 1.3.14, Rust 1.98.0, `wasm32-wasip2`, Git and the MSVC build tools. The first four commands below can download dependencies. The script prints its plan unless you explicitly choose `-TrustLocalBuild`.

```powershell
bun install --frozen-lockfile
cargo fetch --locked
cargo fetch --locked --manifest-path contracts/workspace-dag/repo-dag-planner/Cargo.toml
bun run build
$root = Join-Path $env:TEMP ('loop-view-' + [guid]::NewGuid())
./scripts/prepare-workbench.ps1 -Destination $root
$session = ./scripts/prepare-workbench.ps1 -Destination $root -TrustLocalBuild
bun tooling/workbench/serve.ts $session 38247
```

Open the private URL from the terminal. Review **Inputs & authority**. Choose **New test**, give it a name, **Save edit**, then **Run checks**. The example intentionally compares 41 to 42. Use **Open failed source**, change 41 to 42, save, and rerun. The history shows how long projection, execution and verification took. **Reconcile** records all listed changes as a new event in the session's local truth store. It does not commit to Git. Cancel stops the current attempt; interrupted history is not evidence of a successful check.

Keep the host open and try **Notes** or **Piano roll**. Accepted commands and pending outbox records share one IndexedDB transaction. The panes share the phrase but have independent preferences. Browser data belongs to that browser profile and origin, not the checkout or a Cloud account. Use a dedicated browser profile and the same fixed port to reopen it. Do not reuse that origin for other projects. Stop the local host with Ctrl+C.

## Build MoonBit offline

Open **MoonBit ↗** from the Workbench toolbar in Chrome. Bookmark the new
`/moonbit/` tab when it says **Ready offline**. Its service worker caches only
the editor page, script and stylesheet. You can now close the session, stop
the server and disconnect. Reopen the bookmark in the same profile and port.
Use a dedicated trusted origin. Other code on that origin can read the draft
and cached tools. Keep one editor tab open at a time. The last edit wins.

1. Under **Add files**, select the [19 pinned inputs](../../specs/toolchain-and-execution-context.md#install-from-local-files).
   Repeat across folders until **Installed** appears. The compiler stays local.
2. Start with both files empty. Copy the two snippets under **Example source**
   into their matching files using **Source file**. Try replacing `1U` with
   `missing`. **Build and run** reports the error. Choose the diagnostic to
   select the line, repair it and build again. With count 5, expect 6.
3. **Cancel** stops a build. Editing either file or the count also invalidates
   the result. Change the helper to add `3U` and run again to get 8.
4. Choose **Export for CLI** after a successful run. From the checkout, unpack
   the download with Node 24.2+ into a new directory. For your own trusted
   export, replay the same Component with Wasmtime using the count you chose.

```sh
node tooling/offline-moonbit/unpack.mjs validator.json replay
wasmtime run --invoke 'check(5)' replay/validator.wasm
```

The CLI checks the pins, wrapper, WIT and Component digest before writing
the two sources, bindings, pins, Component and receipt. The digest alone
cannot prove the source produced that Component. The editor accepts up to
64,000 UTF-16 code units per file and runs only the import-free validator
world. It saves source and count in local storage. Browser eviction or
clearing site data can remove the draft, editor and tools. Export first.
Close all editor tabs after an online update to let the new shell activate.

To exercise the editor and native replay with the [same private inputs and
Chrome setup](../../specs/toolchain-and-execution-context.md#offline-moonbit-validator),
run `bun tooling/offline-moonbit/editor.mjs <moonc-web.cjs> <bundle> <wasm-tools> <wasmtime>`.

## Try a change without editing the phrase

In **Piano roll**, inspect a note in pane A outside the highlighted lane. Choose **Body** and **All rolls**. Open **Fork a personal preset** and import Gentle drag v1. Compare a five-pixel drag with a threshold of nine. Press Escape to discard the draft. Under **Typed proposal**, enter `set drag threshold to 9 pixels`. This exact grammar fills the same inspector, not a live binding. Compare the practice results and the profile patch before applying.

Choose **Apply locally**, then refresh to v2. Your threshold still wins. Try **Reset to upstream**, undo the profile change, then keep your local rule. Inspect the same note in B. Profile changes and undo belong to the selected pane, not the shared phrase. Try the right edge with a 13 px grab width and replay your gesture in scratch. **Reset view** clears that pane's controls. Profile undo retains the last 20 changes while this editor is mounted. Export to text before leaving. Import accepts the same actor only, at most 256 overrides and 64 KiB of UTF-8, with room reserved for rollback metadata. It carries no project history.

See [field controls and compiled policies](spillway/README.md) to try the interaction rules in another editor or compare a reviewed build without granting it edit access.

## Run the same plan without a browser

Use one writer at a time. Stop the local server before starting another session against the same view.

```powershell
$plan = bun tooling/workbench/check.ts $session inspect | ConvertFrom-Json
$plan.plan.order
bun tooling/workbench/check.ts $session run $plan.revision
```

`reconcile REVISION` reruns the checks before recording changes. A stale revision, changed executable, missing pin or mismatched receipt stops the operation. After a failed run, edit the selected file under `$root/view`, inspect again, and pass the new revision. Use `-Offline` during preparation for a warm published CLI cache. For a separate candidate view pass `-Candidate <absolute-path-to-loop.exe>` and a new destination. If that binary changes, prepare another session rather than editing the recorded hashes.

## Replace one of the layout controls

Optional local tools: `rustc +stable` with `wasm32-unknown-unknown`, locked dependencies for [the codec](../../tooling/workbench-guests/abi/Cargo.toml) available offline, `wasm-tools`, Node and AssemblyScript 0.28.2. Point `WORKBENCH_ASC` at the absolute path of its `bin/asc.js` before starting the server. The first Cargo build can take several minutes. These are trusted tools on your machine, not a service for untrusted code.

1. Expand **Layout providers** under the timeline. The left panel controls run history, the right controls the source editor. Compile the left Rust template at 1×, inspect its release and approve it. Repeat on the right with the numeric TypeScript subset compiled by AssemblyScript. Try **+10** on each side.
2. Start a workspace check, change only the left gain to 2× and choose **Compile draft**. The host accepts only this reviewed constant edit. The private store keeps the frozen source, Component and browser translation together. Wasmtime tests the candidate in a temporary plugin store. The browser downloads that release, checks its digest and calls a separate Worker for the preview. A mismatch prevents approval.
3. Reload before approval: the draft and original height survive. **Approve switch** preserves the height. **+10** now adds 20 pixels. **Stage previous** and approve again to restore 10-pixel steps without losing the current height. **Revoke** invalidates that panel's generation, including outstanding approvals. **Restore access** reopens the selected release. Use **Reopen** after a competing edit. The other panel has its own Worker and history.

Only the host can accept a bounded resize. Guests have no host imports, no storage and no token. The [manager](../../tooling/workbench/providers.ts) uses SQLite transactions for layout checkpoints and switches. It preserves a single validated state schema, not arbitrary guest memory. Builds are abortable but a native compiler descendant may outlive its direct parent. Restart after interruption to load the last committed release; an interrupted compilation without a saved draft needs a new request. The browser Worker path is for these reviewed templates only.

## Trust and recovery

The script verifies the [published runner](../../scripts/cli-pin.json), or uses the local candidate you selected. It imports reviewed local Bun and Cargo executables through the local fixture provider. Rustup, the installed compiler and SDK, Cargo configuration, registry cache, build scripts and local filesystem owner remain trusted. This isn't an isolated compiler. No remote cache entries are restored. The operator can inspect or discard the disposable build copies, logs and caches; keep the view and truth store for recovery.

Reconciliation copies the checked bytes into a private snapshot. It changes a copy of the store and rematerializes it before switching the `truth-head.json` pointer. Use `inspect`'s `store` field for the latest CLI store, **not** the initial directory. Older copies are retained. After interruption reopen with the same session; only the exact predecessor manifest is advanced automatically. A divergent manifest or damaged checkpoint needs manual recovery. Keep any local edits. New files must belong to the workspace package because the released CLI assigns additions to the first selected node. Rust edits must target existing files. These protections cover the workbench, not an independent call to `workspace reconcile`.

A partial checkout still names absent Cargo members. The [projection](../../tooling/workbench/projection.ts) copies the selected slice, narrows membership to `loop-core`, and lets offline Cargo prune the lock. It rejects new package identities and checksums. The code-defined planner then runs a locked build. CLI 0.2.0 only accepts individual input files: its `bun-legacy` bridge commits a fresh attempt ID and complete projected file inventory to the two checks. Never invoke that runtime directly on a reused inventory. The candidate accepts directory inputs. Both paths reject replayed outcomes and persistent drift. These checks don't detect temporary same-user races, ambient reads, or a compromised launcher. `cargo test --locked` and `bun run verify` remain independent checks.

For the local Git and OCI proof, see [input preparation](../../tooling/workspace-inputs/index.ts). The project chooses paths, refs and a world. Only the preparing host supplies credentials and routes. Keep the lock digest independently of the cached bytes. An offline build verifies those bytes and returns a receipt; it neither installs a provider nor grants a permission.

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

## Run the same plan without a browser

Use one writer at a time. Stop the local server before starting another session against the same view.

```powershell
$plan = bun tooling/workbench/check.ts $session inspect | ConvertFrom-Json
$plan.plan.order
bun tooling/workbench/check.ts $session run $plan.revision
```

`reconcile REVISION` reruns the checks before recording changes. A stale revision, changed executable, missing pin or mismatched receipt stops the operation. After a failed run, edit the selected file under `$root/view`, inspect again, and pass the new revision. Use `-Offline` during preparation for a warm published CLI cache. For a separate candidate view pass `-Candidate <absolute-path-to-loop.exe>` and a new destination. If that binary changes, prepare another session rather than editing the recorded hashes.

## Trust and recovery

The script verifies the [published runner](../../scripts/cli-pin.json), or uses the local candidate you selected. It imports reviewed local Bun and Cargo executables through the local fixture provider. Rustup, the installed compiler and SDK, Cargo configuration, registry cache, build scripts and local filesystem owner remain trusted. This isn't an isolated compiler. No remote cache entries are restored. The operator can inspect or discard the disposable build copies, logs and caches; keep the view and truth store for recovery.

A partial checkout still names absent Cargo members. The [projection](../../tooling/workbench/projection.ts) copies the selected slice, narrows membership to `loop-core`, and lets offline Cargo prune the lock. It rejects new package identities and checksums. The code-defined planner then runs a locked build. CLI 0.2.0 only accepts individual input files: its `bun-legacy` bridge commits a fresh attempt ID and complete projected file inventory to the two checks. Never invoke that runtime directly on a reused inventory. The candidate accepts directory inputs. Both paths reject replayed outcomes and persistent drift. These checks don't detect temporary same-user races, ambient reads, or a compromised launcher. `cargo test --locked` and `bun run verify` remain independent checks.

For the local Git and OCI proof, see [input preparation](../../tooling/workspace-inputs/index.ts). The project chooses paths, refs and a world. Only the preparing host supplies credentials and routes. Keep the lock digest independently of the cached bytes. An offline build verifies those bytes and returns a receipt; it neither installs a provider nor grants a permission.

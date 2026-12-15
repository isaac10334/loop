# Try the task prompt against a development CLI

This is an internal consumer of Loop UI and host scopes. It does not choose where a product should live. Start in the checkout on Windows with [the build prerequisites](../../crates/loop-cli/WINDOWS.md#development-checkout-no-installed-loop-required), a prepared Rust cache and an unused loopback port.

```powershell
bun install --frozen-lockfile
$stage = Join-Path $env:TEMP ('loop-proof-' + [guid]::NewGuid().ToString('N'))
.\scripts\install-dev.ps1 -InstallDir "$stage/bin" -NoPath
$env:LOOP_TEST_BINARY = "$stage/bin/loop-dev.exe"
$project = "$stage/sample"
& $env:LOOP_TEST_BINARY create $project --template component --language rust --yes
$env:LOOP_PROMPT_RUN_DIR = (New-Item -ItemType Directory "$stage/runs").FullName
bun experiments/task-prompt/server.ts $env:LOOP_TEST_BINARY $project 41731
```

Use the printed address in a private browser profile. The server binds to loopback; its origin and view checks are not protection against other local processes. Keep the optional run directory private and outside the workspace. It contains plans, receipts and local read credentials. Omitting it disables durable receipt lookup. The browser stores drafts and transcripts for the selected root on that origin. Do not enter secrets. Local redaction is incomplete.

## Keyboard walkthrough

1. Press Ctrl+K, type `why did dev fail?` and press Enter. Inspect the root, arguments, provider and digest. Tab to **Approve & run** and press Enter. This is a real manifest read, not a model diagnosis or a replay of historical logs. Compare the result with `loop-dev task plan dev --root <project> --json`.
2. Reload the same address and choose **Reconnect by run ID**. This checks the receipt against the host journal, not just browser storage. Restart the server with the same directory to repeat. The view cannot execute the run again. Unfinished browser work reopens as interrupted.
3. Use Ctrl+Shift+N for another session. Branch at a message, retry in a branch, move a thread, or hide, reopen and dock the activity pane. Use arrow keys on the width slider. Approvals are not inherited. History is capped at 30 threads and 100 entries per thread; browser quota can prevent saving.
4. Type `change fixture greeting` to start a disposable change outside the workspace. The default variant is `whole`; `punctuation` is another finer edit. Review the read, proposal, check and promotion separately. Reject to revoke. Promotion is a single-writer fixture commit, followed by temporary directory cleanup. The proposer and checker are deterministic, not independent model calls.
5. Preview the summary panel, enable it, preview the version with a digest, enable it, roll back, then disable it. The panel uses the [site catalog](../../site/workbench/catalog.ts) with a local declarative entry. Only three receipt fields can be projected. Catalog source is never evaluated. Restart with `--clean` to omit the catalog, task endpoints and panel. The built-in disposable fixture remains available.

Other messages use labeled replay by default. To send only the submitted message to an already-running local Ollama model, set **both** `LOOP_OLLAMA_ORIGIN=http://127.0.0.1:<port>` and `LOOP_OLLAMA_MODEL=<name>` before starting the server. It never probes, pulls a model or runs model-supplied tool calls. [Adapter tests](model.test.ts) use their own HTTP double, not live inference. No DSH application, private state or managed Cloud service is needed.

## Reproduce the execution proofs

From the same checkout, stop the prompt server first. Use a fresh checkout without an existing `out` directory. Review the local Cargo, Bun and Node executables before running the DAG test; it approves those binaries in a disposable cache. It uses installed Rust and MSVC, not a hermetic operating system. Pass your reviewed exact Node version, or omit `-NodeVersion` to skip Node execution.

```powershell
.\scripts\test-repo-dogfood.ps1 -Binary $env:LOOP_TEST_BINARY -NodeVersion 24.14.1
bun test experiments/task-prompt
bun experiments/task-prompt/change/measure.ts 20
```

- [Native and Component parity](../../crates/loop-cli/tests/planner_parity.rs) compares the shared recipe, its complete graph and its validated plan for Bun, Node and node-pnpm. The Cargo → Bun profile runs workspace tests. With `-NodeVersion`, the script also requires refusal before approval, a shared Rust cache hit, a distinct [Node snapshot and change check](../../scripts/check-workspace-snapshot.mjs), and a verified Node receipt. The node-pnpm selector is plan-only. After removing the fixture source, the script requires both offline cache hits for each executed graph. The host emits check summaries, not compiled distribution artifacts. Cache keys use declared inputs, not a complete dependency trace.
- [Journal tests](journal/journal.test.ts) kill a worker after output and before acknowledgment. A new process verifies and promotes the result. Expiry after dispatch requires reconciliation. The journal does not guarantee exactly-once external effects. [Run service tests](journal/service.test.ts) check scoped watch, revocation, expiry and shutdown on a real ephemeral port.
- [Registry proof](registry/registry.test.ts) starts a disposable local registry and two host processes with separate homes. Each fetches the pinned guest and runs the planner. It checks a wrong pin, delayed request after revocation, canceled client, disconnected server and duplicate build submission after cancellation. This is not two physical machines, a distributed scheduler or proof of in-flight remote rollback.
- The [comparison](change/measure.ts) measures scripted operations. It counts a fixed prompt and simulated approvals, not human typing time or model latency. The experiment does not establish a productivity gain.

Use Ctrl+C to stop the foreground server. Remove only the dedicated fixture directory after verifying its path and retaining any wanted evidence. Remove the private browser profile if transcripts should not persist. No existing CLI, profile, source project or registry needs migration.

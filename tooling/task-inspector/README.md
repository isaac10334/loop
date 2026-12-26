# Inspect Loop task diagnostics

Use this contributor tool to compare requested operations and task availability
without executing a workspace task. The terminal and Chrome views use the same
snapshot from `loop task list --root . --json`. “Ready” means the catalog lists
no unavailability reason. It does not predict a successful build or grant access.

## Run both engines

From the repository root on Windows x64, build the candidate and prepare the
[MoonBit cache](../../crates/loop-cli/WINDOWS.md#headless-component-candidate-cli-windows-x64).
Set `LOOP_MOONBIT_TOOLS` to its absolute path. The check uses installed Chrome,
Node and Playwright. Set `PLAYWRIGHT_MODULE` to an existing Playwright `index.mjs`
if Node cannot resolve the package.

```powershell
$cli = ./scripts/build-cli.ps1
bun tooling/task-inspector/check.ts $cli
```

To check just the [requested-operations panel](requests/component/src/panel.mbt)
from the repository root, use the candidate and prepared cache. No browser,
Node or Bun is needed for this step:

```powershell
$panel = 'tooling/task-inspector/requests'
$plan = & $cli task plan build --root $panel --json -- --offline --check-cases | ConvertFrom-Json
& $cli task run build --root $panel --expect $plan.digest -- --offline --check-cases
```

Review both [cases](requests/cases.json) and the Component digest in the receipt.
A failed case leaves the previous output intact. The full check prints a fresh
output directory. It copies only the four project inputs there, scaffolds the
other projects and runs the reviewed builds. Import-free positive fixtures use
the same staged case gate. Keep the directory to replay its
`kit.json`, compare `native.json` and `chrome.json`, or view `inspector.png`.
The negative entries include incompatible and nonterminating guests. The check
also cancels a staged group, then revokes a live group while one child is stuck
on its second call. Both views must return to the built-in diagnostic without
losing the catalog.

```powershell
$kit = Read-Host 'Absolute path to kit.json'
bun tooling/task-inspector/main.ts $cli . $kit
bun tooling/task-inspector/main.ts $cli . $kit --browser
```

In the terminal use `select ready`, `select requests`, `rollback`, `status` and
`quit`. In Chrome open the printed loopback URL. Stop the server with Ctrl+C.
Refresh calls the active guest with the same snapshot. It does not reread files.

## Replay the root access check

The check above writes `request.json` beside the kit. Review both before reuse.
The request pins the ordered catalog (including requested operations and
unavailability), the `requests` panel by name and artifact hash, and the exact
expected output: `Requested operations: 10 across 3 tasks`. This checks declared
access, not exercised permissions. Keep the reviewed request to catch changes;
regenerating it from a modified checkout would accept a different catalog.

```powershell
$work = Split-Path $kit
bun tooling/task-inspector/report.ts $cli . $kit "$work/request.json" wasmtime
bun tooling/task-inspector/report.ts $cli . $kit "$work/request.json" chrome-worker
```

Compare `requestSha256` and `outputSha256` in the two JSON receipts. The host
plan IDs differ by design. Neither route builds the guest. Wasmtime uses the
candidate directly. The Chrome route translates the local kit and runs the
selected panel in a dedicated worker through the same loopback inspector.
The browser receives the catalog and prepared kit, not workspace sources.
Only import-free leaves qualify. Missing tools, changed inputs or an unexpected
answer fail the check. There is no default placement or automatic retry on a
different engine. To accept a change, review the catalog diff, panel bytes and
expected line before replacing the saved request. A hash is not a signature.

## Contribute a panel

Create a provider outside the checkout with `loop create my-panel --template panel --yes`.
Edit `component/src/panel.mbt` and `cases.json`. Build with `loop build . --offline`
from the new project and run `loop oracle target/component.wasm --project . --cases cases.json --json`.
The [WIT contract](../../contracts/task-panel/wit/panel.wit) receives counts, not
workspace paths, arguments, handles or grants. Return one nonempty plain line of
at most 512 UTF-8 bytes. Review the source and resulting Component before adding
its SHA-256 to the kit. A kit is a local JSON array, with paths relative to it:

```json
[{"name":"mine","path":"my-panel/target/component.wasm","sha256":"<64 lowercase hex digits>"}]
```

Pin the actual output of each build. Independent builds can order `diagnose`
and its canonical post-return export differently. Never reuse approval based
only on matching source. Both hosts must consume the same reviewed bytes.

The operator chooses the installed set at startup. Each selection stages a new
instance and calls it before changing the binding. Failure keeps the active
instance. Success revokes the old scope. Rollback stages the previous pinned
artifact again; it never resurrects a handle or restores guest memory. The
catalog has an independent lifetime. A kit pin checks bytes, not authorship.

## Delegate a child slot

Create a separate `loop create review --template panel-group --yes` project.
Build offline as above. Its [parent world](../../contracts/task-panel/wit/parent.wit)
borrows `extensions` during mount. The starter calls `open(2U)` once and drops
the borrow before returning. It does not know either child's name or code.
The grant-free oracle cannot supply the resource. Use the inspector to test it.

Add a parent entry alongside the two named, separately pinned leaf entries:

```json
{"name":"review","path":"review/target/component.wasm","sha256":"<parent digest>","children":["ready","requests"]}
```

Select `review` to see both diagnostics in the specified order. A group gets
one slot of exactly the configured capacity (1–4 distinct import-free leaves).
No request, a second request, wrong capacity, another group or an undeclared
import fails staging. Children start only after successful mount. Refresh calls
the same child instances. Switching away aborts outstanding calls immediately
and joins child cleanup before releasing the parent. The catalog remains a sibling.

The Rust HK1 resolver binds names, artifact hashes and ordered selections to
separate `headless.json` and `browser.json` plans in the check directory. They
represent installed contributions, not permission to activate them. The host
checks the plan before opening guests and keeps the active generation and
scope IDs in memory. Inspect **Provider history** or `status` for refusals,
committed bindings and disposal. **Cancel staging** preserves the current view.

Wasmtime runs one `loop task panel` process per instance with fuel and store
limits. Chrome uses a dedicated worker with a three-second deadline. Only the
parent adapter supplies the one borrowed resource. The browser checks translated
world and artifact pins; translation and
canonical result lifting are trusted and may allocate before output limits apply.
Use reviewed artifacts only. No Registry, source upload or browser compiler.

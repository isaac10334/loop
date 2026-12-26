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

The check prints a fresh output directory. It creates independent projects there,
previews and runs each offline workspace build with its expected digest, and
judges the good builds with the oracle. Keep the directory to replay its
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

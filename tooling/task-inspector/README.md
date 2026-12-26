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
Two negative entries deliberately target the wrong world and loop forever.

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

Wasmtime runs one `loop task panel` process per generation with fuel and store
limits. Chrome uses a dedicated worker with a three-second deadline. Both deny
imports. The browser checks translated world and artifact pins; translation and
canonical result lifting are trusted and may allocate before output limits apply.
Use reviewed artifacts only. No Registry, source upload or browser compiler.

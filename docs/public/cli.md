# CLI and configuration reference

The [Windows v0.3.0 CLI](installation.md) ships the host kits, the original `game-app` starter and the separate `authored-game` world. Check `loop --version` and `loop run --help` on the binary you actually invoke. The v0.1.1 ZIP supports host kits and `game-app`, but not authored scenes or custom WIT calls.

## Linked applications

Use the v0.3.0 ZIP and check `loop help compose`. The [filter example](../../examples/composed-filter/README.md)
builds a typed application and two interchangeable providers. From its directory,
with a hardware Vulkan adapter:

```powershell
python build.py
$p = loop compose out/filter.loop.toml | ConvertFrom-Json
$p.profile  # review component pins, bindings and WGSL before approving
loop run out/filter.loop.toml --headless --offline --approve-plan $p.sha256 --expect-host $p.hostPlans[0].planId --gpu-for app --lookup palette:exposure=17 --rgba warm.rgba
python oracle.py warm.rgba --provider warm --shader normal
```

Expect a tint of `17,8,0`, a resource retirement count of one and an exact
836-byte comparison. Output paths must be vacant. For the native window remove
`--headless` and `--rgba`, choose `hostPlans[1]` and optionally set `--frames 360
--warmup-frames 60 --target-hz 120`. `--capture-every 1` measures synchronous
readback overhead; `presented` counts API calls, not physical scanout.

To compare GPU passes on a source build with `--gpu-timing` in `loop run --help`,
add `--gpu-timing` to the approved `--gpu-for app` run. Omit both `--rgba` and
`--capture-every`. Read `gpuTiming` for headless runs or `presentation.gpuTiming`
for a Windows desktop run. Use `--frames 360` to give asynchronous samples time
to arrive. Headless runs default to one frame and omit `--warmup-frames`.

Check `timestampQueries` and `droppedSamples` before comparing `pipelines[].gpuUs`
by program pipeline index. Unsupported devices still report host costs.
Timing uses four asynchronous readback slots and samples up to 64 passes per
batch. Each distribution retains up to 16,384 recent values. `queryBytes`
counts timestamp data separately from image capture. Compare `uploadUs`,
`queueWaitUs`, `submitUs` and `frameCpuUs` alongside GPU time. `presentWaitUs`
is null for headless runs. A desktop present call cannot confirm scanout.

### Run a reviewed profile by name

To reuse a local desktop launch, preview its exact scope first. This example uses
both grants required by the filter. Omit grants your application doesn't import.

```powershell
$scope = @('filter', 'out/filter.loop.toml', '--gpu-for', 'app', '--lookup', 'palette:exposure=17')
$review = loop profile preview @scope | ConvertFrom-Json
$review | ConvertTo-Json -Depth 20
# Only after reviewing the paths, pins, desktop host and grants:
loop profile approve @scope --approve $review.approval
loop run --named filter
loop profile inspect filter
```

Preview and approval don't launch the application. To pin a headless run, include
`--headless` in the scope before preview. A named run works offline from another
directory. It accepts no overrides and doesn't consult project configuration.
Use `loop profile replay filter --save` to write a new response on success. Pass
its printed path explicitly with `loop profile replay filter --restore PATH`;
only restore bytes you trust the application to handle. Nothing restores automatically.

The local account controls these records. Keep its data directory private and
outside repositories. Records under `.loop-user/linked-v1` in `LOCALAPPDATA`
(Windows) or `HOME` (other platforms) contain paths and lookup values in plain
text. Checksums detect changes, not forgery by programs running as you. CI may
not approve or replay. A changed CLI, profile, binding or dependency requires
review. Use `loop profile revoke filter` before approving a replacement. Revocation
blocks future launches and leaves saves intact. Ordinary runs continue.

### Allow pointer capture on Windows

For an application that imports [the pointer interface](../../crates/loop-host/README.md#relative-pointer-input),
add `--pointer-for app` to the desktop scope **before** preview and approval.
Replace `app` with the importing component ID. Check the importer, host, paths
and pins in the preview. Run the approved name, then click in the window when
the application prompts you. The application must request capture on that
press. Escape or switching away releases the cursor. Returning requires a
fresh click. Direct and headless runs cannot capture the pointer.

### Allow controller input on Windows

Add `--controllers-for app` alongside `--gpu-for app` in the named desktop
scope before preview and approval. Use the ID of the component that imports
the [controller interface](../../contracts/runtime/wit/runtime.wit) for
`--controllers-for`. Check `controllersFor` in the preview. Only the focused
window receives controller input. Direct and headless runs have no access.
Pointer capture requires its own flag.

### Withdraw desktop input access

Use `loop profile revoke NAME` to withdraw the entire approval. A named run
with either input grant checks its record about every 100 ms while the event
loop runs. It exits on observed revocation. A blocked guest or driver can
delay that check.

### Edit shaders while the window stays open (Windows)

Use a trusted working copy. Anyone who can write the watched program can
supply GPU code for this session. A normal named launch never watches files.
Start with the unchanged desktop profile approved above:

```powershell
$dev = loop profile develop filter | ConvertFrom-Json
$dev.scope  # check the absolute program path and limits
loop profile develop filter --approve-dev $dev.approval
```

After `ready`, change the inline WGSL in the watched program and save.
Loop stages only changed pipelines, then switches them between frames.
Invalid WGSL or a layout change leaves the previous pipelines running.
Restore the previous shader sources to switch back without recompilation.
Neither switch rewinds application state or resident buffer contents.

Standard error carries one JSON event per observed edit. `observedToPresentUs`
measures from the file check to queue presentation, not physical scanout.
Rapid writes can coalesce. Close the window or revoke the name from another
terminal to end development. Restore the pinned bytes before a normal run,
or update the profile pins and review a new approval. Shader mode doesn't
build sources or replace Components.

### Try a replacement Component (Windows)

Start with a second copy of the approved bundle in a trusted staging directory.
Use this mode only for an application whose frame response is a complete
checkpoint, including the data needed to recreate GPU resources. Both versions
must implement the same protocol: the first eight bytes are the agreed ASCII
letters or digits, and the guest must reject incompatible checkpoint contents.
The tag below is an example, not a format Loop adds to the guest.

```powershell
$stage = @('filter', '--staged-profile', '.\stage\filter.loop.toml', '--state-tag', 'SCENE001')
$dev = loop profile develop @stage | ConvertFrom-Json
$dev.scope
loop profile develop @stage --approve-dev $dev.approval
```

This authorizes new root code to receive the existing grants and tagged state.
It doesn't authorize a build command. Write the new root artifact to staging,
then atomically replace the staging profile with its updated digest. Keep all
filenames, bindings, dependencies and the GPU program unchanged.

Loop tries one frame in a separate instance using the last committed response.
A failed trial or `reset-required` leaves the current instance running. To roll
back without recompiling, stage the previous bundle again. It resumes where it
stopped, **not** at the latest state of the replacement. This mode neither
reads production saves nor changes their verification rules.

### Rebuild the staged root from Rust (Windows)

In a second terminal, point `stage` at a trusted Cargo project whose root package
builds one `cdylib`. Prepare the `wasm32-wasip2` target, lockfile and cached
dependencies first. Keep the approved bundle, staging copy and sources separate.

```powershell
$build = @('filter', '.\source', '--staged-profile', '.\stage\filter.loop.toml',
           '--cargo', (rustup which cargo), '--rustc', (rustup which rustc))
$review = loop profile stage @build | ConvertFrom-Json
$review.scope | ConvertTo-Json -Depth 8
# Only after reviewing the paths, tool hashes, lockfile and build authority:
loop profile stage @build --approve-build $review.approval
```

Each approved invocation runs one frozen, offline release build. The approval
covers the recipe, **not** source edits, Cargo configuration or the environment.
Native build scripts inherit your account's access, including network access.
Use trusted tools and code in an environment without secrets. Review again after
changing the manifest, lockfile, tools, named approval or paths.

A failed compile leaves the staging copy alone. Loop checks the linked candidate
and grants before replacing the staged root, then commits the profile last. Use
one writer. If interrupted between replacements, restore the staging copy from
the approved bundle. `changed: false` means the linked bytes were unchanged.
A changed digest confirms staging, not a successful frame. Check the development
window's `applied` or rejection event separately.

### Link without launching

`loop compose PROFILE --output linked.wasm` links without executing the guest.
See the [profile format](../../crates/loop-host/README.md) and [GPU program](../../crates/loop-host/src/runtime/graphics/README.md).
`loop task plan NAME --root DIR --json -- OPTIONS` also accepts a literal
`local:component@1` binding in `loop.tasks.json`. Use `task run` with the same
options and `--expect DIGEST` before `--`. The digest detects drift; the caller
still supplies grants. On a plan mismatch, inspect the new bytes; never silently
approve a replacement. Use `--write-state NEW` and `--restore-state FILE` only
with the application's own compatible bytes. Preserve the previous snapshot.
For legacy replay, keep the original manifest, brush, trace, scope, checkpoint
and exact Component. `loop run PROJECT --headless --offline --component-file FILE
--component-sha256 HEX --scope NAME --checkpoint SAVE --trace SUFFIX` bypasses
Cargo. A composed response is not a legacy checkpoint.

### Distribute a Component without an installer

Give the recipient your WIT, the Component and a UTF-8 `kit.json` alongside it.
For example, replace each placeholder below with a lowercase 64-digit SHA-256.

```json
{
  "schema": 1, "name": "ink", "version": "1.0.0", "target": "wasm32-wasip2",
  "contract": "press:sheet/colors@1.0.0", "toolchain": "rustc 1.98.0",
  "sourceSha256": "<source archive>", "lockSha256": "<Cargo.lock>",
  "providers": [{"id":"ink", "kind":"component",
    "files":{"ink.wasm":"<component>", "sheet.wit":"<contract>"}}]
}
```

Package version is SemVer. Contract is an exact versioned WIT interface.
Use portable relative paths (no links), one owner per file, up to 32 provider IDs
and 512 files. Kinds are `component`, `cargo`, `npm`, `native-executable` and
`development-planner`. Only named files are copied. Source, lock and toolchain
claims are **not** verified provenance. Check them and the recipient's expected
manifest hash independently; an embedded digest cannot establish trust.

To send all named files together, run `loop assembly pack kit.json ink.loopkit`.
This creates a new file and reports both SHA-256 values. Give the recipient the
manifest hash through a trusted channel. The transport reserves `kit.json` at
the root, preserves the exact manifest bytes, and limits both the encoded file
and the combined provider files to 16 MiB each.

As the recipient, run `loop assembly unpack ink.loopkit INBOX --manifest-sha256 HEX`
with an existing private inbox outside any project or active store. The result's
`manifestPath` points into a fresh directory. Use it in place of `kit.json` below.
Extraction does not stage, activate or run the package.

```powershell
$copy = loop assembly preview-stage kit.json --store $slot | ConvertFrom-Json
$copy.manifest  # compare the files and manifestSha256 with your trusted pins
$stored = loop assembly stage kit.json --store $slot --approve $copy.approval | ConvertFrom-Json
# The old selection is unchanged. You can review the stored copy offline later.
$change = loop assembly preview-activation $stored.manifestSha256 --store $slot | ConvertFrom-Json
$change.changes  # inspect both manifests and the target before selecting
loop assembly activate $stored.manifestSha256 --store $slot --approve $change.approval
loop assembly active --store $slot
# After an upgrade, inspect the previous selection and request fresh consent:
$back = loop assembly preview-rollback --store $slot | ConvertFrom-Json
loop assembly rollback --store $slot --approve $back.approval
```

For a [workshop kit](../../examples/kit-workshop/README.md), you can replace
`preview-stage` with a pinned search. Save your own `requirements.json` with the
manifest hash from a trusted channel, not from the download being checked:

```json
{"schema":1,"manifestSha256":"<reviewed SHA-256>","target":"x86_64-pc-windows-msvc",
 "contract":"filter:tones/palette@1.0.0",
 "providers":{"native":"cargo","web":"npm","portable":"component"},
 "locks":["native/Cargo.lock","web/package-lock.json"]}
```

```powershell
$copy = loop assembly resolve requirements.json 1.0.0/kit.json 1.1.0/kit.json --store $slot | ConvertFrom-Json
$copy.manifestPath  # use this instead of kit.json in the stage command above
```

Exactly one of up to 32 local manifests must match. The host checks the declared
target, contract and complete provider set. It verifies `lockSha256` against the
sorted compact JSON map of lock paths to file hashes and `sourceSha256` against
the map of all other files, then checks the files. This format differs from a
single archive digest. Cargo and npm still validate their own dependency graphs.
Resolution neither verifies a publisher nor proves the declared WIT interface links.

The two reviews authorize different operations. To copy and select together,
use `assembly preview` with `assembly install` instead. Neither path runs a
provider or grants it access. If the selection changes, review again.

Use a private operator-controlled directory per slot. Copy reviewed bytes from
`active.directory` to a fresh application bundle, bind the exact interface and
pin the file in its profile. `assembly revoke --store DIR --generation N` disables
new resolutions, not copies or existing instances. For real package managers see
the [kit workshop](../../examples/kit-workshop/README.md). For development jobs
use the [operator profile](../../examples/development-host/README.md). Neither
installing a package nor approving a build grants application access.

## Rust game host and desktop commands (no JS prerequisite)

| Task | Command |
| --- | --- |
| Scaffold native wgpu game host | `loop create <path> --template game --language rust --yes` |
| Inert inspection (manifest, locks, pinned tools, receipts) | `loop inspect <path> --json` |
| Consent to pinned tools + run build DAG | `loop build <path> --approve-tools [--offline] [--release]` |
| Run native wgpu viewport + semantic Loop UI | `loop run <path> [--instance <name>] [--smoke] [--screenshot <png>] [--measure direct\|hud]` |
| Run deterministic headless replay | `loop run <path> --headless --scope <id> [--trace <file>] [--checkpoint <file>] [--save-checkpoint <file>] [--offline]` |
| Capture authored ticks without a window (Windows Vulkan hardware) | `loop run <path> --headless --trace <file> --offscreen <new-dir> --capture-ticks 0,1@800x480 [--trace-sha256 <hex>] [--capture-hud]` |
| Record an authored viewport (Windows Vulkan hardware) | `loop run <path> --scope <id> --record-interaction <new-dir> --record-frames 240 --sample-every 10 [--input-script <file>] --json` |
| Profile scripted authored frames (Windows Vulkan hardware) | `loop run <path> --record-interaction <new-dir> --input-script <file> --record-frames 32 --profile-authored no-capture\|capture --json` |
| Verify the interaction without a window | `loop run <path> --scope <id> --headless --replay-interaction <dir> --interaction-sha256 <manifest-hex> --json` |
| Stop one named instance | `loop stop <instance> --root <path> --json` |
| Scaffold WebView2 desktop starter | `loop create <path> --template desktop --language rust --yes` |

`--template game --language rust` creates a `game-app` project with a built-in renderer. For [authored scenes](https://github.com/isaac10334/loop/blob/v0.3.0/crates/loop-cli/WINDOWS.md#supply-your-own-game-scene), select `loopkit:game/authored-game@0.1.0` and implement both simulation and viewport. Games use the embedded host; omit `--host` and `--host-source`. The native `wgpu` viewport requires hardware Vulkan and never falls back to a web window. Ordinary headless replay checks state, not pixels. Capturing or verifying frames needs a GPU even without a window. Compare timing with and without capture separately.

`--template desktop --language rust` uses WebView2 (`wry`). `--kit native` selects the private TypeScript `@loop-kit/host-native` kit.

## Call your own WIT world without host access

Use the [v0.3.0 CLI](installation.md) and check that `loop run --help` lists `--wit-input`. You need Rust 1.98.0 with `wasm32-wasip2` to build a guest. You don't need a Loop checkout or a JavaScript runtime.

For example, put a Rust `cdylib` named `batch-check` in `component/`. In `component/wit/contract.wit`, declare the interface and world in one file:

```wit
package example:checks@1.0.0;
world validator { export check: func(count: u32) -> u32; }
```

Implement `check` to add one. Select that same contract in the project's `loop.toml`:

```toml
version = 1
name = "batch-check"
type = "component"
source = "component"
language = "rust"
host = "embedded"
bindings = "example:checks/validator@1.0.0"
grants = "none"

[runtime]
wit = "component/wit/contract.wit"
world = "validator"
max_fuel = 30000000
wasi = "trap"
```

`grants = "none"` gives the guest no host capabilities. The world must declare no imports. The default `wasi = "deny"` also rejects any imports in the binary. Use `"trap"` only when the Rust adapter retains unused WASI imports. Before instantiation, the host rejects unsupported import shapes, including lists whose elements require extra aggregate allocations. Calling any admitted import traps, even for a clock read. Neither mode supplies files, environment variables, network access or Notes. **Build only trusted projects.** Cargo and build scripts run as you. `--offline` freezes Cargo resolution and requires a prepared lockfile and dependency cache. It does not sandbox build scripts.

Save `{"export":"check","args":{"count":41}}` as `call.json`. For an independent check, save this as `cases.json`:

```json
[{"call":{"export":"check","args":{"count":41}},"expect":42}]
```

From the project directory, with the cache prepared:

```powershell
loop build . --offline
loop run . --offline --headless --wit-input call.json --max-fuel 20000000 --json
loop oracle component/target/wasm32-wasip2/debug/batch_check.wasm --project . --cases cases.json --out verified.json --json
```

Look for `receipt.observation.result` equal to `42` and `receipt.passed` equal to `true` respectively. Change `expect` to `43` and run the oracle again **without** `--out`. It reports the observed result and exits unsuccessfully. `--out` requires a new path. The oracle reads an existing Component and never runs Cargo. Use the same candidate, cases, WIT and fuel setting to compare receipt digests. `--max-fuel` can lower the manifest ceiling, never raise it.

For an interface export, use its WIT identifier and `#function`, such as `example:checks/batches@1.0.0#verify`. Pass records as objects with exact WIT field names, lists and tuples as arrays, enums as strings, and variants or results as single-key objects (`{"ok":42}`, `{"err":"too-large"}`). Use `null` for no payload or an absent option, and `{"some":value}` for a present option. Preserve 64-bit integers with a lossless JSON reader. This profile supports synchronous data functions only. It does not supply resource handles, streams or callbacks.

## Host-kit commands

| Task | Command |
| --- | --- |
| Scaffold | `loop create <path> --kit browser\|native\|headless\|literal --yes` |
| Static inspection | `loop inspect <root> --json` |
| Verify saved plan / snapshot | `loop inspect --plan <plan.json> --json` / `loop inspect --snapshot <snapshot.json> --json` |
| Trusted evaluation | `loop inspect <root> --config loop.config.ts --evaluate-config --trust-local-config --target <id> --json` |
| Run | `loop run <root> --config loop.config.ts --trust-local-config --target <id> --instance <name>` |
| Develop | `loop dev <root> --config loop.config.ts --trust-local-config --target <id> --instance <name>` |
| Build | `loop build <root> --config loop.config.ts --trust-local-config --target <id>` |
| Stop | `loop stop <instance> --root <root> --json` |
| Restart | `loop restart <instance> --root <root> --trust-local-config --json` |
| Pinned CLI plugins | `loop plugin --store <dir> install\|list\|inspect\|verify\|enable\|disable\|remove\|run ...` |

Create does not install dependencies. Review the generated project and prepare a frozen lock before evaluation. A project with several targets requires explicit target selection. Run/dev stay in the foreground; stop from another terminal or use the normal termination signal. JSON success is emitted after shutdown; startup information appears on stderr.

The `literal` starter (`loop create <path> --kit literal --yes`) requires no Bun and generates no executable `loop.config.ts`. It writes `loop.package.json` and `loop.lock.json`, verified natively by `loop-core` during `loop inspect <root> --json` (failing closed with `E_STALE_LOCK` when declared sources drift from the lock).

The renderer-free `headless()` kit is configured through `@loop-kit/host`, not the legacy `--headless` flag. It supports run/dev/stop/restart; `dev` does not yet watch sources, and standalone build returns `E_BUILD_UNSUPPORTED`. `loop create <path> --kit headless --yes` creates a renderer-free service starter; it does not install dependencies. See [headless composition](composition.md#run-without-a-window).

Static inspect reads literal metadata (`loop.package.json`, `loop.lock.json`, `--plan`, `--snapshot`) natively in Rust without Bun and without importing config. Evaluation, run, dev and config-mode build execute same-user trusted code. Use `--trust-local-config` once, or add `--remember-here` to save that specific approval and `--use-remembered` on a later invocation to recheck it. This is not blanket trust. `--port` and `--profile` select resources; they do not authorize guest operations.

## Pinned import-free CLI plugins

`loop plugin --store <dir>` manages content-addressed, import-free `invoke-v1` Wasm Components without Bun:

- `install <component.wasm> --sha256 <64-hex> [--name <alias>] [--enable]` verifies bytes and ABI, stores the artifact, and records it without activating it unless `--enable` is passed. Duplicate aliases for different digests fail closed (`E_PLUGIN_CONFLICT`).
- `list` and `inspect <sha256|name>` report stored metadata, activation state, and integrity without executing guest code.
- `enable <sha256|name>` and `disable <sha256|name>` explicitly control activation; named `run <name>` requires activation, and `disable` blocks both name and digest execution (`E_PLUGIN_DISABLED`).
- `remove <sha256|name>` deletes the artifact and registry entry.

## Configuration files

| File | Purpose |
| --- | --- |
| `loop.config.ts` | Trusted versioned kit/plugin/target composition. One default export from `defineConfig`. |
| `loop.package.json` | Literal source inventory and pinned source dependencies. Does not execute code or issue grants. |
| `loop.lock.json` | Literal project lock pinning `sourceSnapshotDigest` and optional plugin pins for no-Bun static verification. |
| `package.json` and dependency lock | Installed package versions/tool inputs; installation is explicit. |
| `loop.toml` | Existing legacy Component application format; not silently merged with typed config. |

Paths resolve from the explicitly selected project/config root, not arbitrary parent discovery. Unknown required schemas/fields reject. Config imports, source inventory and dependency locks must agree; do not work around currency checks with private source imports.

## Opt in to an exact development CLI version

For config-mode `loop dev`, place `.loop-cli-version` directly in the explicit
project root with one exact numeric version, for example:

```text
0.3.0
```

Only `X.Y.Z` is accepted (no leading zeroes, ranges, `v`/`=` prefixes, suffixes,
comments or spaces); one final LF or CRLF is allowed. The UTF-8 file is limited to
128 bytes and must be a regular non-link file. It is inert: Rust reads it before
resolving or running Bun, starting a worker or evaluating trusted config. A
malformed/unreadable file or mismatch fails closed with exit 2. Diagnostics name
the required and actual versions and the current executable path; a match is
reported on stderr, leaving `--json` stdout unchanged. A match still requires
`--trust-local-config` before evaluation.

The file is optional: absence keeps old-project behavior. Only the explicit root
is checked, never ancestors or dependencies. This guard does not apply to run,
build, inspect, restart or legacy `loop.toml` operations. Legacy `host_version`
selects the generated host crate; it does not pin the CLI. The v0.3.0 ZIP includes
this guard; older binaries may ignore the file. Check the actual command path.
To resolve a mismatch, invoke a compatible binary by explicit path or
correct PATH; change the project pin only after reviewing compatibility.

An exact version is a compatibility check, not executable artifact or source
identity. Different builds may report the same version. Record the executable's
SHA-256, source revision and build recipe separately when exact bytes matter.
This check grants no config trust or guest authority and offers no protection
against malicious same-user file replacement races.

For browser development, a printed listening URL means the local server is
listening, not that a browser connected or the application is ready. The browser
kit uses Bun for its evaluator, bundling and development server; it is not a Vite
server and does not imply Vite's HMR behavior.

## Errors and recovery

Config-mode JSON errors carry diagnostic code/message. Exit codes distinguish invocation/schema (2), trust (3), tool/runtime/build (4), conflict/busy/stale (5) and protocol (6). Clap syntax/help may exit before the JSON handler. Preserve the diagnostic code before deciding whether to retry. Legacy errors retain their existing stderr/exit behavior.

For a live browser application, keep its tab open until `loop stop` succeeds. An abruptly closed tab may never acknowledge disposal. If cleanup fails, inspect the instanceâ€™s launch record and any outstanding effects before recovery. A retained reservation is not proof that the application is still running or safe to replace.

Noncooperative trusted hooks may delay cleanup. Restart requires fresh config trust before stopping the old instance. Source replacement that needs new imports can require a restart; a failed build must not be treated as a successful replacement.

## Legacy application route

```powershell
loop create hello --template desktop --language rust --yes
loop run hello --headless --actions refresh,increment
loop build hello --release
```

These are legacy `loop.toml` commands, not arbitrary Component-world execution. Native `loop run hello` without `--headless` opens a WebView2 window. The v0.3.0 desktop starter pins `loop-host` at `0.3.0` for generated host builds. Ordinary generated-host runs use the CLI's embedded runtime. The separate `--kit native` route requires a reviewed private `@loop-kit/host-native` artifact, not a public npm install.

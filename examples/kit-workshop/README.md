# Fork a palette provider without changing the app

This workshop runs one `filter_app.wasm` with three implementations of
`filter:tones/palette@1.0.0`. You can copy this directory outside the checkout.
The only other inputs are public WIT, a built [filter profile](../composed-filter/README.md)
and a trusted Loop CLI with `assembly` and GPU support.

## Compare releases before execution

Start with the [local release diff and pins](#prepare-and-review). The trust
basis here is the operator's review of the local sources, tools and generated
files. A digest alone cannot authenticate a publisher. The kit target records
the build machine's Rust triple. Check the actual execution target separately.

| Target and binding | Review before approval | Expected work | Observed in the two-consumer runs |
| --- | --- | --- | --- |
| Component · stock CLI | [Profile](portable.py) binds `app` to `palette`. Only `app` gets GPU and only `palette` gets lookup. Compare profile and Wasm pins. Both external locks stay fixed. | Recompose the pinned guests without rebuilding them. | [1.1 → 1.2 → 1.1](#upgrade-only-the-portable-provider) changed only the portable group. All six GPU frames matched 209 pixels each. |
| Cargo · Wasmtime 48 | [Generated bindings](native/src/main.rs) use a typed resource table. Check the path dependency, WIT files and `Cargo.lock` against the manifest. | Build once per release. Expect only the two local crates to rebuild on the fork. | [1.0 → 1.1 → 1.0](exercise.py) rebuilt `workshop-host` and `workshop_palette` for B. A reused both checked executables. |
| npm · Chrome / Jco | [JS imports](web/host.mjs) use the pinned app's unversioned Jco names. Compare tarball SHA-256, lockfile SHA-512 and both package members with reviewed files. | Unpack the locked module and translate the same app on each launch. No provider compilation. | [Offline Chrome](chrome.mjs) ran the [same five launches](exercise.py) as Cargo. The uploaded tint and reply agreed with Cargo and Node. |

The two trusted adapters observe commands; they do not render. The native
provider and npm module are trusted code. Only the guest is confined. Neither
adapter supplies ambient WASI services. The host supplies `exposure = 17`.
Both adapters give the guest a batch observer and supply the lookup through
trusted code. These callbacks impose no sandbox on the native or JS provider.

In each exercise A advances through generations 1, 2 and 3 (warm, cool,
warm). Each frame retires one preset. Staging and refused approvals leave
the selection intact. Revoking generation 3 blocks A's next resolution.
B still runs at generation 1, warm for the Component exercise and cool for
the adapters. The [assembly tests](../../crates/loop-host/tests/assembly.rs)
also cover competing approvals, partial copies and tampered snapshots.
The [Wry and browser starter runs](#compare-the-provider-graph-before-activation)
exercise the status plugin independently of these palette adapters.

## Compare the provider graph before activation

The [binding proof](binding-proof.mjs) uses the guest digests from the
[measurement example](../measure-provider/README.md) and two real starter
plans. It selects Rust for the desktop project and TypeScript for the browser,
then reverses each selection and restores it. The [fixture](binding-fixture.mjs)
reads actual Component imports and exports with wasm-tools. Its two intermediate
Components trap on startup. Discovery cannot rely on running either one.

First prepare the SDK, CLI and measurement output as described in the
[guest guide](../measure-provider/README.md). In PowerShell from the repository
root, supply absolute paths for `PLAYWRIGHT_MODULE` and `CHROME_EXECUTABLE`.
Run on a Windows desktop with WebView2 and PowerShell 7. Use a new private
directory outside the checkout. The test opens actual Wry windows and only
operates on its own processes.

```powershell
$cli = ./scripts/build-cli.ps1
$stage = Join-Path ([IO.Path]::GetTempPath()) ("providers-" + [guid]::NewGuid())
./scripts/test-provider-bindings.ps1 -Binary $cli -Measures $out -Output $stage
```

The test packs the built SDKs and extracts the local archives into disposable
projects offline, with package scripts disabled. Only the native test gets
the private bridge package. The [trusted status plugin](../../crates/loop-cli/templates/kits/status.ts)
counts independently in each launched instance. Check `apps/wry/result.json`
and `apps/browser-result.json` for profile contention, sibling survival,
a fresh epoch and joined teardown. Chrome checks keyboard input at 390 px
and pointer input at 1440 px. The browser and native plan files identify
the registered service and module digests.

`bindings.json` records the receipts compared in the native CLI, Node and
offline Chrome. Inspect each project's `upgrade.lockDelta` and `rollback.lockDelta`
for the two reversed dependency pins. Removing a right requires a restart
(`restart.grantDelta`). Changing the runtime requires a rebuild. Application
slots are explicit workshop policy on top of the observed starter modules.
The trusted status provider runs in the actual applications. The measurement
guests run separately in Wasmtime and Chrome. A successful binding preview
neither loads them nor performs a live swap. Keep the private test directory
until you have inspected the receipts, then discard that directory.

## Prepare and review

Use Python 3.11+, Rust 1.98 with the locked Wasmtime crates cached, Node 24,
npm 11 and Jco 1.15.2 on `PATH`. The workshop uses offline Cargo and npm, no
npm lifecycle scripts, and an isolated npm cache. As with any Rust build, review
crate build scripts and procedural macros. Use a new private local directory
outside the project, with no concurrent writers. From this directory:

```sh
python -B prepare.py WORK ../composed-filter/wit ../composed-filter/out/filter.loop.toml
```

Use the default warm profile. Preparation copies its pinned files and WIT,
forks the two source providers, asks Cargo and npm to resolve the local packages,
and prints each release's `kit.json` SHA-256. Inspect `WORK/fork.diff` for the
exact source, Cargo lock, npm integrity and tarball changes. The manifests pin
each file individually. `lockSha256` hashes the sorted compact JSON path-to-hash
map of the two lockfiles; `sourceSha256` covers the complementary map. These and
the recorded tool versions are author claims, not signatures.

Preview one candidate without installing it:

```sh
loop assembly preview WORK/1.0.0/kit.json --store WORK/review
```

Review the host and provider source, both manifests and locks, the app, shaders
and profile before authorizing execution. A preview's `approval` only authorizes
the corresponding CLI state transition when supplied by a trusted caller. It is
bound to that store, generation, action and candidate. It is **not** either of
the manifest hashes below.

## Run the two-consumer exercise

Replace `CLI` with the path to the reviewed executable. Supply the two reviewed
manifest hashes in version order. The flag authorizes building and running both
kits, including the GPU and lookup grants, and exercising the stores below.

```sh
python -B exercise.py WORK --loop CLI --trust-kits V1_SHA256 V2_SHA256 --chrome
```

For `--chrome`, supply an existing Playwright installation (`PLAYWRIGHT_MODULE`
may name its entry file) and installed Chrome (`CHROME_EXECUTABLE` optional).
The page runs locally with requests fulfilled by Playwright. Omit the flag to
run Node without the Chrome check.

1. Consumer A selects 1.0.0. A bad approval and replay of the used approval
   must fail. Only after selection does the exercise build a private copy.
2. Editing a provider after preview must fail the pin check without replacing
   A. The script restores the edit. Consumer B cannot reuse A's approval and
   selects 1.1.0 with its own. Cargo must rebuild only the host and provider.
   Each first build saves a separate executable keyed by the reviewed kit hash.
   Later launches recheck its SHA-256 instead of running the shared Cargo
   output path, which another version may have overwritten.
3. A stages 1.1.0, rejects a stale activation, then activates and rolls
   back with separate fresh approvals. An
   intentional break in the editable v1 source must not affect the restored
   snapshot. A stale generation cannot revoke it. Revoking the current
   generation blocks new resolutions of A; B still runs.

A's trusted replies are `[17,8,0,1,0,0,0]` → `[0,8,17,1,0,0,0]` → original.
B stays on the fork. The last four bytes count one retirement. The portable path
stays warm. `WORK/evidence.json` records actual selections, refused operations,
rebuilds and responses. Use a new work directory to repeat. This is a local
snapshot exercise, not a remote registry, cryptographic provenance service or
way to stop already running native code.

## Upgrade only the portable provider

Use a fresh `WORK` and the [filter build tools](../composed-filter/README.md#build-and-swap).
Keep the warm build in `out`. Copy it to a new directory and let the filter
builder generate the cool profile from the same guests, without recompiling.
From the workshop in PowerShell:

```powershell
$f = '../composed-filter'
Copy-Item "$f/out" "$f/cool-out" -Recurse
python -B "$f/build.py" --skip-build --out "$f/cool-out" --provider cool
python -B prepare.py WORK "$f/wit" "$f/out/filter.loop.toml" --cool-profile "$f/cool-out/filter.loop.toml"
```

Compare 1.1.0 with the new local 1.2.0. Only the portable profile and palette
Component should change among the pinned files. Review both profiles, guests,
program and the CLI before supplying **those two** manifest hashes. This grants
GPU access to `app` and `exposure = 17` to `palette` for six offline runs.

```sh
python -B portable.py WORK --loop CLI --trust-kits V2_SHA256 V3_SHA256
```

The exercise resolves and stages exact pins in two private stores. It rejects
a changed profile and an old activation approval. A runs warm → cool → warm
with the editable warm guest corrupted during restore. After A's revocation,
B stays warm at its original generation. Each run
composes the active snapshot, checks one retirement and compares all 209 pixels
with the independent CPU oracle. See `WORK/portable-runs/evidence.json` and the
adjacent readbacks. A GPU is required. If running outside the checkout, pass
`--oracle` with the path to the trusted [oracle](../composed-filter/oracle.py).

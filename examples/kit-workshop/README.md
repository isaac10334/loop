# Fork a palette provider without changing the app

This workshop runs one `filter_app.wasm` with three implementations of
`filter:tones/palette@1.0.0`. You can copy this directory outside the checkout.
The only other inputs are public WIT, a built [filter profile](../composed-filter/README.md)
and a trusted Loop CLI with `assembly` and GPU support.

| Host | Provider | What the run checks |
| --- | --- | --- |
| Rust / Wasmtime 48 | Cargo path dependency `workshop-palette` | Generated WIT bindings, a typed resource table and the tint in the submitted batch |
| Node or Chrome / Jco | `workshop-palette` installed by npm from a locked local tarball | The translated app constructs, calls and disposes the JS resource; its uploaded tint matches the reply |
| Stock `loop run` | The original warm Wasm Component | Real headless GPU work, a separate lookup grant and the same app reply |

The two trusted adapters observe commands; they do not render. The native
provider and npm module are trusted code. Only the guest is confined. Neither
adapter supplies ambient WASI services. The host supplies `exposure = 17`.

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

1. Consumer A installs 1.0.0. A bad approval and replay of the used approval
   must fail. Only after selection does the exercise build a private copy.
2. Editing a provider after preview must fail the pin check without replacing
   A. The script restores the edit. Consumer B cannot reuse A's approval and
   installs 1.1.0 with its own. Cargo must rebuild only the host and provider.
   Each first build saves a separate executable keyed by the reviewed kit hash.
   Later launches recheck its SHA-256 instead of running the shared Cargo
   output path, which another version may have overwritten.
3. A upgrades and rolls back with a fresh `preview-rollback` approval. An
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
an old activation approval, then runs A warm → cool → warm using fresh activation
and rollback approvals. B stays warm at its original generation. Each run
composes the active snapshot, checks one retirement and compares all 209 pixels
with the independent CPU oracle. See `WORK/portable-runs/evidence.json` and the
adjacent readbacks. A GPU is required. If running outside the checkout, pass
`--oracle` with the path to the trusted [oracle](../composed-filter/oracle.py).

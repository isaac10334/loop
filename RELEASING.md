# Using and releasing Loop Kit

For published versions and install commands, see [installation](docs/public/installation.md).
The five public npm packages are `@loop-kit/capabilities`, `@loop-kit/host`, `@loop-kit/ui`,
`@loop-kit/host-browser`, and `@loop-kit/component-polyengine` (while
`@loop-kit/host-native`, `@loop-kit/scripting`, and `@loop-kit/workspace` are
`private: true`). The three publishable Rust crates are `loop-core`, `loop-captp`,
and `loop-host` (while `loop-cloud` and `loop-cli` are `publish = false`). This
is a source inventory, not publication evidence. Source capability IDs and WIT
versions are independent of npm versions and must remain compatible.

Build and publish order comes from the manifests via `tooling/packages.ts`:
capabilities precedes host; host and ui precede host-browser; ui precedes
component-polyengine. For Rust crates, `loop-core` precedes `loop-host`, and
`loop-captp` is independent. UI has no React dependency or peer.
All public packages ship ESM JavaScript, declarations and maps with referenced
source, README, dual licenses and repository metadata.

## Runtime qualification

For 0.4.0, LK-207 depends on the runtime evidence in LK-216. Before promotion, repeat
the following checks on the frozen candidate. A changed binary, SDK, provider
or shader pin invalidates the affected evidence. Record the exact hashes,
commands, grants, adapter, driver, quality settings, route seed and raw timing
series. Keep private consumer assets and traces outside the repository.

1. Install outside the checkout. Compare the released 0.3.0 defaults and the
   candidate on the same machine, with the same inputs and quality. Run two
   independent applications through the stock host. Reject regressions in
   default limits, grants, output, save compatibility, memory or frame pacing.
   Establish repeat-run variance before comparing costs. Recheck rollback.
2. Run a moving 1920×1080 desktop route on an RTX 3060 with a 100–200 MB
   scene. Edit at 6.25 cm resolution, traverse changing visibility, separate
   moving pieces and return. Save, restart and verify the edit. Replay the
   same 120 Hz simulation inputs headlessly and compare checkpoints. Exercise
   focus loss, controller removal, spatial sound, failed hot reload and
   device recovery in separate fault runs.
3. Measure at least three complete warm traversals. Each must meet p95
   ≤16.7 ms and p99 ≤33.3 ms for presented frame intervals, including stalls.
   Report missing frames, missed deadlines, CPU, fuel, upload, per-pass GPU
   time where available, queue and present waits, peak memory and cold start
   through first interaction. Keep capture off during timing. Record selected
   frames separately. Offscreen throughput cannot establish presentation.
4. Prove bounded fallback on a restricted adapter with reduced formats,
   direct draws and stereo output, or a typed refusal for missing required
   features. Verify denial, cleanup and unchanged defaults. Reduced quality
   cannot substitute for the desktop trial. Browser visual parity, sustained
   120 fps presentation and higher resolutions are stretch goals.

Record the candidate receipt against LK-216 and recheck it at LK-207.
Missing hardware, an unexplained regression or an incomplete route blocks
qualification. This gate grants no permission to publish.

### Compare staged Windows CLIs

Use [runtime_trial.py](scripts/runtime_trial.py) from the checkout with Python
3.11 or later. Prepare the [resident Tidefall](examples/tidefall/README.md)
and [sandstone](examples/composed-volume/README.md) profiles first. Review
both programs, Components and import bindings. Staging runs the supplied
executables for version and plan inspection. Use only trusted local files.

Set $baseline and $candidate to absolute paths to the two loop.exe files,
$driver to the observed driver version and $work to a fresh directory outside
the checkout. Use verified release bytes for the baseline. A version string
alone cannot establish release provenance. Add one --artifact PATH per separate
SDK or provider file to pin its bytes in place. Embedded providers are covered
by the executable digest.

~~~powershell
$trial = 'scripts/runtime_trial.py'
python -B $trial stage "$work/stage" --baseline $baseline --candidate $candidate --driver $driver --flight examples/tidefall/resident/out --volume examples/composed-volume/out
~~~

Review trial.json, its copied inputs and the four inspection reports. Set $pin
to the reviewed trial.json SHA-256 printed by stage. Each command below uses
a fresh output directory and grants GPU access only to app. Stage again after
any runner, CLI, shader, guest or related artifact changes.

~~~powershell
python -B $trial smoke "$work/stage" "$work/smoke" --approve $pin
python -B $trial compare "$work/stage" "$work/compare" --approve $pin
~~~

Smoke stops the flight at the cut. Compare runs all 1,441 frames. Both check
the eight-stroke bore, compare separate RGBA captures and reopen saves in
both directions using separate processes. This checks save rollback without
replacing an installation. Compare also records three uncaptured process
durations per app and CLI, plus separate candidate GPU counters. Process
time includes startup and teardown. The 0.3.0 CLI applies keys by frame index
and lacks scheduled desktop replay and the candidate timing reports.

When the headless report includes `gpuTiming.pendingSamples`, record it
alongside `droppedSamples`. Pending pairs already count toward the total.
Keep the [remaining losses](crates/loop-host/src/runtime/graphics/README.md)
separate and flag incomplete pass timings even if every missing pair was
still pending. Do not infer a breakdown for older receipts.

After a full comparison, use the [Tidefall recovery example](crates/loop-host/examples/tidefall_recovery/probe.rs)
on the same Windows Vulkan adapter. Pass the reviewed trial digest and the
original comparison directory. This command runs the source host headlessly.
It reads the pinned guest and staged results without launching either CLI.

~~~powershell
cargo run --locked --offline -p loop-host --all-features --example tidefall_recovery -- "$work/stage" $pin "$work/compare"
~~~

At flight step 810 the example requests a second logical device limited to
2048-pixel textures. Expect E_GPU_LIMIT for the 4096-pixel tiles and an
unchanged, still advancing original scene. The example destroys its own
logical device, waits for the callback, checks revoked access and releases
the resources. It restores the edited checkpoint on a fresh device and
compares the split frame, next frame and final pixels and state. Save the
JSON with the comparison. This checks explicit teardown and reconstruction
on one adapter. It cannot establish physical device loss, successful hot
reload or operation on a different GPU.

**Attended only.** On Windows with an RTX 3060 and room for a 1920 × 1080
client area, run the following command after reviewing the comparison.

~~~powershell
python -B $trial attend "$work/stage" "$work/attended" --approve $pin
~~~

This compares a headless endpoint with four separate candidate windows.
The first primes the caches. Each subsequent process rebuilds the GPU field
and measures the entire route without a warmup exclusion. The runner checks
the surface and output sizes, schedule, checkpoint, chronological intervals
and both nearest-rank thresholds for each of the three repeats. Inspect
[the CLI timing fields](docs/public/cli.md) for stalls, missed slots and
unavailable GPU samples. Retain the staging folder and raw reports together.
A missing receipt means the run did not complete successfully. A receipt
covers only the selected checks. Independently verify the release pins,
default regressions, time to first interaction, peak memory, fuel, physical
device behavior, fallback and fault trials before promotion.

For a scheduled Windows run against a direct linked profile, add
`--measure-presentation` to request a client area matching the program output.
Use `--gpu-for app`, `--frames` between 2 and 16,384 and a fixed schedule
such as `--key-at 1:KeyE`. Omit warmup, capture and live device input.
The top-level `presentIntervalsNs` array preserves one nanosecond interval
between each pair of successful present returns in order, including stalls.
Check `presentation.surfaceSize`, `outputSize` and `resizes` before comparing
runs. Windows can choose a different size. The ordinary window still
requests 960 × 540.

## Version-bump policy

Bump versions when preparing a release, not for every development commit. During
ordinary work, record consumer-visible changes, compatibility effects and any
migration steps in the change handoff or owning documentation. Local `loop-dev`
builds may share a version: identify the checkout/revision and development install
marker rather than treating the version string as a unique build identifier.

Include a documentation check in every release review. Stage installation,
CLI help, agent examples, compatibility, migration and rollback changes with
consumer-visible behavior. Keep candidate instructions distinct from live pins.
After each channel publishes, verify its public artifact in a clean consumer,
reconcile the [installation guide](docs/public/installation.md), site and
release notes with observed versions, and check the deployed instructions.
If a channel or the site lags, document that gap instead of announcing parity.
Run `bun test site`, `bun run docs:check` and `bun run docs:build` for the
updated site. A passing build is not evidence that the new page is live.

Choose the bump against the last published version of each affected artifact,
using the most significant change included in the release:

| Change | Before 1.0 | From 1.0 onward |
| --- | --- | --- |
| Compatible bug fix, packaging repair or dependency update | Patch (`0.1.0` → `0.1.1`) | Patch |
| Backward-compatible public feature or deprecation | Minor (`0.1.0` → `0.2.0`) | Minor |
| Breaking consumer contract | Minor (`0.1.0` → `0.2.0`) | Major |

Pre-1.0 does not make breaking patch releases acceptable. Public contracts include
exports and types, documented runtime behavior, CLI flags/output intended for
machines, configuration, persisted/wire formats and supported platform/toolchain
requirements. Review dependency updates and security fixes for those effects too;
the reason for a change does not determine compatibility. Breaking releases need
migration instructions. Promoting to 1.0 is an explicit maintainer decision about
API stability, not an automatic consequence of adding a feature.

Documentation-only or internal changes need no release solely to advance a
version. If changed published contents must be redistributed, use at least a patch
unless their compatibility effects require a larger bump. Unpublished prepared
versions may be revised during review; published versions/tags are immutable and
must never be reused for different artifacts. A prerelease is not permission to
replace a previously published prerelease: advance its sequence. Use the
[canary route](#canary-route) for the existing coordinated npm prerelease train.

### Prepare the version change

1. Compare source with the last published release for the artifact, review the
   compatibility impact and select the version explicitly. The release helper's
   patch suggestions and `readyToPublish` flag do not make that decision or prove
   registry availability. A prepared version is not evidence of publication.
2. For npm, update affected package manifests and review reverse dependents and
   their internal dependency ranges. The current release helper includes reverse
   dependents for rebuild/release even when their ranges still accept the new
   dependency; give those selected artifacts at least a patch unless their own
   changes require more. Regenerate `bun.lock` with `bun install`, then run the
   [release preparation](#inspect-a-release) checks with the appropriate npm base
   ref. The initial unpublished release may retain its reviewed initial versions.
3. For Rust, update `[workspace.package].version` in `Cargo.toml` together with
   exact `loop-host` and private `loop-replay` pins. `bun run release:bump VERSION
   --crates-only` handles these coordinated manifests. Select `loop-core` separately
   and update its exact pins, including the Windows GPU experiment. Refresh the
   workspace and affected standalone example and experiment lockfiles.
   Host and CLI currently share a release version because generated legacy hosts
   derive their host version from the CLI. Choose the larger bump required by
   either artifact. Regenerate the lockfile with Cargo, review the diff, and run
   the formatting, locked workspace tests and clippy commands in the
   [README](README.md#rust-host-and-cli). Rebuild embedded assets and the CLI using the
   [Bun/Cargo bootstrap](crates/loop-cli/WINDOWS.md#development-checkout-no-installed-loop-required),
   never an installed `loop` to build itself.
4. Review WIT, capability/source IDs, profiles and protocol schema versions
   separately under their compatibility contracts. Do not mechanically change
   them, or unrelated npm/Rust versions, to match a release number.
5. Review release notes, migration instructions, dependency order, generated
   artifacts and checksums. Follow the host-first Rust/CLI gates below or the npm
   dry-run and explicit publication process. Version edits and successful local
   checks do not authorize publishing, tagging, pushing or workflow dispatch.

## Published versus prepared

The Windows x64 [v0.3.0 release](https://github.com/isaac10334/loop/releases/tag/v0.3.0)
adds linked applications, named profiles and curated kit downloads. See the [installation guide](docs/public/installation.md)
for the matching npm and crates.io versions, previous starter pins and rollback.
Identify development binaries by source revision and SHA-256, not just `loop --version`.

After promotion, compare [distribution facts](site/distribution.ts) with the public
release, tag commit, ZIP and checksum, npm `latest` for each package and non-yanked
crates.io versions. Check the deployed installer and try untouched starters in a
clean directory. Update the facts and installation guide together, then run
`bun test site/distribution.test.ts site/content.test.ts`. Set `LOOP_CHECK_PUBLIC_RELEASE=1`
for the live metadata checks; ordinary tests stay offline. Do not advance a channel
based on a manifest, a successful dry run or another channel's publication.

### Local Rust checks

The v0.1 combined publisher rejects all invocations, including `-Execute`.
Run the [workspace checks](README.md) and check both portable libraries with
`cargo check --locked -p loop-core -p loop-captp --target wasm32-wasip2`.
From a clean checkout, run `cargo package --locked -p loop-core` and
`cargo package --locked -p loop-captp`. Until the exact core pin is published,
`cargo check --locked -p loop-host --all-targets` checks the source tree only.
The host rehearsal below verifies the packaged crate. If a new `loop-captp`
version is missing, stop: neither [Rust publisher](.github/WORKFLOWS.md)
is authorized for it. A new release route requires separate review.

### Check the packaged workspace engine

From a clean candidate commit run `python conformance/packaged-selection/check.py`.
Use Python 3.12+, the installed [Rust toolchain](rust-toolchain.toml), a native
linker and Cargo's standard crates.io cache with the locked core dependencies.
Use a temporary directory outside any checkout or parent Cargo configuration.
Missing archives, mismatched checksums or stale exact pins stop the check.

The [driver](conformance/packaged-selection/check.py) packages core with
`cargo package --frozen --no-verify`. The separate consumer performs the build.
It uses an empty Cargo home with a directory source containing only the candidate
and dependency archives checked against both locks. It rejects a deliberately
wrong core checksum, then builds with `--frozen`. Record the printed Git revision,
crate SHA-256 and workspace and consumer lock digests with the rehearsal.

The [Rust consumer](conformance/packaged-selection/main.rs) uses
`selection::evaluate_stored` to preview an edit. Its host checks write rights
before calling `document::apply_document_cas` inside a storage transaction.
Expect outline and preview to agree on `studio/title`, change generation once
and repeat the accepted `snapshot_generation` after a second process reads
the saved graph. The fixture checks contract mismatch, viewer denial, stale
preview and CAS conflict. Only graph bytes survive between processes. The
temporary store and build are discarded. Cargo runs offline without OS network isolation.

The [published baseline](docs/public/installation.md) lists core 0.2.0.
Current source still declares that version. A local pass cannot establish that
the published archive exports these APIs. Before shipping changed core bytes,
choose a new core version and align the exact pins in `loop-host`, `loop-cli`,
`loop-replay` and `experiments/windows-wgpu`. The [workspace bump](tooling/release-bump.ts)
leaves core independent. Refresh the root lock and affected standalone locks,
including the workspace guest, host-plan Wasm, Windows experiment and examples.
Repeat this check, then follow the publication checks below. For downstream
acceptance use the new exact registry version and a committed consumer lock,
remove the local replacement and verify the registry checksum and downloaded
bytes before repeating the fixture against that release.

### Host-first Windows release

If the host pins an unpublished `loop-core`, first rehearse [Publish Rust core](.github/workflows/publish-core.yml) on `main` with its own exact `version`, full `expected_sha` and `publish: false`. Review the crate contents and SHA-256. Only with separate authorization request `publish: true` at the same revision. Compare that attempt's archive with the rehearsal before approving `crates`. Cargo repackages on publish: verify the downloaded crate against both the reviewed digest and the registry checksum before proceeding. Stop on a mismatch or uncertain write; inspect the registry before any retry.

1. Freeze the reviewed `main` commit through promotion. Pass its full hash as
   `expected_sha` on **every** dispatch. Use the new, unpublished host and CLI
   version for both workflows. Run [Publish Rust host](.github/workflows/publish-host.yml) with
   `publish: false`. It requires the exact `loop-core` and `loop-captp` versions
   in the host manifest to be live and not yanked. The host workflow cannot publish
   a missing prerequisite. Review `verified-host` and its archive metadata. The job runs
   `cargo package --locked -p loop-host` against published dependencies.
2. Only after approval, repeat with `publish: true` for **loop-host only**.
   Check the live archive against the registry checksum and the reviewed
   source. Verify all new npm pins from an external install before shipping
   the CLI. Do not advance `main` between the host and Windows workflows.
3. Run [Release Windows CLI](.github/workflows/release.yml) with `version` equal
   to the CLI manifest version (no `v`). The default `publish: false` is a dry
   rehearsal only. When authorized to request promotion, dispatch **once** with
   `publish: true` on the reviewed `main` SHA. This is not approval. Ensure the
   `release` environment requires an independent reviewer and prevents self-review
   before using that path, except under the [0.3.0 solo review](#windows-030-solo-review)
   below. Review this run's ZIP, checksum, notes and tests. `bun tooling/host-kit-verification/registry-starters.ts <extracted-loop.exe>`
   installs the untouched headless and browser manifests from public npm, then
   evaluates the starters. `scripts/test-release.ps1` builds a desktop bundle
   against the published host. The protected job checks the same attempt's archive
   and notes against the producer's digests, with a 24-hour limit. If the revision
   moves or the review expires, qualify again. Never retry an uncertain write:
   inspect the tag, release and downloaded bytes first. Keep other tag writers
   stopped. The final tag check and creation are not atomic: a competing writer
   could attach the version to the wrong revision between those operations.

A local `--host-source` override is not registry proof. The binary ships via
GitHub, not `cargo publish`: [the crate named loop-cli](https://crates.io/crates/loop-cli)
is unrelated. See [workflow setup](.github/WORKFLOWS.md) for account requirements.

### Windows 0.3.0 dashboard correction

The [first Windows rehearsal](https://github.com/isaac10334/loop/actions/runs/50891561535)
found stale generated dashboard bytes after host publication. For 0.3.0 only,
keep the [published host](https://github.com/isaac10334/loop/actions/runs/50887902870)
at `455fe940d2eb7060fa8050a4045bbbfc7b32582e`. Use the reviewed correction
commit as `expected_sha` for both Windows runs. Freeze it through promotion.
The workflow pins the host checksum and requires the host commit as an ancestor.
Only the generated dashboard, Windows workflow, this guide and the workflow
setup guide may differ. Regeneration must still match the committed dashboard.
Other versions require the exact host revision.

### Windows 0.3.0 solo review

For one Windows `v0.3.0` promotion only, the sole maintainer may manually
approve their own dispatch. This exception cannot protect against compromise
of that account. Keep `release` restricted to `main` with a required human
reviewer. Do not bypass the environment or automate approval.

Before approving, download the promotion attempt's `verified-cli-<attempt>`.
Compare the source SHA with frozen `main` and the ZIP and notes SHA-256 values
with the run summary. Read the notes and test the ZIP in a clean directory.
Record the run, attempt, source, both digests and installation result in the
review. Reject a mismatch, rebuild, changed revision or expired review. No
approval carries forward. This exception ends on promotion or abandonment;
require independent review and prevent self-review before the next release.

## CLI bootstrap and development channel

Loop Kit development does not require a published or installed CLI. The existing
Bun/Cargo bootstrap and separate `loop-dev` install/update commands are documented
in [Windows development setup](crates/loop-cli/WINDOWS.md#development-checkout-no-installed-loop-required).
The development installer does not replace stable `loop.exe` or use `loop upgrade`.
Do not use `cargo install loop-cli`: this CLI is not published on crates.io.

## Inspect a release

For an offline review across channels, `bun tooling/candidate.ts plan.json`
prints a deterministic plan ID, missing observations and the next review item.
The plan contains `base` and `revision` (full Git SHAs), `version` (CLI),
`packageOrder` (all npm asset names in dependency order), and `channels`:
`npm`, `host` and `windows` each map unique asset names to `sha256:` digests.
Use `loop-windows-x64.zip` and `release-notes.md` for the Windows assets.
This inventory describes the named artifacts only; verify the package selection
against the reviewed dependency closure first.

Append `observations.json` and optionally the extracted bundle directory to
that command to check a local handoff. Each observation in the JSON array
names `plan`, `revision`, `name`, `digest`, an HTTPS evidence `url`, `observed`
and `expires` (Unix milliseconds) and a `result`: `qualified`, `public-verified`,
`uncertain`, `absent` or `failed`. Supply each artifact's observations in time
order. The tool trusts the operator's readings, not a signature. It never
contacts a registry, requests approval or publishes. An ambiguous write needs
independent public readback; a temporary 404 is not permission to try again.

Run `bun install --frozen-lockfile`, `bun run release:prepare --base <previous-ref>`.
Omit `--base` for the initial release. This builds, typechecks, tests, checks
boundaries, packs every package with `bun pm pack`, and installs the tarballs
into separate temporary projects outside the repository. It checks Bun and Node
ESM, strict NodeNext types, private import rejection, maps and published resources.
Local tarball overrides supply unpublished transitive packages during these tests.

`target/npm-pack/release-plan.json` lists the source revision, dirty state, changed
packages, reverse dependents requiring version/range review, dependency order,
distribution tag and exact archive hashes. It also lists the selected publish
order, minimum patch suggestions and missing version updates relative to `--base`.
A dirty tree or unchanged previously released version makes `readyToPublish` false;
the publishing workflow refuses that plan. Breaking changes still require a
manual major/minor decision. `SHA256SUMS` accompanies the tarballs.
The helper packs and consumer-tests **all five** public packages. Use `--base`
for a partial release. `publishOrder` lists the changed/dependent selection;
`dryRunOrder` excludes selected versions still needing a bump. npm can reject
an already published version even during a dry run. Failed dry runs leave no
ready plan. On a ready plan the two orders match. Both dry run and actual
publish explicitly target `https://registry.npmjs.org`. A dry run does not authenticate
OIDC, check account authority, reserve a name or prove that a version is unpublished.
`readyToPublish` is a local planning gate, not registry authorization or compatibility proof.
The helper **never publishes**. Update package versions and internal dependency ranges
deliberately, regenerate `bun.lock`, then rerun.
Automatic semver inference cannot establish API compatibility; dependent patch
releases require review even when an existing range still accepts the new version.

## Explicit npm publication

Follow the [trusted publisher setup](.github/WORKFLOWS.md) for **each** selected
package, including the protected `npm` environment and direct publication permission.
A maintainer must verify scope ownership, email, 2FA and write access; a 404 proves
no entitlement. Never put an npm token in this repository. Set `base` to the last
published npm source revision and review the selected order before approving.
Supply a new reviewed `expected_sha` and `packages` value (one line) for each
train. The Windows v0.2.0 release illustrates a split selection. These npm
versions are **already published**; do not reuse them:

```text
capabilities@0.1.2 ui@0.1.2 component-polyengine@0.1.2 host@0.1.2 host-browser@0.2.0
```

The browser adapter adds a public windowing API. Host fixes checkpoint and
grant handling; validation no longer transforms a candidate. Capabilities, UI
and the Component engine are coordinated rebuilds selected by the packaging
inputs. Check that internal packed dependencies start at `^0.1.2`. Bun may
retain stale workspace versions on version-only changes: compare `bun.lock`
with the manifests and inspect the actual tarballs. Do not use a single
`release:bump` across this split train.

The manual workflow defaults to **dry run**, uploads reviewable artifacts, and
publishes only when its `publish` input is explicitly true and the environment
review allows it. It uses hosted Linux, npm >=11.5.1, Node 24, `id-token: write`
and provenance; no long-lived npm credential. Existing versions cannot be replaced.
Use a dry-run dispatch first, inspect the tarballs and plan, then explicitly
dispatch publication for that same source revision. Never use this workflow as a
push-triggered release job. Rust releases remain independent.

## Canary route

Choose the next unused coordinated minor above every published version. For
example, set all five public versions to `0.3.0-canary.<sequence>` and update
internal dependencies to `workspace:0.3.0-canary.<sequence>` in a release change.
Regenerate the lockfile and run release preparation. The plan selects `canary`;
the workflow publishes to that tag. Consumers explicitly install
`@loop-kit/host@canary`. Stable releases keep plain semver and use `latest`.
Canary builds are explicit release actions, not every commit. Never promote by
silently reusing or overwriting a prerelease version.

## Reviewing unpublished changes

For CI pinned to Git source, run
`bun tooling/git-artifacts.ts <repo-git-url> <full-sha> <output>`.
It fetches that exact revision into an isolated temporary checkout, installs with
the frozen lockfile, runs release preparation and writes a remote revision receipt.
It fails if the revision is unavailable remotely or lacks the packaging scripts;
it never substitutes local dirty source. Upload the resulting artifacts from CI
and use those reviewed tarballs in temporary consumer overrides. Bare monorepo Git
dependencies cannot select five npm package roots, so do not point every package
at the repository root or commit developer filesystem paths.

## Local development and documentation

In a consumer that provides the link helper, run `bun run repo link on <Loop checkout>`, `bun run repo link watch`,
then restart development after generated dependency output changes.
`repo link status --json` verifies entries and actual paths; `repo link off`
restores the frozen install. Bun links never belong in committed manifests.

Run `bun run docs:build` for `target/site/docs/index.html`. The explicit public catalog
in `site/content.ts` generates pages, search, Markdown alternatives, llms.txt and
the sitemap. Release instructions, contributor docs and internal plans remain in
the repository and are not public site pages. The Pages workflow builds the site;
building locally does not deploy it.

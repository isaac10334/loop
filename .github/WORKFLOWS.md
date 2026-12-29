# Release workflow setup

Maintainers configure registry accounts and GitHub settings separately from preparing
artifacts. None of these workflows or local dry runs grants ownership, creates an
account or configures a trusted publisher. See [release preparation and current
published compatibility](../RELEASING.md).

## Current run policy

Publication is manual. Knowledge checks run on matching PRs and main pushes.
Keep a PR in draft while resolving local checks and review fixes. Matching
TypeScript and Windows jobs show as skipped (deferred draft) during this time.
Mark the PR ready once the candidate is stable. This triggers both applicable
jobs even without a new commit. Further pushes to a ready PR rerun them.
Before merging, confirm actual success for each applicable `verify` and
`windows-clean-room` job on the final head. A skipped draft job provides
no verification.

TypeScript checks also run on matching main pushes. The Windows clean room seeds Rust
dependencies on successful main pushes that touch its build metadata or workflow.
PRs only restore. On a partial match, the pinned cache action normally removes
files older than a week, even from a recently saved archive. The PR maps the
action's cleanup path to an unused directory so Cargo can reuse dependencies
whose fingerprints still match. Main retains automatic pruning before upload.
All runs clean workspace members before building. A cache miss runs the same
build. The CLI, other workspace crates, ZIP, starters and receipts are rebuilt,
never taken from an earlier run.
Use manual dispatch for a cold check. Publication workflows do not use the Rust
cache. Check the actual jobs for the reviewed SHA rather than assuming every
green PR exercised Rust.

On December 29, 2026, [#205](https://github.com/isaac10334/loop/actions/runs/52474872229)
and [#207](https://github.com/isaac10334/loop/actions/runs/52484199040) both
restored the same 729 MiB archive. The exact hit compiled five crates in 4m17s.
The partial hit compiled 421 in 13m47s. The [December 26 seed](https://github.com/isaac10334/loop/actions/runs/51905694562)
had reused [December 21 dependencies](https://github.com/isaac10334/loop/actions/runs/50767914925).
A Windows Rust 1.98 release fixture reproduced the age effect with eight-day-old
artifacts and an already transitive dependency moved out of dev-dependencies.
Running the pinned action's fallback cleanup rebuilt six crates in 4.83s.
Isolating cleanup rebuilt only the workspace binary in 1.05s.

[PR #208](https://github.com/isaac10334/loop/pull/208) merged at
`5c43d9279496ba65aab58af7c356a15a516da5ea` with the reviewed tree.
The [Windows job](https://github.com/isaac10334/loop/actions/runs/52491043290)
took 10m06s, compared with 19m26s on #207 and 10m29s on #205. The CLI and
SDK step took 4m26s and compiled five crates. Main had refreshed the archive,
so this exact hit measured the warm path. The aged fixture above isolates
the change to partial hits.

Local package checks on eight packages took 11.66s cold (24 script processes),
0.54s unchanged (zero), 0.52s after a CLI source edit (zero), 2.07s after a
host-native edit (three) and 6.16s after a capabilities edit (15 across five
packages). These counts exclude Git and tool probes. A four-crate Cargo
fixture ran four test binaries cold and warm, one after a leaf edit and
three after a shared edit. A seeded failure exited 101.

For existing packages, run `pwsh -NoProfile -File scripts/setup-publishers.ps1`
to preview the upstream bindings. Add `-Apply` in a private interactive terminal
for registry setup; use `-Registry npm` or `-Registry crates` to retry one side.
The helper never publishes. Use a temporary crates.io token scoped only to Trusted
Publishing for `loop-core` and `loop-host` and revoke it promptly. Run npm directly in the
terminal without piping output: browser 2FA needs interactive input and output.
For each package, type `add` only when no publisher exists. Otherwise keep the
binding and compare it with the table below. Review any mismatch on npmjs.com.
Never paste credentials into chat. Configure GitHub environments
separately with required reviewers and only the `main` branch allowed.

## Agent development

For concurrent issue claims, isolated branches, draft PRs, CI and review replies,
read the [GitHub runbook](agent-development.md) and
[repo skill](../skills/loop-github/SKILL.md). Merges remain human-controlled.
The [dated receipt](../docs/reference/github-agent-evidence.md) records live checks
and the separately configured main-branch ruleset; release workflows are unchanged.

## npm packages

The manual [npm workflow](workflows/npm-publish.yml) defaults to `publish: false`.
Pass `expected_sha`, the full prior npm commit as `base`, and `packages` as
space-separated `name@version` pairs without the `@loop-kit/` prefix in plan
order. The workflow prepares all five public packages and uploads checksums
and a plan only after the selected versions pass npm dry runs. Only `publish: true` starts the `npm` environment-protected publication job;
that job publishes the plan's selected packages in dependency order. A successful
dry run does not test OIDC authorization or establish registry version availability.

A human npm organization/package administrator must confirm the `loop-kit` scope,
verify their email and enable 2FA, arrange first-publication bootstrap if package
settings do not yet exist, and configure **each** package's trusted publisher:

| npm GitHub Actions field | Value |
| --- | --- |
| Organization or user | `<repository-owner>` |
| Repository | `<repository-name>` |
| Workflow filename | `npm-publish.yml` |
| Environment | `npm` |
| Allowed action | **Allow npm publish** (direct publishing) |

Use the target GitHub owner/org and repository name, e.g. the upstream repository.

In GitHub → repository Settings → Environments, create `npm`, require reviewers and
restrict release branches/tags. Confirm protection rules are supported by the plan.
Review a dry-run dispatch and its exact source revision, then explicitly dispatch
publication for that revision. The workflow uses GitHub-hosted Linux, Node 24,
npm 11.16.0, `id-token: write` and provenance; it needs no npm token secret.
New npm trusted publishers must complete their first publish within two days.
Follow [npm's official guidance](https://docs.npmjs.com/trusted-publishers/) for
expiry, 2FA/disallow-token settings and retiring old automation credentials.
Interactive bootstrap publishes real versions: do not try to publish those same
versions again through the workflow.

## Rust crates and Windows CLI

[Publish Rust core](workflows/publish-core.yml) packages only `loop-core` on
Ubuntu. Supply the exact core `version` and full reviewed `main` SHA as
`expected_sha`. Leave `publish` false to test and dry-run without registry
credentials. Inspect `verified-core-<attempt>` and its SHA-256 in the job
summary. For a separately authorized publication, review the new attempt's
archive before approving `crates`. The job checks `main` and reproduces the
archive digest before exchanging OIDC credentials. Keep `main` frozen;
this check does not lock the branch.

[Publish Rust host](workflows/publish-host.yml) defaults to `publish: false`.
Set `expected_sha` to the reviewed full `main` commit and `version` to the
host version without `v`. Verification requires the exact published, non-yanked
core and CapTP pins. It runs locked workspace tests with all features, packages
all three crates and compiles the host package against registry dependencies.
Check the `verified-host` archive. This job does not prove guest conformance or
native rendering. Only `loop-host` is eligible for publication.
Only `publish: true`, successful verification and approval of the `crates`
environment admit the publication job. Both jobs check out the same dispatch SHA.

A human owner must sign in to crates.io through GitHub, verify their email and
confirm ownership. For `loop-core` and `loop-host`, open Settings → Trusted Publishing
→ Add → GitHub and configure these exact fields:

| crates.io GitHub field | Value |
| --- | --- |
| Repository owner | `<repository-owner>` |
| Repository name | `<repository-name>` |
| Workflow filename | `publish-core.yml` for `loop-core`; `publish-host.yml` for `loop-host` |
| Environment | `crates` |

Use the target GitHub owner/org and repository name, e.g. the upstream repository.

In GitHub → repository Settings → Environments, create `crates`, add required
reviewers and restrict release branches/tags; verify the repository plan supports
those protection rules. These settings are prerequisites, not changes performed
by this workflow. First dispatch with `publish: false`; review the source and dry
run before a separate explicit publication dispatch at that revision.

Do not grant either workflow publication rights to `loop-captp`. Review any
old `publish-host.yml` bindings on core or CapTP separately; the helper does
not remove them. The host job uses GitHub-hosted Windows. Both publishers use
`id-token: write` and
[`rust-lang/crates-io-auth-action@v1`](https://github.com/rust-lang/crates-io-auth-action/tree/v1).
The action needs no inputs for crates.io (`url` defaults to `https://crates.io`);
its `token` output is passed only to the Cargo step as `CARGO_REGISTRY_TOKEN`.
Tokens expire after 30 minutes and the action's post step revokes them. Cargo
publication uses `--no-verify` to avoid another compile after token exchange.
Review the [host-first checks](../RELEASING.md#host-first-windows-release) before approving.
There is no repository-secret fallback. After a successful reviewed OIDC release,
a human should revoke/remove any old publishing token and repository secret.
Initial crate publication requires an API token; `loop-host` already exists.
See [crates.io's trusted-publishing guidance](https://crates.io/docs/trusted-publishing)
and its [official documentation source](https://github.com/rust-lang/crates.io/blob/main/svelte/src/routes/docs/trusted-publishing/+page.svelte).
Local dry runs cannot verify the registry configuration or GitHub environment approval.

Configure `release` with required reviewers and only `main` allowed. Freeze the
reviewed SHA through all promotions. Verify the published SDKs before shipping
starters that select them. Pass the same `expected_sha` and `version` as the
host to the [Windows release workflow](workflows/release.yml). It defaults to a
dry run: check Cargo, build embedded tools, package the ZIP, test the installer
and bootstrap, verify the published host checksum and source revision, then
build a checkout-free app. A later unrelated commit will not match the host.
For the [0.3.0 dashboard correction](../RELEASING.md#windows-030-dashboard-correction)
only, dispatch Windows at the frozen correction SHA instead of the published
host SHA. The workflow checks the allowed paths and pins the published crate.
A dry-only artifact cannot be promoted. For a separately authorized promotion
request, verify required reviewers and prevention of self-review on `release`.
Only [Windows 0.3.0 solo review](../RELEASING.md#windows-030-solo-review)
permits the sole maintainer to approve their own request. Keep the required
review and main-only rule. Dispatch once on the frozen revision with `publish: true`. The build
still has read-only access. Review the `verified-cli-<attempt>` download, source,
notes and ZIP digests in that run's summary before approving its protected job.
Only this final job can write a release. Without checking out source, it checks
that `main` is unchanged, the qualification is less than a day old and the ZIP
and [release notes](release-notes.md) match the producer. If the outcome is
uncertain, inspect the tag, assets and checksums before considering another run.
Its dispatch version must match the source and name an unused `v<version>` tag.
A local paired-crate test is not a substitute for the registry-only release check.

## Website

[Deploy website](workflows/pages.yml) runs on matching `main` pushes and manual dispatch. GitHub → repository
Settings → Pages must use **GitHub Actions** as its source. The workflow builds
and uploads the curated `target/site` staging directory, including the generated
stable `install.ps1` installer from `scripts/manage.ps1`; it does not upload the
site source tree. Preserve
the release asset name and installer URL unless manager code and tests are updated
together. Website deployment is separate from npm, host-crate and CLI publication.

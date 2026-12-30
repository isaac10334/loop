# Agent development workflow

This is the contributor policy for agents working in Loop Kit. Use an existing
harness, not a repository-owned orchestrator. Codex has native subagents; DSH also
delegates to agents. Roles and skills are instructions, not permission grants.
Keep credentials and unrelated personal tasks out of reports.

## Find authoritative knowledge

Root [AGENTS](../../AGENTS.md) is the always-loaded entry point; this document
holds the detailed workflow playbook. Load only the scoped `AGENTS.md` files and
owners needed for the paths being changed:

| Question | Owner |
| --- | --- |
| What exists and where does it belong? | [Architecture](../../ARCHITECTURE.md), package README and implementation/tests |
| Why does Loop pursue distributed OCap, compute environments, Loop Cloud or Loop Harness? | [Vision and north star](../../VISION.md) (directional intent; read before architecture/design work, skip for routine edits) |
| Which architectural choices are settled? | [Decisions](../../DECISIONS.md); lifecycle details stay in their linked contracts |
| Which imports and boundaries are enforced? | [Architecture policy](../../tooling/architecture-policy.json), checked by `bun run repo check` |
| What is proposed or still undecided? | [Spec index](../../specs/README.md), [questions](../../QUESTIONS.md) |
| Where are usage and current limits documented? | [Documentation index](../README.md), package README and API comments |
| What evidence exists for an engineering gate? | [Engineering plan](../../ENGINEERING_PLAN.md) and its linked receipts; dates limit the claims |
| How are releases and external settings handled? | [Releasing](../../RELEASING.md), [GitHub setup](../../.github/WORKFLOWS.md) |

If sources disagree, inspect implementation and tests, report the mismatch and
correct the owning document within scope. Do not silently turn a proposal into a
supported promise or a passing unit test into installed-runtime evidence.

## GitHub issues, worktrees and pull requests

1. **Session-start sync and triage:** Establish the outcome, owned paths, acceptance
   checks and non-goals. Inspect `git status --short`, `git branch -vv` and
   `git worktree list`; preserve tracked and untracked work. When `origin` exists,
   run `git fetch --prune origin` to update refs without resetting, cleaning, stashing,
   rebasing or overwriting local changes or another session's branches. Before
   non-trivial work, inspect open work with `gh pr list` and `gh issue list`; use
   `issue-graph` when installed to understand linked dependencies. Read-only GitHub
   queries are permitted.
2. **Autonomous work selection:** For open-ended prompts such as “choose issues/PRs
   and get to work” or “pick something useful,” perform the full loop without
   requiring the user to restate it. First unblock owned PRs; otherwise choose an
   eligible [work issue](#planning-and-claims). Check dependencies, ownership and
   landed evidence before claiming it. Record gaps there, not in a parallel queue.
3. **One checkout, one integration owner:** Start a fresh branch in the canonical
   checkout. Confirm ownership before switching branches. Preserve independent work;
   if it blocks the switch, agree on integration first. Use disjoint paths for
   parallel contributors. Keep each commit usable and review the combined diff.
   Do not create a worktree for routine development, review or verification.
   If isolation is essential, explain why, obtain explicit permission first and
   record owner, absolute path, base and cleanup plan. Never nest worktrees.
   Use temporary export or install directories for outside-checkout consumer tests.
   Keep the normal build cache warm; a fresh consumer need not rebuild the producer.
   For CLI work, bootstrap with `scripts/build-cli.ps1` before Rust checks when the
   embedded worker is absent or stale. Never use the CLI under construction to
   bootstrap itself.
4. **Backbone issue threads, commits and draft PRs:** Treat long-lived GitHub
   issues as collaborative backbone threads. Before working on an issue or PR,
   read its full comment history and linked issues/PRs. Make clean, scoped
   commits of verified changes; stage only owned files, never `git add -A` on a
   dirty worktree. Push task branches and open draft PRs with
   `gh pr create --draft` for scoped work, linking incremental slices with
   `Part of #N` (reserve `Closes #N` for work that actually completes the whole
   issue). Describe outcome, linked issue/spec, compatibility effects, checks
   actually run, skipped checks and blockers; include screenshots for UI
   changes. Prefer commenting on and extending an existing backbone issue—posting
   a brief progress/handoff comment when pausing or opening a PR—over spawning
   fragmented micro-issues. Open a new concise issue with `gh issue create` only
   for a genuinely distinct deferred area (after checking duplicates), and
   cross-reference related `#issues`/`#PRs` so `issue-graph` stays connected. On
   Windows PowerShell, always pipe a single-quoted here-string (`@' ... '@`)
   into `gh ... --body-file -` rather than double-quoted `@" ... "@`, so
   backticks never get interpreted as PowerShell escape sequences.
5. **Optional local verification and review tools:** When installed, `agent-browser`
   can automate `site/` browser examples and capture screenshots; `portless` can
   provide stable named localhost URLs across worktrees. Use `before-and-after` for
   structured visual PR evidence when available. Apply `web-interface-guidelines`
   selectively to UI accessibility and responsive checks, excluding Vercel-specific
   copy rules. Never assume these tools or install them as part of the workflow.
6. **Before handoff:** Follow [approval and real blockers](#approval-and-real-blockers)
   and [Git closeout](#git-closeout-and-cleanup).

## Planning and claims

Use the GitHub issue as the work record. The Project shows its status.
Use the issue linked by the requester or the maintainer’s configured queue.
Public contributors can work directly from a public issue or a scoped PR.
Keep private links, task text and customer context out of public changes.
An old LK identifier is a lookup key. A bare `#N` refers to this repository.

1. **Choose.** Read the issue and discussion. Check actual dependencies,
   current ownership, related PRs and landed evidence. Pick a ready Todo.
   Capture unrelated ideas as Draft when authorized. Only the owner decides
   what becomes Todo. Fix small adjacent problems within the current task.
2. **Claim.** Record one identifiable owner or session and the branch, move
   to In progress and read back before editing. If another claim appears,
   coordinate before writing. A shared GitHub account alone cannot distinguish
   two agents. Never take over a stale claim just because time has passed.
3. **Deliver.** Put the PR link and concise evidence on the task at In review.
   If blocked, record the missing decision or dependency and next action.
   Use a dependency link only if work truly cannot proceed. On interruption
   leave a short handoff with the last verified revision.
4. **Finish.** Verify the change on the intended base. Record the merged
   revision, result and remaining limitations on the issue. Only mark Done
   when all acceptance criteria pass and closure is authorized. Check what
   the result unblocks. A merged PR alone may cover only part of a task.

Use an outcome with a plan artifact for a multi-step goal. Make sub-issues
only for independently deliverable work. A slice groups tasks for dispatch
when useful. Keep lasting contracts and decisions in the owning repository.
Avoid status copies, per-commit updates and separate tracking PRs.

## Git closeout and cleanup

Before handing off, check `git status --short --untracked-files=all`,
`git worktree list`, and the PR state. Record the owning task, branch, commit,
absolute worktree path, pending checks and any local-only evidence or changes.
A clean status does not mean ignored artifacts can be discarded.

After a merge, confirm the PR's merge commit is on the intended base. A
squash-merged task branch may not be an ancestor; verify the exact PR head was
merged and that no commits were added to the branch afterward. From outside the
worktree, remove only your own clean, disposable checkout using `git worktree
remove <verified-path>` without `--force`, after confirming no session or process
uses it and no required untracked or ignored artifacts remain. Delete branch
refs only when ownership and safe deletion are clear; keep a ref if normal
safe deletion refuses it. Never use a broad `git clean`, hard reset, stash, or
forced removal to tidy shared state. Report anything deliberately retained and
why; do not clean historical worktrees you did not create or verify.

## Optional triage and verification recipes

For a linked backlog, run the graph on demand with existing GitHub authentication:

```sh
npx -y issue-graph@latest open isaac10334/loop --format json --no-open --no-save
npx -y issue-graph@latest graph 'isaac10334/loop#12' 'isaac10334/loop#14' --format json --no-open --no-save
```

The `open` command emitted JSON in the evaluation; `graph` emitted human/Markdown
output despite `--format json`. Inspect the output before parsing it. A user-local
skill is optional; do not bundle it in `skills/catalog.json` for this recipe.

Keep the [knowledge vault](knowledge.md) as the discovery map to authoritative
owners. Do not add a duplicate `lat.md` graph. Defer `trackcn` until at least two
actively updated external skill or UI overlays across repositories warrant upstream
tracking; the current skill catalog already checks vendored content digests.

For site changes, with optional tools already installed, build and serve from the
checkout (the server honors `PORT`):

```sh
bun run docs:build
portless run bun run docs:serve
```

Open the named URL printed by portless in another terminal. Its proxy may require
local setup or trust changes; those require separate authorization. For example:

```sh
agent-browser open <named-url>
agent-browser snapshot -i
agent-browser set viewport 375 812
agent-browser screenshot <screenshot-path>
agent-browser close
```

Exercise the affected interaction, compare matching viewport screenshots before and
after, and inspect errors as needed. `before-and-after` is an optional skill for
structured PR media, not a capture CLI; its attachment workflow needs `gh >= 2.99`
for `gh --attach`. Apply `web-interface-guidelines` selectively: accessibility,
keyboard/focus, responsive layout, forms, reduced motion and interaction states.
Exclude Vercel-specific copywriting, brand and font assumptions.

For Windows clean-room verification, use three tiers:

1. Prefer ephemeral GitHub Actions `windows-latest` VMs for automated clean-room
   runs of `scripts/test-cli.ps1 -Binary <path>`, `scripts/test-install.ps1` and
   `scripts/test-bootstrap.ps1`, as applicable. Configure those jobs explicitly;
   this recommendation does not assert they already run.
2. For daily local iteration, run relocated, PATH-isolated `scripts/test-cli.ps1`
   and `scripts/test-install.ps1`. For rare pre-release full-OS or virgin-profile
   checks, optionally use `dockur/windows` under WSL2 with `/dev/kvm`, Docker or
   Podman, `/dev/net/tun` and `NET_ADMIN`; allow at least 32 GB free disk, an ISO
   download and a slow VM boot. Windows 11 Home WSL2 exposed `/dev/kvm` in the
   evaluated environment; this is not a guarantee for every host.
3. Avoid `dockur/windows` on standard GitHub-hosted runners: `/dev/kvm` is not
   guaranteed. A local relocated smoke test is not a fresh OS installation.

## Validation and review

Start with one focused reproduction. Use `bun run repo affected --base origin/main`
and `bun run repo verify <package>` for SDK edits, or a filtered Cargo test for Rust.
Keep Cargo's target directory, toolchain, features and profile stable. Build the
CLI only when needed. For portable work, check the [guest language and execution
route](../../specs/toolchain-and-execution-context.md#guest-languages-and-playground-routes)
against the target WIT world. Preserve existing MoonBit compatibility without
adding new MoonBit work. Keep native integration and tested portable algorithms
in their existing implementations.

Run **`bun run repo preflight`** once on the composed change before push.
Use `--plan` to see the checks, `--base origin/<branch>` for stacked work and
`--fresh` to rerun selected checks. It compares the merge base with working
files, including new files and both sides of renames. Package and tooling
changes run the SDK gate. Rust source edits run workspace formatting, locked
all-feature tests and Clippy. For known member sources, offline Cargo metadata
limits tests and Clippy to the edited crates and their transitive consumers.
Cargo manifests and the lockfile run the repository boundary check and full
Rust checks. Ambiguous Cargo graphs retain workspace coverage. Shared and
unknown inputs run both gates. Handle links, UI, native smoke and task-specific
proof separately. For a documentation edit check only the affected claims and links.

Local preflight keeps separate SDK and Rust fingerprints in
`target/local-preflight`. It hashes tracked and non-ignored new source inputs,
commands, tool versions, selected environment settings and built
SDK and CLI worker files. Rust source and manifest edits leave SDK package
receipts intact. Each package's build, typecheck and tests require matching
source and dist bytes for that package and its full prerequisite graph.
A shared input invalidates all packages. On an SDK miss the remaining checks
still run, including the independent packed consumers. No build outputs are
stored in the receipt directory. Keep the install and
checkout trusted and stable. Use `--fresh` after changing ignored inputs,
dependencies on disk, external tools or machine settings. A hit only reuses
local evidence. Report reused checks separately. Use direct commands for a
fresh full run or release qualification. CI never consumes these fingerprints.

The SDK gate builds independent packages concurrently and packs the resulting
files in the same run. It includes automation types, tooling, conformance and
packed consumers. Do not run those again separately. Keep the PR in draft
while fixing review findings. Mark it ready once the head is stable, then
watch the [applicable jobs](../../.github/WORKFLOWS.md#current-run-policy)
once. A deferred draft check does not count. Pages deploys on selected main
pushes. Check those paths before staging. After merging, compare the reviewed
and integrated trees. Reuse evidence for identical inputs and recheck changes
introduced by integration. A new merge SHA alone needs no rebuild.

Review `git diff --check`, the final diff and status for scope, accidental generated
files, secrets, compatibility and failure/resource behavior. Add a bounded second
review when authority, lifecycle or shared-contract risk warrants it; do not spawn
reviewers as a quota. Address findings and rerun affected checks. Report commands
and outcomes, distinguishing not run, failed, skipped and passed. Do not claim
GitHub approval or branch-protection enforcement without checking the actual state.

## Approval and real blockers

A scoped implementation request covers local changes, verification, task branch,
commits, push and draft PR. **End-to-end delivery** means the user explicitly
requests integration, not just a draft. Only merge the assignment’s own low-risk
PRs. Neither a document nor a request for end-to-end tests grants that authority.

Review the exact diff, fix findings, update affected docs and verify acceptance.
Check expected workflows actually ran, required reviews are satisfied, and there
are no holds. Recheck base and head, revalidate changes, and pin the head with
`gh pr merge --match-head-commit <sha>`. Verify the merge on the refreshed target
and record the result. Never bypass protections. Self-review is not an independent
approval. Ask before merging elevated-risk changes such as authentication,
permissions, sensitive data migrations or production controls, or adopting an
existing PR. Use the host’s question control when available. If the user is away
and asked for uninterrupted work, defer that decision.

Separate approval is required for force-pushes, closing issues, releases,
deployment, workflow dispatch, dependency/tool installation, global settings,
credential access or account/repository/registry changes. See
[RELEASING](../../RELEASING.md). Never print tokens or inspect credential stores.

When credentials, publishing authorization or external configuration block a
required step, stop that step. Report the exact operation, missing prerequisite,
completed local evidence and the smallest human action needed. Do not retry
blindly, fabricate credentials, weaken checks or substitute a mock for the blocked
acceptance. Continue independent authorized local work. If approval is unavailable,
leave a reviewable handoff rather than trying another route around the boundary.

## Maintain knowledge with the change

Update the owner of a changed fact in the same task: API behavior beside the API,
usage in its guide, architectural rationale in [DECISIONS](../../DECISIONS.md),
directional product/architecture pillars in [VISION](../../VISION.md) (with a
dated Vision changelog line), proposed obligations in the owning spec,
unresolved product/trust choices in [QUESTIONS](../../QUESTIONS.md). Add evidence
to an existing ledger only when its gate is affected; do not create a second task
ledger or rewrite historical receipts. Link facts instead of duplicating them.
New documents need a route from the [docs index](../README.md) or their owning page.

Use [knowledge discovery/capture](../../.agents/skills/loop-knowledge/SKILL.md)
before creating documentation and at implementation completion; use
[knowledge audit](../../.agents/skills/loop-knowledge-audit/SKILL.md) for bounded
periodic or on-demand reviews. [Knowledge operations](knowledge.md) owns setup,
mechanical checks and DSH invocation. GitHub issues/PRs remain the shared engineering
record; the knowledge gap inbox is not a second task tracker.

Keep root instructions short. Use scoped AGENTS for subtree rules and on-demand
skills for repeatable procedures, not progress logs. Other source-routed skills are
[writing](../../skills/loop-writing/SKILL.md) and
[host kits](../../skills/loop-host-kits/SKILL.md); read their source when routed
there, without installing anything. The [bundled catalog](skills.md) covers CLI
distribution, not every local instruction. Add a skill only when a recurring
procedure is not already owned; give it a trigger, bounded steps, checks and limits.
No scheduler, task runner or orchestrator is introduced here.

## Documents, questions and tasks

- Guides teach a supported path; reference documents describe current behavior.
- Keep `/docs` and `/specs` focused on durable architecture, contracts and accepted
  designs rather than task TODO lists. Specs also record proposed behavior,
  interfaces and executable acceptance.
- [QUESTIONS.md](../../QUESTIONS.md) holds unresolved product/authority choices.
  Write one question per bullet with a recommendation and consequence. Resolve
  answers into the owning spec, then remove answered questions.
- GitHub issues hold explicitly assigned repository work. TickTick is an optional
  personal capture route only when requested; neither is required for local edits.
  Link the owning spec; avoid copying its contents. Harness sessions hold transient
  execution state.

Before implementation, name the observable outcome and what remains unknown.
The integration owner resolves shared-contract questions before dependent edits;
independent work can continue. Run a narrow spike and preserve existing behavior
before replacing it. Before handing off, remove task-introduced obsolete code
paths and duplicate abstractions while preserving unrelated work. Use failure cases that detect a real defect; mutation,
property tests or fuzzing earn their cost at authority/parser boundaries, not
as a quota on every edit. These choices adapt the
[Impatient Programming rules](https://impatientprogramming.org/rules/). Deployment
and destructive changes still follow the user's authorization.

## Optional TickTick capture

This section preserves the existing machine-specific capture procedure. Use it
only for an explicit capture request; it does not authorize installation, login
or external writes on its own.

Use the official `@ticktick/ticktick-cli`, tested at `0.1.14` on October 30, 2026.
The unscoped npm package is a different publisher. See the
[official CLI guide](https://help.ticktick.com/articles/7465251130025443328).
No webhooks, scheduled review or automatic task processing runs here.

```powershell
ticktick --help
ticktick task --help
ticktick task create --help
ticktick project list --json
```

If missing, stop or obtain explicit installation approval before running
`npm install -g @ticktick/ticktick-cli@0.1.14`. With explicit login authorization, use
`ticktick auth login` for browser OAuth. The CLI stores credentials outside the
repo. `auth status` prints a token fingerprint: redact its `Token:` line from
recorded output. Do not inspect credential files or paste tokens into chat.

This machine's non-secret routing and captured task IDs live in
`~/.config/loop-agent/inbox.json`; it is not a portable project dependency.
Choose the account/inbox explicitly on another machine. Built-in Inbox may be
absent from `project list`; do not create a second list called Inbox as a guess.
Version 0.1.14 requires `--project` when creating a task.

```powershell
$captureRoute = Get-Content ~/.config/loop-agent/inbox.json -Raw | ConvertFrom-Json
ticktick task create --project $captureRoute.projectId `
  --title 'Loop capture: Short actionable title' `
  --content 'Question or next action. Source URL/spec. Reason deferred. Capture key: unique-key.' `
  --tags $captureRoute.tag --json
ticktick task get $captureRoute.projectId <returned-task-id> --json
```

Read back the returned ID before claiming capture succeeded. Record its ID/key
in the local routing file. Before retrying an uncertain create, reconcile that
ID or capture key; do not create duplicates blindly. `task search` returned
irrelevant tasks during this run: filter results by exact title/key/tag and do
not treat server search as reliable proof of presence or absence. Avoid dumping
unrelated results into agent context.

Capture deferred ideas within the current task, with prefix `Loop capture:` and
tag `loop-capture`; omit invented dates/priorities. Update or complete an agent's
own captures when the work resolves. Human-task deletion, bulk triage, scheduling,
sharing and changing lists need a task requesting those operations. An inbox item
does not make deleting active code safe: preserve the behavior/compatibility
contract and prove the retirement or replacement first.

## Delegation

Use one owner for shared contracts and integration. Give each worker a task cwd,
reviewed source baseline, owned paths, public dependencies, forbidden edits and
observable checks. Start dependent writers after their shared interface lands.
Require changed paths, artifact identities and actual check results in handoffs.

Codex project roles live in `.codex/agents/`; they inherit parent settings and
permissions. A read-only instruction is not a sandbox. DSH uses the same AGENTS
and task cards; changing child cwd does not create a Git worktree or new authority.
Use the shared checkout and coordinate writes with its integration owner. Current
[Codex subagent documentation](https://learn.chatgpt.com/docs/agent-configuration/subagents)
describes custom roles and model selection. Pick cheaper models explicitly when
available, then compare acceptance quality and total usage.

## Repo host-kit skill and optional installation

Before config, kit/plugin, renderer-adapter or dependency-boundary work, read the
[repo-owned skill](../../skills/loop-host-kits/SKILL.md). AGENTS routes to the source;
no installation is needed inside this checkout. [HK1](../../specs/host-kits.md#8-repo-skill-and-optional-data-driven-installation)
owns the bundled catalog contract. The source-built CLI has an explicit-write-only
[skill manager](skills.md); create/run/build/doctor must not write skills or user
instructions. Its source/fixture and dated client-discovery evidence do not establish
published release behavior or DSH invocation.

## Writing skills

`stop-slop` edits prose: remove filler, repeated contrasts and vague claims.
`i-have-adhd` shapes a response for action: visible next step, short working set,
numbered tasks and continuity. Use the former for reference/spec edits and the
latter when presenting work to the user. Keep uncertainty that affects correctness;
do not manufacture confidence or time estimates to satisfy a style rule.

Reviewed `writing-for-agents` from `mattpocock/skills` at
`a496f5513d4a4cf889bc48e189e579f4b0bdf6aa` and installed it on this machine.
Its useful rules: precise context pointers, one owner per fact and branch-specific
reference material. It is optional tooling, not required to understand this repo.
The reviewed `to-spec` skill assumes tracker publishing and discourages an initial
interview; those defaults do not match this project's question-first workflow.
Do not install a skill bundle merely because its leaderboard count is high.

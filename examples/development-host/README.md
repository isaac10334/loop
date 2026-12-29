# Upgrade the planner without replacing your CLI

This disposable exercise adds checks to a small Cargo project. The installed
planner first checks only the library. It then builds the next planner through
the same development engine. After verification and selection, `check` also
compiles tests. A test-only source error now fails, then the original check runs
successfully again after rollback. The error stays in the scratch project.

Use a **candidate** CLI with `assembly` and `workspace once`, Python 3.11+, the
Rust 1.98.0 toolchain with `wasm32-wasip2`, rustup, a native linker and cached
locked crates. Review the [planner](src/lib.rs), [lock](Cargo.lock) and
[driver](prove.py) first. The driver is the trusted operator for this fixed test,
not a general auto-approver. Only use an empty, private parent directory without
inherited Cargo configuration. Do not point it at a checkout or existing store.

```powershell
python -B prove.py --loop $cli --out $freshDirectory
```

`--wit DIR` selects a copy of the public [planner WIT](../../contracts/workspace-dag/wit/task-dag.wit)
if running outside the SDK. Only the seed uses Cargo directly. `results.json`
records timings, denied attempts, duplicate request recovery and digest-checked
artifacts. No active installation outside the supplied directory changes.

## Build targets from two clients

On Windows x64 MSVC, try `python -B targets.py --loop $cli --out $anotherFreshDirectory`
from the SDK's example directory. This separate fixture uses the same seed and
operator checks. It drives Cargo once in-process and once via the independent
Python client. It compares complete approved plans and the output bytes of a
native utility and a browser-targeted [Component](../composed-filter/README.md).
It preserves each first result before rebuilding. The native program must print
`120`; no browser is started by this test. Use the browser runner with the
reviewed filter providers to test browser execution separately.

## Use the resulting development profile

The CLI never searches a project for an operator policy. In this exercise the
operator's `check.json` sits **beside** `project/` and `store/`. It pins an exact
manifest, generation, absolute paths to a workspace, installation and trusted
tools, executable hashes and a task graph. Start with `graphDigest: null` to
plan only. Review the graph, tools, source snapshot and actual code before
copying the approved `graph.graphDigest` into the policy. Replan after any
policy change. Keep the journal equally private. Use one policy and journal per
writer; different operator files cannot fence each other.

```powershell
$common = @('--policy', "$freshDirectory/check.json", '--journal', "$freshDirectory/journal")
$inputData = @{profile='check'; watch=$false}
$request = @{op='plan'; input=$inputData} | ConvertTo-Json -Compress
$review = & $cli workspace once @common --request $request | ConvertFrom-Json
$review.plan
# After independent review, supply the approved digest and a new public attempt ID.
$request = @{op='execute'; id='check-next'; input=$inputData; approval=$review.plan.approval} | ConvertTo-Json -Compress
& $cli workspace once @common --request $request
```

Use PowerShell 7.3+ to preserve JSON arguments. The same requests work with
`workspace call --addr 127.0.0.1:PORT --epoch N --request $request` while
`workspace serve @common --port 0` owns the journal. Set `LOOP_WORKSPACE_TOKEN`
to a fresh, independent 32-byte random lowercase hex string via the host's
process environment. Do **not** put tokens in command lines, policy or logs.
The caller supplies `addr` and `epoch` from the startup line. Press Enter in the
server console to stop. For a metadata-only browser observer add `--browser-origin
http://127.0.0.1:31111` and a different `LOOP_OBSERVER_TOKEN`. See the
[independent clients](../workspace-client/README.md). A browser is not the
planner: the planner is a Wasm Component in the development host.

One-shot and resident share `loop_host::workspace::Workspace` and
`resident::{Session,Request,Reply}`. `observe` and `cancel` take `id`; `list`
requires no arguments. Reconnect with the **same** ID, input and approval to
join one running watch. Watch must be explicitly enabled in the policy and
reviewed with `watch:true`; it authorizes subsequent changes to the declared
inputs under that same graph. A stale generation or policy stops further runs.
Only status and digests survive restart, not live watches, progress or results.
Never reuse an ID for different work. Reconcile `unknown`, failed or cancelled
effects by checking actual outputs before issuing any new attempt. A journal is
bounded to 512 IDs; archive it deliberately when no jobs remain. A new journal
does not remember previous attempts.

The trusted native executor checks the selected tool before spawn. This does
**not** isolate Cargo build scripts, project configuration, macros, subprocesses,
filesystem or sockets. Offline means no automatic tool acquisition and Cargo
offline mode, not an OS firewall. The driver also checks that a policy under the
project is refused (`E_WORKSPACE_TRUST_ROOT`), unavailable tools fail with
`E_WORKSPACE_TOOL_MISSING`, changed tools fail with `E_WORKSPACE_TOOL_PIN`, and
a throwing project config never runs. Locate or restore the reviewed executable
outside the project and replan; never copy a new digest from project metadata.
For untrusted code, stop at inert inspection or
use a separately isolated machine. For a broken planner, use `assembly active`,
`preview-rollback` and `rollback` with the original operator store, then update
the policy generation after review. No project plugin or service needs to run
for those recovery commands. Use a fresh slot if stored bytes are corrupt.

## Reserve the personal Node

Use `workspace once` for offline work without a listener. For a job that
outlives its client, explicitly start `workspace serve` as above. Keep that
console open. From another console with the same controller token, use the
printed address and epoch and the reviewed input and approval from above.

```powershell
$peer = @('--addr', $addr, '--epoch', $epoch)
function Invoke-WorkspaceRequest($body) {
    $json = $body | ConvertTo-Json -Compress -Depth 8
    & $cli workspace call @peer --request $json | ConvertFrom-Json
    if ($LASTEXITCODE) { throw 'Inspect the job before retrying' }
}
Invoke-WorkspaceRequest @{op='inspect'}
$hold = Invoke-WorkspaceRequest @{op='reserve'; ttlMs=30000}
Invoke-WorkspaceRequest @{op='executeReserved'; lease=$hold.lease; id='held-check'; input=$inputData; approval=$review.plan.approval}
Invoke-WorkspaceRequest @{op='observe'; id='held-check'}
```

`inspect` identifies the workspace service, epoch and worker counts. One policy
has one writer. An idle watch still occupies it. A hold also protects a journal
slot. Plain `execute` cannot take either reserved slot. All controller clients
share the same authority. Browser observers cannot manage capacity.

Before submission, use `renew` with the current `lease` and `ttlMs` (1 to
60000) and replace the lease with the returned one, or `release` with just
`lease`. Unused holds expire on the host's monotonic clock. Admission consumes
the hold once and still checks the approved plan. The timer never terminates
running work. After disconnect or a lost reply, use `observe` with the attempt
ID. Use `cancel` with that ID and wait for termination before reserving again.
Stop with Enter. After interruption reopen the same journal with a fresh
token, address and epoch. Old holds expire and interrupted jobs remain
`unknown`. Inspect outputs before deciding on a new attempt.

On Windows, run the [relocated CLI proof](../../scripts/test-personal-node.py)
with `python -B scripts/test-personal-node.py --loop target/debug/loop.exe --temp D:/`
from the repository root. It uses the cached tools above, a disposable policy
and journal, and a loopback server. It kills an idle watch host to test recovery.

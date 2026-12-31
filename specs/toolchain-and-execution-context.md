# ExecutionContext, Multi-Plugin ToolchainProvider, and Pinned Bootstrap

**Implemented:** a native host can lease an approved, pinned executable and
reject a missing, revoked or tampered tool. The [offline validator](#offline-moonbit-validator) has a separate browser proof.
General browser and remote providers remain [targets](#choosing-a-tool-for-a-task).

## Observable Outcome

The native path uses the Rust traits below. The separate
[`loop:workspace-toolchain` contract](../contracts/workspace-toolchain/wit/toolchain.wit)
describes the consumer's execution resource, not a generated implementation or
an interface for authoring a new toolchain provider. A native guest binding
requires its own execution and refusal tests.

## Authority & Trust Boundaries

1. **Portable Rust core ([`loop-core/src/toolchain.rs`](../crates/loop-core/src/toolchain.rs)):**
   - Owns `ToolPin`, `ToolchainManifest`, `ApprovalPolicy`, `ExecutionGrant`, `ToolchainLease`, `ExecRequest`, `ExecResult`, the Rust `ToolchainProvider` and `ExecutionContext` traits, and `ToolchainRegistry`.
   - Has no OS/process/filesystem/PATH assumptions (`wasm32`-clean).
   - Rejects `"latest"`, wildcards, semver ranges (`^`, `~`, `>`, `<`, `=`), and invalid SHA-256 digests.
   - Enforces grant revocation, explicit approval, `ExecutionMode::Offline` fail-closed checks, and archive/binary SHA-256 verification before issuing a lease.
2. **Native host implementation ([`loop-host/src/toolchain_host.rs`](../crates/loop-host/src/toolchain_host.rs)) and CLI orchestration ([`loop-cli/src/dag_host.rs`](../crates/loop-cli/src/dag_host.rs))**
   - `ProtoCliToolchainProvider` (`provider_id = "proto"`) invokes the explicitly pinned and SHA-256-verified `proto` executable with isolated `PROTO_HOME` under the cache's `toolchains/proto-home`; it does not use ambient `PATH` to locate proto or mutate global `$HOME/.proto`. Where a reviewed plugin needs Git, `loop toolchain check --proto-bin <absolute> --proto-sha256 <pin> --git-bin <absolute> --git-sha256 <pin>` rechecks both executables and exposes only Git's installation directory on the child path. On Windows, when that directory contains Bash, Loop selects it for Proto instead of relying on ancestor shell detection. Trust includes Git's supporting binaries, proto's plugin code, and the local cache owner: executable pins are not a sandbox. A warm cached lease can be used offline. Proto returns the executable path. In v1, set both digests to the executable digest for this provider. A distinct archive pin fails before lookup or installation, including for older cache entries. A sibling file cannot prove what Proto unpacked.
   - `HermeticFixtureToolchainProvider` (`provider_id = "local-fixture"`) is a local-file fixture provider for verification; it checks supplied archive and binary digests and caches the binary. Unit tests use generated executables and a stub Proto CLI. The [live comparison](#running-a-pinned-tool) also uses this adapter to import reviewed local files.
   - `HostExecutionContext` re-checks grant revocation and the cached binary SHA-256 before spawning, clears inherited environment with `env_clear()` (then restores selected Windows system/temp variables and explicit request values), and directly spawns without a shell. This is process hygiene, not OS-level containment; `network_allowed` does not itself restrict online process networking.
3. **Pinned CLI bootstrap ([`scripts/bootstrap-loop.ps1`](../scripts/bootstrap-loop.ps1), [`scripts/cli-pin.json`](../scripts/cli-pin.json)):**
   - On Windows x64, `$loop = & ./scripts/bootstrap-loop.ps1` checks the published ZIP and executable against separate pins. Run `& $loop dag run --help` without Bun, Cargo or an installed `loop`. The default cache is `%LOCALAPPDATA%/Loop/cache/cli/<version>/<sha256>/loop.exe`; `-CacheDir` selects a private alternative. `-Offline` checks cached bytes and never downloads. Review the script and pin together before running either from a checkout.
   - Direct Bun/Cargo commands ([`scripts/build-cli.ps1`](../scripts/build-cli.ps1), `cargo test --locked`, `bun run verify`) remain the baseline and recovery route.

## Guest languages and Playground routes

**Decision and qualification criteria.** The [vision](../VISION.md#the-04-development-target)
keeps Rust in the kernel and native host. For each guest, identify the WIT
world, compiler pin, tool host, output profile and runtime that passed the
same test vectors. Preserve shipped templates, bindings and optional
[MoonBit validator](#offline-moonbit-validator) support. Evaluate Blood only
as an unprivileged guest experiment. A 64-bit compiler cannot qualify the
32-bit VM route. Cryptography and TLS are outside this experiment.

The [Playground](../site/playground.ts) must distinguish these outcomes.
Each route needs its own evidence before the site offers it.

| Route | What to prove |
| --- | --- |
| Direct JavaScript or TypeScript | Identify the supported subset. Run changed source as a preview. Reuse engine code while isolating mutable guest state per run. |
| Direct WAT | Parse edited text with pinned Jco, show line diagnostics and disassembly, reject imports and check test vectors. Report core Wasm separately from a Component assembled and validated against the declared interface. |
| Offline x86 VM (candidate) | Pin the emulator, firmware and complete i386 Linux disk with a compatible compiler such as WABT. Review redistribution rights for every asset. Boot from cache with networking disabled. Compile the same edited WAT and compare outputs with the direct route. |
| Paired Node or Cloud | Check the [executor offer](#preview-executor-routes), show the destination and exact source selection, and require separate authorization for transfer and execution. A route preview proves neither. |

Bound input, memory, time and output. Give each run a revocable grant and
no ambient shell, network or native execution. On cancellation or expiry,
dispose the worker or VM and reject late results. A failed local build
must leave source local. Preserve the draft and allow recovery.

For offline qualification, disconnect after preparing the tools, remove
prebuilt answers, edit two files, repair a mapped error and reopen the draft.
Export source, bindings and pins for CLI replay. Compare the same vectors
against the emitted bytes on a native host. Record initial transfer size,
cold and warm times, memory, disposal and any unverified routes. Check
keyboard operation, cancellation and rollback on desktop and mobile.

## Choosing a tool for a task

**Implemented for standalone checks.** Pass a complete project text map and
an optional target (empty for the default) to
[`loop_host::language_tasks::discover`](../crates/loop-host/src/language_tasks.rs).
It returns a validated `TaskPlan`, the source digest, local dependency edges
with aliases, lockfiles and conventional generated inputs. Discovery reads
no disk and runs no configuration, generator or compiler. An ambiguous root,
missing local manifest or unsupported target fails before tool selection.

| Root | Supported project | Check |
| --- | --- | --- |
| `Cargo.toml` | Locked package, local path dependencies, default sources or a library path, no project Cargo config | Offline locked Cargo check for the tool host |
| `moon.mod` | Literal name and optional version, empty `moon.pkg` or one local import block per package | MoonBit check for Wasm |
| `tsconfig.json` | Strict JSON with only `files` and `compilerOptions`. Options are `target` (ES2020 through ES2024) and optional exact `paths` aliases | TypeScript check without emit |

The host supplies one bounded [source snapshot](../crates/loop-core/src/workspace.rs)
without build output. The node includes every supplied file so indirect imports,
hidden files and checked-in generator output affect action identity. Files under
`generated/` or named `generated.*` or `*.generated.*` are labeled for review.
This conservative closure can over-invalidate. It cannot detect omitted inputs
or establish hermetic execution. Keep `out/` vacant for the host receipt.

The [native proof](../crates/loop-host/tests/language_projects.rs) runs the
same node interface against three local projects. Set `LOOP_CARGO`,
`LOOP_MOON_HOME` (the prepared MoonBit directory), `LOOP_NODE` and
`LOOP_TSC_JS` to approved absolute paths. Run
`cargo test --locked -p loop-host --test language_projects -- --include-ignored`.
The test driver supplies the tools and combines stdout and stderr. Pass that
log and the compiler working directory to `Discovery::diagnostics` for one-based
locations in declared files. Retain the raw log for messages without locations.
The proof covers local checks only. It grants no execution rights and makes
no browser compilation or routing claim.

**Proposed composition.** Language providers can also generate bindings.
A task provider composes those recipes. A toolchain provider resolves and leases
exact tool bytes. An executor uses them in an admitted environment. These roles
can ship together but have different contracts and grants. Adding a tool version
must not require editing the engine. A compiler is not the runtime for its output.

Use [moon toolchains](https://moonrepo.dev/docs/config/toolchain) as a reference
for language integration. [Proto plugins](https://moonrepo.dev/docs/proto/plugins)
manage tools. Neither plugin format automatically satisfies Loop WIT. Proto's
[asdf backend](https://moonrepo.dev/docs/proto/tool-spec) emulates an environment
for third-party scripts, not every asdf installation. Admit those scripts as
executable dependencies. Qualify pinned examples with actual downloads, cold
and offline builds, missing and tampered bytes. Record whether the adapter
verified the archive, the executable or both. Reject a requested guarantee the
provider cannot supply.

### Running a pinned tool

Run `loop toolchain check --offline --fixture-dir <source> --run-tool bun -- task.js`
from a trusted project with an approved local Bun pin. Pass the same manifest
and cache options as for `toolchain approve`. For Proto, supply its binary and
pin instead of the fixture directory. The CLI leases every manifest entry before
running the selected tool in the current directory. Arguments after `--` go
to the tool. The JSON receipt adds `result` with captured output and exit code.
A failed tool fails the command. The timeout is 60 seconds.

Approve the project and arguments separately from the executable. A runtime can
read files, run project code and use the network as the current user. Offline
prevents provider acquisition. It does not isolate a running process. To repair
a bad entry, stop writers, move only the affected cache key directory out of
`toolchains/cas`, run an online check against reviewed sources, then retry offline.
Never change the expected digest to match a corrupt file.

The opt-in [Windows x64 comparison](../scripts/test-tool-providers.ps1) uses a
source-built CLI and fresh project roots under `target/tool-proof`. Review
the script pins, [installer](../scripts/prepare-asdf-bun.ps1), Git for Windows
2.49.0.windows.1 installation and task before authorizing downloads and execution.

| Bun 1.3.14 source | What the host checks |
| --- | --- |
| Local executable | The local provider checks the same raw bytes in both slots. |
| Proto 0.55.4 | A private global config selects the pinned Bun 0.16.8 Wasm plugin. Git can query release tags. Loop verifies the executable only. |
| asdf-bun install hook at `804d9603c473ea616fa078f851fa8380246e2c7a` | The helper checks the release ZIP, extracted executable, Bash and three scripts. The local provider rechecks the ZIP and installed executable. |

**Verified on Windows x64.** All three routes ran the same local JavaScript
task cold and again offline with unavailable acquisition paths. Each rejected
an incompatible platform, absent approval, an offline miss and modified cached
bytes online and offline. Each propagated a failing task and ran again after
explicit quarantine and repair. The network was available during this proof.

The asdf-bun download hook supports Linux and macOS. On Windows the helper
supplies a verified download to the upstream install hook through its ASDF
environment. This qualifies only that hook, without the asdf CLI or Proto's
asdf backend. The harness owns plugin pins and removes its temporary roots.
An ordinary CLI approval pins the tool and does not audit arbitrary plugins.

```powershell
pwsh -File scripts/test-tool-providers.ps1 -Binary $loop -Proto $proto -Plugin $bunWasm -Bun $bun -GitRoot $gitRoot -AllowAcquisition
```

### Offline MoonBit validator

The [Workbench editor](../examples/workbench/README.md#build-moonbit-offline)
uses the provider below for a two-file draft and exports the verified WIT
and wrapper from the same lease alongside source, pins and replay bytes.

The [browser adapter](../tooling/offline-moonbit/provider.mjs) installs one
import-free [validator world](../contracts/checks/wit/contract.wit). It takes
local files and makes no downloads. Use a private, trusted secure origin.
Same-origin scripts can read the cached compiler. Supply only files you have
permission to use. Keep all compiler bytes out of releases and mirrors.

### Install from local files

Use a reviewed copy of the adapter as the trust root. Collect browser `File`
objects from one or more file selections, preserving the following basenames.
The adapter exports the exact list and SHA-256 digests as `pins`.

| Input | Source |
| --- | --- |
| `moonc-web.cjs` | Privately supplied `@moonbit/moonc-worker` 0.1.202611201 (124d61d05). The archive inspected for [the earlier proof](https://github.com/isaac10334/loop/pull/217) had no license file or license field. Confirm applicable terms with the supplier before use. [MoonBit’s general terms](https://www.moonbitlang.com/terms-of-service/) alone do not establish this package’s scope. |
| `builtin.mi`, `prelude.mi`, `builtin.core` | Privately supplied MoonBit 1.0.0-rc3+59b6157b9 release library files for target `wasm`. |
| `contract.wit`, [ffi.mbt](../tooling/offline-moonbit/ffi.mbt), [worker.mjs](../tooling/offline-moonbit/worker.mjs) | Loop validator contract, its scalar wrapper generated by wit-bindgen 0.64.1 and the build worker. Changing the world requires reviewing the binding, pins and signature together. |
| `wasm-tools` and `js-component-bindgen-component` | From Jco 1.15.2 `obj/`, supply each stem with suffixes `.js`, `.core.wasm` and `.core2.wasm`. |
| `config.js`, `environment.js`, `io.js`, `cli.js`, `filesystem.js`, `random.js` | From `@bytecodealliance/preview2-shim` 0.17.9 `lib/browser/`. |

```js
import { installValidator, acquireValidator } from './provider.mjs';

await installValidator(files); // Once per input set. May close the page here.
const lease = await acquireValidator();
try {
  const result = await lease.build({ source, helper, count }, { signal });
  // Check result.error and result.diagnostics before using result.component (base64).
} finally {
  lease.dispose();
}
```

The browser needs Cache Storage, Web Crypto, typed-array base64 and hex
conversion, blob module workers and WebAssembly. Installation verifies all
files before replacing one cache entry. Reopening verifies them again before
creating module URLs. Each build owns a fresh worker and a 30-second deadline.
Abort superseded edits. Completion, failure and cancellation terminate the
worker. Disposal aborts pending builds and revokes all lease URLs. To uninstall,
dispose leases and delete the `loop-moonbit-validator-v1` cache.

The worker compiles `check.mbt` and `helper.mbt` with the binding, links
`wasmExportCheck` as `check`, denies core imports and embeds the pinned world.
Jco creates the Component, checks the exact scalar export and translates it
for browser execution. The worker rejects translated imports before execution.

### Qualify the adapter

With Node 25, the locked dependencies, Playwright and Chrome available, run
from the repository root with paths to the private files and replay tools.

```sh
node tooling/offline-moonbit/run.mjs <moonc-web.cjs> <bundle> <wasm-tools> <wasmtime>
```

The [file picker harness](../tooling/offline-moonbit/inputs.mjs) expects
`builtin/` and `prelude/` under the library bundle directory. Set
`PLAYWRIGHT_MODULE` to an existing module entry if needed. The
[trial](../tooling/offline-moonbit/chrome.mjs) supplies an empty document,
installs offline, closes the page and reopens the cache. It exercises edits
to both files, a mapped error, cancellation during replacement, import denial,
cache corruption and disposal. It reports raw input and assembled module sizes,
install and worker times, and page heap after disposal. Peak worker memory is
outside that sample.

Only independent replay uses pinned Windows x64 executables. Node hashes
each browser result, wasm-tools 1.263.0 validates with GC disabled and
Wasmtime 33.0.0 invokes the same bytes. Neither executable participates in
browser installation, assembly or execution.

## Preview executor routes

The [workspace router](../packages/workspace/src/executor-routing.ts) compares
a build request with a trusted adapter's reviewed source digest, recipe digest,
toolchain, tool host, output profile, SDK, runtime and required working space.
A version 1 offer describes one binding. Hosts must establish its identity,
location, audience and inventory independently. A peer cannot vouch for itself.
Supported outputs are the listed native triples, `browser-js` and `wasm32-wasip2`.
An unknown host, a duplicate ID or a mismatched request excludes the binding.

Review every exclusion before committing. Eligible IDs sort by cost, with
input order breaking ties. Stop if none qualify. A paired candidate requires
an explicit ID, trust and a permitted source audience even when local tools
are missing. No route grants access, transfers source or starts a job.

The local proof rechecks pins, compiler arguments and free disk space
(1 MiB minimum for these fixtures) before staging. Rust emits IR for the
pinned host. Bun emits browser JavaScript. The native DAG separately checks
the process OS, CPU and ABI against tool pins before running the first task
and rechecks the lease before spawn. Its existing platform names assume MSVC
on Windows and GNU on Linux. Unsupported hosts cannot execute those pins.

After [pinning local tools](../packages/workspace/README.md), use the same
Bun executable and a preinstalled Playwright and Chrome. Set
`PLAYWRIGHT_MODULE` to an absolute module path if needed.

```sh
bun tooling/local-build-recipes-proof.ts routes pins.json "$BUN" > routes.json
node tooling/executor-routing-proof.mjs routes.json
```

Both hosts evaluate identical module and request bytes. The browser lacks
a compiler. The paired offer simulates the local inventory under a different
audience. Only the separate local proof executes builds. The
[denial matrix](../packages/workspace/test/executor-routing.test.ts) also
mutates the lock, hidden configuration and transitive source independently.

**Future adapters.** Separate the platform running the tool from its output target. Match OS, CPU,
ABI, SDK, runtime profile, device limits, isolation, trust, connectivity and
budget before ranking eligible providers. Reject unknown architectures rather
than guessing Linux x64. A Windows executable requires a compatible builder or
proven cross-toolchain, not necessarily a Windows editor. Missing tools should
offer an explicit local repair or paired route, never an implicit upload.

## Failure Semantics (Fail-Closed)

| Condition | Error Code | Behavior |
| --- | --- | --- |
| Floating version (`"latest"`, `^1.0.0`, etc.) | `E_TOOLCHAIN_INVALID_PIN` | Rejected before provider lookup or approval |
| Missing explicit host approval | `E_TOOLCHAIN_UNAPPROVED` | Rejected before any acquisition |
| Missing tool under `ExecutionMode::Offline` | `E_TOOLCHAIN_OFFLINE_MISSING` | Fails closed without acquisition |
| Revoked `ExecutionGrant` (at lease or execute) | `E_TOOLCHAIN_GRANT_REVOKED` | Fails closed immediately |
| Tampered archive, cached binary, or `proto` binary | `E_TOOLCHAIN_DIGEST_MISMATCH` | Fails closed before caching or spawning |
| Tampered CLI pin or cached CLI in bootstrap | `E_BOOTSTRAP_DIGEST_MISMATCH` | Fails closed before execution |

## Executable Acceptance

- `wasm-tools component wit contracts/workspace-toolchain/wit`
- `cargo check --locked -p loop-core --target wasm32-wasip2`
- `cargo test --locked -p loop-core toolchain`
- `cargo test --locked -p loop-host toolchain_host`
- `pwsh -File scripts/test-pinned-bootstrap.ps1 -Binary target/debug/loop.exe`

# ExecutionContext, Multi-Plugin ToolchainProvider, and Pinned Bootstrap

Status: **Implemented & Verified (PR 1 vertical slice)** — aligns with `VISION.md`, `LK-40`, and `LK-49`.

## Observable Outcome

Portable workspace kernels (`crates/loop-core`, `wasm32`-clean) plan, validate, and authorize native or remote tool executions strictly behind typed `ExecutionContext` and `ToolchainProvider` capabilities (`contracts/workspace-toolchain/wit/toolchain.wit`). Native tools (`proto`, Cargo, Bun, Node/pnpm, or hermetic local fixtures) are pinned by exact version + platform SHA-256 digests, explicitly approved by the host, cached content-addressed under `.loop/cache/toolchains/cas/`, and executed without ambient `PATH` fallback, shell wrappers, or global machine mutation.

## Authority & Trust Boundaries

1. **Portable Core (`crates/loop-core/src/toolchain.rs`):**
   - Owns `ToolPin`, `ToolchainManifest`, `ApprovalPolicy`, `ExecutionGrant`, `ToolchainLease`, `ExecRequest`, `ExecResult`, `ToolchainProvider`, `ExecutionContext`, and `ToolchainRegistry`.
   - Zero OS/process/filesystem/PATH assumptions (`wasm32`-clean).
   - Rejects `"latest"`, wildcards, semver ranges (`^`, `~`, `>`, `<`, `=`), and invalid SHA-256 digests.
   - Enforces OCap grant revocation (`ExecutionGrant::revoke()`), explicit host approval (`ApprovalPolicy::require_approved()`), `ExecutionMode::Offline` fail-closed checks, and exact archive + binary SHA-256 verification before issuing any `ToolchainLease`.
2. **Native Host Adapters (`crates/loop-cli/src/toolchain_host.rs`):**
   - `ProtoCliToolchainProvider` (`provider_id = "proto"`): thin adapter invoking an explicitly pinned and SHA-256-verified `proto` binary with an isolated `PROTO_HOME` under `.loop/cache/toolchains/proto-home`. Uses that directory as its working directory and restricts config discovery to the isolated global mode. Never mutates global `$HOME/.proto` or machine `PATH`. Where a reviewed plugin needs Git, `toolchain check --proto-bin <absolute> --proto-sha256 <pin> --git-bin <absolute> --git-sha256 <pin>` rechecks both executables and exposes only Git's installation directory on the child path. Trust includes Git's supporting binaries, proto's plugin code, and the local cache owner: executable pins are not a sandbox. Offline cached leases need no discovery.
   - `HermeticFixtureToolchainProvider` (`provider_id = "local-fixture"`): hermetic local-fixture adapter for offline/CI verification proving multiple plugins behind one `ToolchainProvider` contract.
   - `HostExecutionContext`: re-checks `ExecutionGrant` revocation and cached binary SHA-256 immediately before spawning, clears ambient environment (`env_clear()`), and spawns binaries directly without a shell.
3. **Pinned CLI Bootstrap (`scripts/bootstrap-loop.ps1`, `scripts/cli-pin.json`):**
   - On Windows x64, `$loop = & ./scripts/bootstrap-loop.ps1` checks the published ZIP and executable against separate pins. Run `& $loop dag run --help` without Bun, Cargo or an installed `loop`. The default cache is `%LOCALAPPDATA%/Loop/cache/cli/<version>/<sha256>/loop.exe`; `-CacheDir` selects a private alternative. `-Offline` checks cached bytes and never downloads. Review the script and pin together before running either from a checkout.
   - Direct Bun/Cargo commands (`scripts/build-cli.ps1`, `cargo test --locked`, `bun run verify`) remain intact as the baseline and recovery route.

## Failure Semantics (Fail-Closed)

| Condition | Error Code | Behavior |
| --- | --- | --- |
| Floating version (`"latest"`, `^1.0.0`, etc.) | `E_TOOLCHAIN_INVALID_PIN` | Rejected before provider lookup or approval |
| Missing explicit host approval | `E_TOOLCHAIN_UNAPPROVED` | Rejected before any download/install |
| Missing tool under `ExecutionMode::Offline` | `E_TOOLCHAIN_OFFLINE_MISSING` | Fails closed with zero network/provider spawn |
| Revoked `ExecutionGrant` (at lease or execute) | `E_TOOLCHAIN_GRANT_REVOKED` | Fails closed immediately |
| Tampered archive, cached binary, or `proto` binary | `E_TOOLCHAIN_DIGEST_MISMATCH` | Fails closed before caching or spawning |
| Tampered CLI pin or cached CLI in bootstrap | `E_BOOTSTRAP_DIGEST_MISMATCH` | Fails closed before execution |

## Executable Acceptance

- `wasm-tools component wit contracts/workspace-toolchain/wit`
- `cargo check --locked -p loop-core --target wasm32-wasip2`
- `cargo test --locked -p loop-core toolchain`
- `cargo test --locked -p loop-cli toolchain_host`
- `pwsh -File scripts/test-pinned-bootstrap.ps1 -Binary target/debug/loop.exe`

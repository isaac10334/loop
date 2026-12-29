# Independent HK-09 verification

Owned scripts do not edit shared manifests, locks, policy, runtime source or downstream applications.

## Check one trusted provider in Chrome and Wry

Use an interactive Windows desktop with WebView2, PowerShell 7, Bun, Node,
Windows tar and the prepared checkout. Set `PLAYWRIGHT_MODULE` to an existing
absolute Playwright or Playwright Core entry module and `CHROME_EXECUTABLE`
to the absolute Chrome executable. From the checkout root run

```powershell
$cli = ./scripts/build-cli.ps1
$out = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
bun tooling/host-kit-verification/provider-pair.ts $cli $out
```

The check copies the CLI, packs the built SDK locally and prepares two fresh
starters outside the checkout. It evaluates their trusted configs and opens
real Wry windows. Inspect `browser-plan.json` and `native-plan.json` under
`$out` for the kit, profile, coordinator, provider source hash and named
`example:hello/status@1` service `main`. Each launch must match its target's
plan. These TypeScript factories run with host privileges. The private native
pack stays separate. This check covers neither guest isolation nor publication.

Compare `browser-result.json` and `wry/result.json`. A advances alone, B
advances after A stops, and a fresh A starts at 1 while B stays at 2.
Each successful launch must finish delayed provider cleanup once before
Chrome acknowledges disposal or Wry publishes its terminal record.
Both targets refuse an unsupported profile, a busy profile and a provider
that registers `other` instead of `main`.

On that last refusal, both providers finish cleanup. Native releases its
reservations. Chrome reports failure before returning a runtime, so the
supervisor receives no disposal acknowledgement and retains the failed
epoch's instance and profile locks. The test checks those locks separately
from successful shutdowns. Keep the output local for inspection and use a
fresh directory for each run.

## Other verification commands

- `bun test tooling/rust-boundaries.test.ts`: declared local Cargo graph fixtures. Optional, inactive target, build/dev/proc-macro, alias and workspace-inherited edges count. Feature defaults and strong/weak forwarding are interpreted without asking Cargo for an active target graph. Unknown local owners, source overrides, path escapes, cycles and inward native reachability fail.
- `bun tooling/rust-boundaries.ts [--json]`: current workspace graph. Current desktop CLI → host and optional Windows Tao/Wry are intentional positives. Native-default prohibition applies to library roots, not the explicitly desktop CLI. Normal Wasmtime dependencies remain legal in the existing concrete host; pure plan consumers are portable and cannot reach Wasmtime even through an inactive edge.
- `bun tooling/host-kit-verification/packed-consumer.ts <tarball-directory>`: independently consumes already-produced public tarballs outside the checkout in Bun and Node. No source copies/private imports, builds, publishing or global installs. Verifies custom third-party kit resolution, inert coordinator hooks, plain-data rejection, public provider lifecycle/instance independence and private export denial. Temporary consumer is retained and printed for review. Install scripts are disabled. All local workspace dependencies must already be available as tarballs; this is not a production registry availability claim.

- `bun test tooling/host-kit-verification`: independent conditional-import/hidden-platform-edge, factory-profile and nominal-grant/lifecycle regressions. The Node serializer regression intentionally uses Node, because Bun's inherited-array `toJSON` behavior differed during the audit. A controlled Worker unit verifies disposal-completion identity; it is not engine evidence.
- `bun tooling/host-kit-verification/browser-artifact.ts <browser-artifact-directory> [relocated-directory]`: compare all four emitted static files by SHA-256; reject known checkout/platform/dev-only leaks; bind Component bytes, prepared translation plan and every adapter byte to their pins.
- `bun tooling/host-kit-verification/translation-tamper.ts <browser-artifact-directory>`: use installed public artifacts in actual Chrome to reject missing translation pins, changed plans/adapters and changed Component bytes, then boot/dispose the intact artifact. Uses existing browser tooling only; generates an owned temporary profile and random endpoint.
- `bun tooling/host-kit-verification/relocated-cli.ts <produced-loop.exe> [public-tarball-directory] [private-fixture-directory]`: relocate the binary, check browser/headless/native pins against reviewed packs, create both legacy starters, inspect the catalog, check trust before evaluation, detect changed transitive input and reject stored-plan digest tampering. The full gate requires four public browser SDK packs in `target/npm-pack` and a separately prepared **private** `@loop-kit/host-native` pack in `target/npm-pack-private` by default. No workspace pack is needed. Native inspection does not launch a window.
- `bun tooling/host-kit-verification/registry-starters.ts <extracted-loop.exe>`: after npm promotion, verify the ZIP’s headless and browser starters without rewriting their manifests. Install with a fresh cache, match selected package versions and public npm integrity, repeat the frozen install offline and evaluate the trusted starter. This does not test private native packages.
- The opt-in CLI tests (`LOOP_TEST_CLI`) and browser reload check (`LOOP_KIT_TEST_BINARY`) use the same default pack directories. Only native tests need the private pack. These fixture checks install reviewed archives offline with scripts disabled in generated projects, not SDK source copies. Neither local pack checks nor a passing CLI fixture prove registry availability.
- `bun tooling/host-kit-verification/crate-artifact.ts <actual.crate> [--check-current <checkout>]`: inspect actual tar contents, close every literal Rust embedded-file reference inside the archive, verify artifact hashes and optionally compare recorded build input hashes with the current checkout. Reports unlisted embedded inputs separately; compilation is a different gate.

The declared-manifest checker does not audit third-party registry implementations, compile Rust or prove target availability. Keep locked Cargo metadata/tree, no-default/all-feature/headless/Windows compilation and release relocation gates. It is intentionally independent of Cargo's feature-selected active graph.

Required artifact gates remain separate: real browser Component execution and same-byte receipts; native window/Wasmtime execution; copied standalone CLI archive with embedded evaluator/catalog/starters and no checkout reads; relocated browser output free of Bun/native inputs and production pairing secrets. Source tests and public tarball resolution cannot replace those gates.

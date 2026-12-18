# Languages and runtime compatibility

Choose the host first. Two projects can both contain a `.wasm` file and still
require different imports, entry points and grants. A **world** in WebAssembly
Interface Types (WIT) describes the interfaces a Component imports and exports.
A host **profile** narrows that contract to a particular execution environment.

| What you want to run | Route | Boundary |
| --- | --- | --- |
| TypeScript service inside your own app | [Standalone SDK](providers.md) | No CLI or Wasm needed. Host code is trusted. |
| Browser UI | [Browser starter](quickstart.md#run-the-installed-browser-starter) | Bun handles config and bundling. Application modules must be browser-safe. |
| Background TypeScript service | [Headless kit](composition.md#run-without-a-window) | Trusted Bun process, no renderer or standalone build. |
| Fixed-step Rust game | [Game quickstart](quickstart.md) | Windows Vulkan viewport or headless trace replay. `game-app` and `authored-game` are distinct worlds. |
| Desktop notes application | [Rust starter](native.md) | Windows WebView2 or headless actions. Rust uses the async application world; the TypeScript guest template uses a separate synchronous ABI. |
| A data function in a custom world | [CLI WIT example](cli.md#call-your-own-wit-world-without-host-access) | Synchronous data only. No imported host services, resource handles, callbacks or streams. |
| Async document or semantic guest | [Browser worker](../../packages/component-polyengine/README.md) or [native adapter](../../packages/host-native/README.md) | Experimental, with reviewed Rust guests. Check exact world, artifact, budgets and grants. |

Other guest languages remain untested until an authored guest passes the
relevant execution, ownership and denial checks. TypeScript and Rust host APIs
are separate implementations, not interchangeable generated bindings.

## Browser execution

The official browser kit can run TypeScript directly. For Components, the
separate Polyengine 0.6.7 adapter runs reviewed document and semantic profiles
or import-free string and byte calls in dedicated workers. The pure profiles
don't supply a filesystem, clock, network or document provider. Terminating a
worker stops guest execution; trusted host callbacks must still honor cancellation.

**Decoded message limits don't bound allocations before decoding.** Polyengine's
public API doesn't expose a canonical ABI pre-lift allocation limit. Restrict
artifacts to reviewed inputs. Chrome and Edge results don't establish support
for other engines or WebView2.

## Native execution

In the private TypeScript native kit, Wasmtime runs Components and Tao/Wry owns
window presentation. The semantic bridge accepts column, row, text, button,
input, toggle and select. Unsupported elements and fields fail instead of
disappearing. Test focus, close and event handling in a real window; a headless
protocol check can't exercise them.

The Rust document runtime uses fuel to limit guest-to-host data before decoding.
That protection differs from the browser adapter's decoded checks. Both still
need per-use grants. If a write may already have committed when a call fails,
check its revision before retrying. Cancellation can't undo a committed write.

## Version identities

A package version selects distributed code. The kit ID, profile, WIT package,
capability version and config schema each identify a different contract. For
example, `@loop-kit/host-browser` 0.2.0 can select
`loop:profile/browser-ts@0.1.0`. Don't rewrite the profile to `0.2.0`.

Use package-root imports. The API pages show declarations from the site build;
compare them with the installed package before depending on a symbol. The
native kit, scripting and workspace TypeScript packages are private. Check
[per-channel versions](installation.md#published-packages-versus-cli-channel)
separately from [capability support](support.md).

## Migrate from 0.1.1

Keep the original project and a working binary. Test a copy with the new CLI
before changing the application's dependencies. A fresh starter in a sibling
directory is useful for comparing manifests without overwriting your work.

- **Game:** keep the original `game-app` bindings when replaying its traces.
  A CLI upgrade doesn't convert the guest into `authored-game`. Compare the
  same trace under the same scope. Review tool hashes again if approvals name
  Rust shims rather than the resolved binaries.
- **Browser or service:** keep generated pins and the matching lock together.
  If you update the SDK, check that two launches have independent state and
  stopping one doesn't interrupt the other. For a browser app, test typing
  across renders: an unchanged model value preserves a focused draft. Render
  the committed value after blur. A changed control type creates a new node.
- **Host SDK:** in `@loop-kit/host` 0.1.2, changing the rights snapshot from
  `createAttenuatedGrant` doesn't change the grant. With `createCheckpointStore`,
  edit `draft.candidateState` **before** calling `promote`. Validation runs on
  a separate copy. A concurrent commit, rollback or revocation can invalidate
  the attempt. Recheck authority and begin a fresh draft; rolling back owned
  state cannot undo external I/O.

If a check fails, [restore the matching binary, locks and data](installation.md#upgrade-or-roll-back).
Don't try to repair a compatibility mismatch by granting more access.

# Quickstart: external Rust game host (Windows) and browser counter

Start with an external Rust game hosted by the [Windows Loop CLI](installation.md). The original `game-app` starter needs no repository clone, `--host-source` override or JavaScript.

## 1. Create, inspect, build, and run a native Rust game host

Prerequisites: Windows 11 x64, Rust `1.98.0` with `wasm32-wasip2`, MSVC Build Tools, a Vulkan-capable GPU for the native viewport (headless replay runs without a GPU), and the installed Loop CLI (`loop`, v0.1.1 or v0.2.0).

```powershell
# 1. Scaffold an external Rust fixed-step Component game (works in paths with spaces)
loop create my-game --template game --language rust --yes

# 2. Inspect manifest, lockfile hashes, and pinned tools inertly (executes nothing)
loop inspect my-game --json

# 3. Approve pinned Rust tools (cargo/rustc SHA-256) and run the build DAG
loop build my-game --approve-tools

# 4. Run the real native wgpu viewport + keyboard-accessible semantic Loop UI
#    Right-click viewport to capture pointer; Escape or focus loss releases; Tab navigates HUD
loop run my-game

# 5. Replay the exact input trace headlessly from a scoped checkpoint
loop run my-game --headless --scope run-1 --trace my-game/assets/trace-prefix.json --save-checkpoint my-game/.loop/cp.json
loop run my-game --headless --scope run-1 --checkpoint my-game/.loop/cp.json --trace my-game/assets/trace-suffix.json

# 6. Offline frozen replay (no downloads, verifies Cargo.lock & build DAG cache)
loop run my-game --offline --headless --scope run-1

# 7. Stop a named running instance without disturbing siblings
loop stop native --root my-game --json
```

> **Choosing the right template:**
> - `--template game --language rust --yes`: Native `wgpu` viewport + semantic Loop UI + fixed-step Rust Component + headless replay (no WebView2, no JS).
> - `--template desktop --language rust --yes`: WebView2 (`wry`) desktop starter.
> - `--kit native`: TypeScript starter requiring Bun and a separately reviewed **private** `@loop-kit/host-native` artifact. It is not a public npm route.

---

## Run a headless service

Use the installed Windows CLI and Bun 1.3.14 for this TypeScript example. The
`headless` kit starts a service that stays running. The Rust game's `--headless`
flag replays a trace and exits. Neither route needs a window.

From a directory outside any workspace, create a new project. Inspecting it does
not execute the configuration or install dependencies.

```powershell
loop create ticker --kit headless --yes
loop inspect ticker --json
```

Review `ticker/loop.config.ts`, `ticker/src/app.ts` and the dependencies in
`ticker/package.json`. This starter pins `@loop-kit/host` and
`@loop-kit/capabilities` at `0.1.0` with CLI v0.1.1, or `0.1.2` with the v0.2.0 candidate.
Keep the generated pins. Use the [published CLI and matching SDKs](installation.md) rather than substituting versions.
Install without lifecycle scripts and inspect the new `bun.lock` before use:

```powershell
cd ticker
bun install --ignore-scripts
# After reviewing the lock:
bun install --frozen-lockfile --ignore-scripts
cd ..
```

The configuration and application run with your user permissions, outside a
sandbox. Only after reviewing them, grant trust for this run:

```powershell
loop run ticker --config loop.config.ts --target service --instance service-local --trust-local-config
```

Expect `Headless application ready` and a message every five seconds. In another
terminal in the **parent** of `ticker`, stop that instance:

```powershell
loop stop service-local --root ticker --target service
```

The first command exits and the messages stop. Without `--trust-local-config`
a new project refuses to run with `E_CONFIG_TRUST`. See [headless composition](composition.md#run-without-a-window) for service ownership and cleanup.

## Run the installed browser starter

Use the [matching CLI and npm versions](installation.md). Start outside any workspace:

```powershell
loop create greetings --kit browser --yes
cd greetings
loop inspect . --json
# Review the pinned dependencies first.
bun install --ignore-scripts
# Review bun.lock, loop.config.ts and src before granting trust.
bun install --frozen-lockfile --ignore-scripts
loop run . --config loop.config.ts --target web --instance greetings-local --trust-local-config
```

Open the printed loopback URL. Use **Next** with the mouse and keyboard to
advance the greeting. Keep the tab open and run this from another terminal in
`greetings` so the browser can acknowledge cleanup:

```powershell
loop stop greetings-local --root . --target web
```

## 2. Build a browser counter (TypeScript host kit)

Run a small TypeScript application with an editable increment amount, keyboard and
pointer controls, and a provider that owns the count. The official browser kit
creates the host, injects the application scope and renders semantic UI through
the DOM adapter.

## Prerequisites

This is a **source-build and reviewed-pack preview**. Use Bun 1.3.14, npm, `tar`,
a browser and a current source-built Loop CLI. The Windows v0.1.1 CLI includes
config commands, but this example checks a matching source build and packs.
Follow [installation](installation.md) first. The
commands below use PowerShell from the Loop checkout root. They do not publish
packages or open a native window.

Obtain reviewed package tarballs and their checksum inventory using the
[release preparation instructions](../../RELEASING.md). The example needs
`@loop-kit/capabilities`, `@loop-kit/host` and `@loop-kit/ui` at `0.1.2`,
plus `@loop-kit/host-browser` at `0.2.0`. These are prepared versions. Do not
substitute workspace links or assume these versions are on npm.

## Prepare a standalone application

Choose a **new, absent** output directory outside the checkout:

```powershell
$output = Join-Path $env:TEMP ('loop-counter-' + [guid]::NewGuid())
bun examples/host-kits/custom-provider/prepare-fixture.ts target/npm-pack $output
$consumer = Join-Path $output 'consumer'
```

The preparer inspects the four required package archives, copies their exact bytes,
records SHA-256 hashes and installs offline with lifecycle scripts disabled. Only
the generated consumer receives relative tarball pins and lockfiles. An existing
output directory is refused rather than overwritten.

## Inspect, run and stop

```powershell
$loop = './target/debug/loop.exe'
& $loop inspect $consumer --json
& $loop inspect $consumer --evaluate-config --config official.config.ts --trust-local-config --target counter --json
& $loop dev $consumer --config official.config.ts --trust-local-config --target counter --instance counter-demo --json
```

The first inspection does not execute config. The next two commands explicitly
trust executable local config, which has same-user host authority; this is not a
sandbox. Open the **reported loopback origin**. It uses an allocated port, not a
fixed URL.

Click **Increment**: `Count: 0` becomes `Count: 1`. Change the labeled amount to
`5`, then leave the input to commit its change. Activate the button with Enter or
Space to add five. An amount of `0`, a fraction or text disables the button and
shows validation feedback. The provider also rejects invalid direct calls.

From another terminal, set the same `$consumer` and stop the named instance:

```powershell
& ./target/debug/loop.exe stop counter-demo --root $consumer --json
```

Keep the browser tab open until the command returns. Stop waits for the application
task and provider cleanup and clears the rendered surface. If the tab disappears
first, disposal may go unconfirmed; see [errors and recovery](cli.md#errors-and-recovery). A new launch starts at zero; the example does not persist state.

## Build static output

After stopping the development instance:

```powershell
& $loop build $consumer --config official.config.ts --trust-local-config --target counter --json
```

Serve the reported `dist/counter` directory with your static HTTP server. Its HTML
and JavaScript can be moved together; the browser does not need the source checkout
or Bun coordinator at runtime.

## Change the application

In the prepared consumer, edit `app.ts` for semantic frames and input handling,
`counter-provider.ts` for count state and operation validation, and
`official.config.ts` for explicit kit/provider/renderer composition. The app acquires
`example:counter/value` at exact version `1` and named service `primary`; neither
that identity nor an enabled button grants permission.

The kit owns the surface and closes event reads on shutdown. The application owns
its event task through the injected scope; it does not create a second host or
dispose the borrowed surface. Continue with [examples](examples.md) for source
entry points and the optional custom-kit extension.

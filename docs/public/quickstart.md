# Quickstart: external Rust game host (Windows) and browser counter

Start with an external Rust game hosted by the [Windows Loop CLI](installation.md). The original `game-app` starter needs no repository clone, `--host-source` override or JavaScript.

## 1. Create, inspect, build, and run a native Rust game host

Use Windows 11 x64, the published Loop CLI v0.2.0, Rust `1.98.0` with `wasm32-wasip2`, MSVC C++ Build Tools and the Windows SDK. Only the native viewport needs a Vulkan-capable GPU. Run these commands in PowerShell outside any workspace. The first build downloads dependencies and runs trusted Cargo code.

```powershell
# 1. Scaffold an external Rust fixed-step Component game (works in paths with spaces)
loop create my-game --template game --language rust --yes

# 2. Review the manifest, lockfile hashes and resolved Cargo and rustc paths and hashes.
loop inspect my-game --json

# 3. Only if those are the tools you trust, approve them and build.
loop build my-game --approve-tools

# 4. Save the first part of the trace and resume from that checkpoint.
loop run my-game --headless --scope run-1 --trace my-game/assets/trace-prefix.json --save-checkpoint my-game/.loop/cp.json
loop run my-game --headless --scope run-1 --checkpoint my-game/.loop/cp.json --trace my-game/assets/trace-suffix.json

# 5. Replay the full trace offline with the cached dependencies.
loop run my-game --offline --headless --scope run-1
```

Both the resumed run and the full replay should end at `scene.tick` 8 with the same `stateSha256`. Use a new checkpoint filename if you repeat the first run. To open the native window, run `loop run my-game`. Right-click to capture the pointer, press Escape or switch windows to release it, and use Tab to navigate the controls. While it's running, stop just that instance from another terminal in the same parent directory:

```powershell
loop stop native --root my-game --json
```

The starter uses the sample renderer. For your own camera, lights and mesh, use v0.2.0's separate [authored scene contract](https://github.com/isaac10334/loop/blob/v0.2.0/crates/loop-cli/WINDOWS.md#supply-your-own-game-scene).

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
`@loop-kit/capabilities` at `0.1.2` with CLI v0.2.0, or `0.1.0` with v0.1.1.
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

Use the [Windows v0.2.0 CLI](installation.md), Bun 1.3.14, npm and a browser.
The [tagged counter](https://github.com/isaac10334/loop/tree/v0.2.0/examples/host-kits/custom-provider)
uses the same four public packages as the browser starter. You only need the
example files, not the Loop workspace.

## Prepare a standalone application

In PowerShell outside any workspace, download the example into a new directory:

```powershell
$base = 'https://raw.githubusercontent.com/isaac10334/loop/v0.2.0/examples/host-kits/custom-provider'
New-Item -ItemType Directory counter -ErrorAction Stop
cd counter
$files = 'package.json','loop.package.json','official.config.ts','loop.config.ts',
         'counter-kit.ts','counter-runtime.ts','counter.ts','counter-provider.ts','app.ts'
foreach ($file in $files) {
  Invoke-WebRequest "$base/$file" -OutFile $file -UseBasicParsing -ErrorAction Stop
}
```

Review the files and pins. The source inventory includes both package locks,
so create the npm lock first, then let Bun import it. Review the locks and
installed packages before trusting the application.

```powershell
npm install --package-lock-only --ignore-scripts
bun install --ignore-scripts
bun install --frozen-lockfile --ignore-scripts
```

## Inspect, run and stop

```powershell
loop inspect . --json
loop inspect . --evaluate-config --config official.config.ts --trust-local-config --target counter --json
loop dev . --config official.config.ts --trust-local-config --target counter --instance counter-demo --json
```

The first inspection does not execute config. The next two commands explicitly
trust executable local config, which has same-user host authority; this is not a
sandbox. Open the **reported loopback origin**. It uses an allocated port, not a
fixed URL.

Click **Increment**: `Count: 0` becomes `Count: 1`. Change the labeled amount to
`5`, then leave the input to commit its change. Activate the button with Enter or
Space to add five. An amount of `0`, a fraction or text disables the button and
shows validation feedback. The provider also rejects invalid direct calls.

From another terminal in `counter`, stop the named instance:

```powershell
loop stop counter-demo --root . --json
```

Keep the browser tab open until the command returns. Stop waits for the application
task and provider cleanup and clears the rendered surface. If the tab disappears
first, disposal may go unconfirmed; see [errors and recovery](cli.md#errors-and-recovery). A new launch starts at zero; the example does not persist state.

## Build static output

After stopping the development instance:

```powershell
loop build . --config official.config.ts --trust-local-config --target counter --json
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

# Customize composition and extend a host kit

Change the first greeting in the [installed browser starter](quickstart.md#run-the-installed-browser-starter).
Keep its **Next** button, renderer and shutdown behavior. This change needs one
provider option, not a new kit.

## Select an application, provider and renderer

Stop the starter, then open `greetings/loop.config.ts`. Here's the v0.3.0
configuration with the fields spread out:

```ts
import { defineConfig } from '@loop-kit/host';
import { browser, semanticDom } from '@loop-kit/host-browser';
import { statusPlugin } from './src/status';

export default defineConfig({
  schemaVersion: 1,
  source: { manifest: './loop.package.json' },
  targets: [{
    id: 'web', kit: browser({}),
    application: { specifier: './src/app.ts', export: 'start' },
    plugins: [statusPlugin(), semanticDom({ key: 'dom', root: '#app' })],
  }],
});
```

The `web` target starts `src/app.ts`. The first plugin declares the status
provider. The second maps semantic controls into the `#app` root the host owns.
It doesn't give a guest raw DOM access. Selecting a native kit likewise grants
no window, file or network access to a guest.

From `greetings`, `loop inspect . --json` reads literal metadata without
importing config. Config evaluation, run, dev and config-mode build execute
trusted local code with your user permissions. Check the application module,
source inventory in `loop.package.json`, installed packages and frozen dependency
lock before granting trust. List new source files in the inventory when you
add them.

## Add behavior without replacing the kit

1. In `src/status.ts`, change `options: { greeting: 'Hello from Loop' }` to
   `options: { greeting: 'Proof' }`.
2. Run the reviewed project from `greetings`:

```powershell
loop run . --config loop.config.ts --target web --instance proof --trust-local-config
```

Open the printed loopback URL. You should see `Proof: 1` before you press
anything. Activate **Next** to see `Proof: 2`. The first render already calls
`next()` in `src/app.ts`. The provider in `src/status-provider.ts` owns the
count, so you can change how the count advances without editing the button.

Keep the tab open. In another terminal in `greetings`, run:

```powershell
loop stop proof --root . --target web
```

Restart with the same run command to see `Proof: 1` again. The kit creates a
fresh host and scope per launch. The app borrows them and the rendering surface;
it mustn't dispose that surface itself. If shutdown isn't acknowledged, check
[errors and recovery](cli.md#errors-and-recovery) before replacing the instance.

A browser runtime module exports `setup({ host, scope, signal, options, ports })`;
the app exports `start({ host, scope, surface, signal })`. Use the
[provider guide](providers.md) to connect those two. Keep Bun-only code in the
coordinator. A browser module can't import a coordinator closure; calling a
service there requires an explicit bridge. Static output rejects coordinator-only
providers.

## Run without a window

Start from the [headless starter](quickstart.md#run-a-headless-service). It uses
`headless()` from `@loop-kit/host`, with no renderer or application surface. Its
`loop.config.ts` selects the `service` target:

```ts
import { defineConfig, headless } from '@loop-kit/host';
export default defineConfig({
  schemaVersion: 1, source: { manifest: './loop.package.json' },
  targets: [{ id: 'service', kit: headless(), application: { specifier: './src/app.ts', export: 'start' } }],
});
```

For a visible cleanup check, replace `ticker/src/app.ts` with this timer:

```ts
import type { HeadlessApplicationContext } from '@loop-kit/host';
export function start({ scope, signal }: HeadlessApplicationContext) {
  signal.throwIfAborted();
  let count = 0;
  const timer = setInterval(() => console.log('Tick', ++count), 5000);
  scope.defer(() => clearInterval(timer));
}
```

Run and stop `service-local` as in the quickstart. Expect `Tick 1` after five
seconds. After stop, the timer should fall silent. `start` returns once it has
registered cleanup. Don't await the whole service lifetime inside it: attach
long-running work to the scope and observe cancellation.

This kit runs trusted TypeScript in the evaluator process. It supplies no guest
isolation, network grant, chat transport or audio processing. Headless `dev`
doesn't watch sources, and standalone headless `build` returns
`E_BUILD_UNSUPPORTED`. The [Rust starter's `--headless` flag](native.md) runs
a different application interface and can't select this kit.

## When a custom kit is justified

Use a custom kit when you need to own startup, shutdown or an adapter the
existing kit can't supply. The [counter's custom kit](examples.md#extend-a-kit-explicitly)
uses its own identity and coordinator hooks. A different application template or
service implementation doesn't require a new kit.

Declare supported profiles, runtime modules and elements. Check actual provider
and renderer registrations against those declarations. Unwind partial startup
and make repeated stop requests await the same cleanup. Test with two concurrent
instances: stopping one should leave the other usable.

Keep DOM mapping in the renderer, native process supervision in the native
adapter, and trust, builds and endpoints in the CLI. TypeScript APIs don't need
matching Rust crates. Use WIT for a language-neutral guest/host interface.
Compare the [browser kit](../../packages/host-browser/README.md),
[private native kit](../../packages/host-native/README.md) and
[support catalog](support.md) before designing an adapter.

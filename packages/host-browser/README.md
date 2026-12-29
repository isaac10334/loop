# @loop-kit/host-browser

Browser kit factories are inert typed composition data. The CLI owns config trust,
bundling and loopback endpoints; the browser bootstrap owns a fresh host and scopes.
Before setup `bootstrapBrowser` verifies the HK1 plan with the same Rust code
as native inspection. Use a resolved plan, not a hand-written placeholder ID.
The page must allow Wasm compilation. A digest is not a grant or a signature.

```ts
import { browser } from '@loop-kit/host-browser';
const kit = browser({ profile: 'loop:profile/browser-ts@0.1.0', listen: { hostname: '127.0.0.1', port: 0 } });
console.log(kit.identity.id);
```

`browser` supports `loop:profile/browser-ts@0.1.0` and explicitly selected
`loop:profile/browser-components@0.1.0`; selecting the latter does not itself load
or authorize a Component. Add `semanticDom({key:'dom', root:'#app'})` from this
package to the target when you want trusted semantic DOM rendering (opt-in so
non-DOM/WebGPU browser apps get no implicit DOM side effects). Runtime modules export
`setup({host, scope, signal, options, ports})`; application modules export
`start({host, scope, surface, signal})`, receiving the **already composed** objects.
Do not create/discover a second host or independently dispose the borrowed surface.

`bootstrapBrowser({plan, modules, root?, workerUrl?, signal?})` consumes the validated
resolved plan plus a bundler-generated static map of public module namespaces keyed
by exact specifier. It executes contributions sequentially, compares actual provider
and explicit renderer registrations with declared keys, mounts the renderer and
starts the application. Coordinator/Bun providers require a reviewed remote bridge
and are rejected in static browser output. No config closure crosses realms.
Source/module/lock currency belongs to the plan evaluator/build owner; the runtime
module map alone does not establish that its bytes match a resolved source digest.

The returned runtime provides `dispose(reason?)`. Failure and repeated stop share
one completion. Abort closes pending surface event reads synchronously and starts
`host.dispose` (including registration activation abort) **before** awaiting scope
task joins; partial starts unwind with aggregate primary/cleanup failures. Providers
must register cleanup before acquisition awaits. Trusted ordinary TS can ignore
cancellation and is not sandboxed; forced guest termination belongs to a dedicated
worker. Each bootstrap has independent host/provider/surface state, never a global
mutable registry. The caller retains endpoint and outer-process ownership.

`browser({assets: [{source, path, sha256}]})` declares pinned binary/text output
assets without embedding them in the 1 MiB authored source snapshot. `source` is a
project-relative regular file; `path` is a portable lowercase output basename.
The CLI independently rejects traversal, reserved/colliding names and symlinks,
checks each digest during evaluation and again during copying, and includes the
binary input in source-currentness checks. Limits: 16 assets, 32 MiB each, 64 MiB
total. Assets are copied into static and live output and served only by their
declared names. This is artifact delivery, not permission for a guest to read files.
Use `validateBrowserAssetManifest`, `syncBrowserAssetDigests`, `verifyBrowserAssetDigests`
(or `bun tooling/browser-assets.ts check|sync`) to keep pinned asset manifests current
without relaxing byte-level SHA-256 verification, and `composeBrowserPlugins({shell, renderer, plugins})`
to share shell-before-renderer plugin ordering across CLI and dev configs.

`createDomSurface({root, signal})` retains nodes by key and semantic type across
validated frames. The root is exclusive. A changed type starts a new control.
An unchanged model value leaves the focused text draft alone. During composition,
the browser owns the text. Render the committed model after blur to accept or
reject the draft. Read events continuously: a new revision invalidates queued
events. Dispose the owner to close reads and cancel pending frames.

Use `createWindowedList` for a separate fixed-height scrolling root. The host
looks up only visible rows, overscan and at most one focused row. It sends the
same bounded semantic frames, not a new list protocol. See the
[indexed notes example](../../tooling/host-browser/README.md#retained-controls-and-windowed-notes)
for keyboard behavior, budgets and the Chrome check.

`createDomSurface(...).createLiveReadout({maxHz?, reducedMotionMaxHz?, live?, maxKeys?, signal?})`
provides a focus-safe high-frequency (1–240 Hz) telemetry seam that patches existing leaf
`metric` and `text` nodes in-place via `Text.data`, coalesces bursts, respects
`prefers-reduced-motion`, rejects interactive control targets, and disposes cleanly with
its scope or surface.

`createViewportInputOwner({target, document?, window?, signal?})` and the `viewportInput()`
host-kit plugin provide a scope-bound interactive viewport input capability (`loop:browser/viewport-input@0.1.0`)
for pointer lock and scoped keyboard capture. Authority resides strictly in unforgeable
host-issued grants (`owner.grant(...)`); forged, foreign, ungranted, revoked, or disposed
grants are denied with `ViewportInputError`. Pointer lock and listeners release
deterministically on scope disposal, mode switch, Escape, window blur, visibility hidden,
or host revocation. Physics, camera math, and movement policy stay downstream.

`createBrowserEntryLifecycle(boot)` provides serialized, awaited `restart(reason?)` and
`dispose(reason?)` lifecycle hooks so generated CLI browser entries await full teardown
before relaunching a fresh generation.

`createGpuSession({gpu, optionalFeatures?, signal?, onLost?})` acquires an **owned**
WebGPU device from an injected platform; it never reads `navigator`. It requests
only the optional features advertised by the adapter and reports that subset in
`enabledFeatures`. When none match or the adapter has no feature list, it calls
`requestDevice()` without a descriptor. A device request failure still rejects.

In a browser module:

```js
import { createGpuSession } from '@loop-kit/host-browser';

const session = await createGpuSession({ gpu: navigator.gpu, optionalFeatures: ['timestamp-query'] });
try {
  if (session.enabledFeatures.includes('timestamp-query')) {
    session.trackQuerySet(session.device.createQuerySet({ type: 'timestamp', count: 2 }));
  }
  // Core WebGPU work can run even when timestamps are unavailable.
} finally {
  session.dispose();
}
```

Use `trackBuffer`, `trackTexture` and `trackQuerySet` to adopt resources, and
`configure(context, fn)` to register exclusive canvas ownership before configuring.
Dispose if later initialization fails, and call `assertActive()` after asynchronous
work. Dispose, abort and device loss share synchronous, idempotent teardown: attempt
one destruction per tracked object identity, unconfigure the canvas and destroy
the device. Adopting after teardown throws and immediately destroys only resources
not already adopted. Abort rejects pending acquisition and destroys any late device;
device loss closes an active session and calls `onLost`. Pending platform operations
cannot be forcibly stopped. Extracted objects are not revoked. Do not share or
independently destroy adopted resources; untracked objects remain caller-managed.
This is trusted browser access, not a guest or native GPU grant.

After `bun run build`, run the [trusted GPU smoke](../../tooling/host-browser/gpu-smoke.ts)
with `bun tooling/host-browser/gpu-smoke.ts`. It uses existing Node Playwright and
Chrome installs (`PLAYWRIGHT_MODULE` and `CHROME_EXECUTABLE` can select them) and
requires a usable WebGPU adapter. It checks GPU readback, optional query-set creation,
shutdown and reopen. Unit tests cover unsupported adapters and device loss without
relying on a particular browser or GPU.

For **guest-authored GPU work**, use `createBrowserComponentRuntime` with the
[composed application contract](../../contracts/runtime/wit/runtime.wit).
The host approves the exact `loop compose` receipt, profile, importer IDs and
program. Regenerate older receipts with the current CLI to include validated
GPU entry points and workgroup sizes. The application profile accepts only core
WebGPU. Set `gpu.ceilings` to tighten `residentBytes`, `bindingSlots`, `commands`
or `uploadBytes`. See [stock limits and trust boundaries](../../crates/loop-host/src/runtime/graphics/README.md#admit-a-reviewed-application).
The host supplies a trusted translator and WebGPU platform. The guest passes
one batch per frame, never a device. See the [Chrome runner](../../tooling/composed-browser/run.ts)
for real JCO instantiation without ambient WASI. A frame returns application bytes;
request `readback: true` only for diagnostic RGBA8 copies. Dispose the runtime in
`finally`. Failure or abort retires it, not earlier submissions. Synchronous Wasm
cannot be interrupted here; run only reviewed artifacts. To edit, allowlist the
initial and replacement module digests in `gpu.shaderVariants` at creation and
pass the current `shader(index)` object to `replaceShader`. Invalid edits preserve
the live pipelines. A successful change invalidates the old token, even on rollback.

Verify: `bun run repo verify host-browser`; actual two-launch/stop-A-leaves-B,
relocated static output and real Component interaction:
`bun tooling/host-browser/acceptance.ts`. These runtime fixture plans are synthetic;
they do not alone prove CLI evaluation or source-currency acceptance.

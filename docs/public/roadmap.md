# Roadmap and current limits

A Windows game can draw a frame with `wgpu` today. Can a guest ask any Loop
host for a GPU? No. The game host owns its device and renderer. A portable GPU
service would need a contract, budgets and a decision about who may use it.
That distinction matters when choosing what to build on Loop.

## Next user-facing outcomes

These are design goals, not a release schedule:

- Preview a replacement against a copy of your work, inspect what changes and
  keep a working version available if the candidate fails. A binding change
  can't itself migrate saved data or undo a purchase, upload or other effect.
- Move a reviewed project between hosts without silently transferring access.
  A destination still needs compatible providers and fresh authorization.
- Limit a browser Component's memory use before the engine decodes guest data.
  Today's [worker adapter](../../packages/component-polyengine/README.md) checks
  decoded values. That's too late to bound the first allocation.

## Limits today

- **Windows:** the [game starter](quickstart.md) uses a Vulkan viewport. State
  replay can run without a GPU; offscreen frame capture still needs one. The
  [desktop notes starter](native.md) uses WebView2. The private TypeScript native
  kit supports a subset of semantic controls.
- **Browser:** Component tests in Chromium-family browsers don't establish
  Safari, Firefox or other WebView behavior. Match the artifact, world and
  grants to a [specific adapter](compatibility.md).
- **Trust:** TypeScript config and providers run with host authority. A scope
  manages resources; it doesn't isolate arbitrary JavaScript.
- **Distribution:** built-in examples don't need a registry. You can operate
  your own registry. A listing doesn't promise a managed service, automatic
  installation or a compatible runtime for every Component.

## Two demanding applications

**A simulation game.** Keep a trace and replay it to compare state before and
after a change. A reproducible trace doesn't promise identical pixels across
GPUs. If you need a multiscale voxel world, spatial fields, adaptive scheduling
or a multiplayer protocol, those systems still belong to your application.

**A voice assistant.** A [headless service](composition.md#run-without-a-window)
can own long-running tasks and cancel them at shutdown. You still need to
separate overlapping speakers, decide which voice may interrupt playback,
obtain consent and enforce retention limits. The host doesn't supply a chat
transport, labeled audio streams, recognition, synthesis or model inference.

The [support catalog](support.md) separates application-owned work from
implemented and proposed capabilities for each host.

## GPU integration direction

The [browser kit](../../packages/host-browser/README.md) offers an experimental
`createGpuSession` helper for trusted application code. It owns one device,
tracked buffers, textures and query sets, and an exclusively configured canvas.
You supply shaders, pipelines and any untracked resources.

Related tools solve different problems:

- [WESL](https://wesl-lang.dev/) adds imports, conditional compilation and
  packages to WGSL. It's a candidate for shader reuse, not a device allocator.
- [wgpu](https://github.com/gfx-rs/wgpu) powers the native game viewport.
  Its other backends don't establish Loop support on those platforms.
- [wasi:webgpu](https://github.com/WebAssembly/wasi-webgpu) proposes GPU
  imports for Components, separate from window presentation.
- [wasi-gfx](https://wasi-gfx.dev/) provides related WIT interfaces, a native
  runtime and browser shims. It isn't a supported Loop profile.

Before exposing a GPU to a guest, pin the interface and implementation. Bound
queue and resource use, check grants on each operation and test cancellation,
device loss and independent instance cleanup. If GPU results determine simulation
state, specify how to handle floating-point differences before relying on replay.

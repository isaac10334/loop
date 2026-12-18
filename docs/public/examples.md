# Examples

## Try without installing

These built-in examples run locally in your browser with JavaScript enabled.
You don't need a Loop checkout, registry or token. Start with the supplied
input, change one thing and compare the result.

| Example | Try this | What should change? |
| --- | --- | --- |
| [Optical press](https://isaac10334.github.io/loop/playground/?example=press) | Choose **Print proof**, **Swap to engraving**, then **Print proof** again. | Compare the wings in the proof drawer. Halftone makes dots; engraving draws fine lines. |
| [Tide relay](https://isaac10334.github.io/loop/playground/?example=relay) | Choose **Grant both & send 6**, then **Revoke South**, then **Replay 12 hours**. | North has received 18 readings. South keeps its first six. The host denies all 12 new deliveries to South. |
| [Rosette plotter](https://isaac10334.github.io/loop/playground/?example=transform) | Validate and activate the five-lobe draft. Choose **Try malformed**, then **Roll back**. | The bad input leaves the five-lobe plate intact. Rollback restores the nine-lobe original. |

**On the press**, changing a setting updates the preview. **Print proof** adds
a two-ink print to the drawer, which keeps the last four. With tab storage
available, the press reprints them from recipes on reload. **Copy recipe link**
shares the screen and ink offset, not your prints or grants. Choose **Save** on
a proof to download that print as a PNG.

**In the relay**, **Reset** starts a new run without grants. Replay alone never
restores access. In the plotter, use **Reset** if this tab restored an earlier
pattern. Try `{"lobes":7,"twist":3}`, validate and activate it, then choose
**Save SVG**. Rolling back won't change the file you saved.

In either example, choose **Inspect I/O** to see readings or plot coordinates.
Open **TypeScript source & local run** to run the same logic with Bun.

### Compare a source sketch

Open the [Source desk](https://isaac10334.github.io/loop/playground/?example=author).
In the Notes editor sketch, change `scratch-note.md` to `test.md`. Enter
`loop:time/clock` under **Capability ID**, choose **Add request**, then
**Check & compare**. Look for the changed line and the new request. The desk
tries substitute providers for all three requests. It never checks the syntax,
compiles or runs your source.

**Activate draft** makes the text and requests the active local copy. **Roll back**
restores the previous copy. Reloading discards both. Nothing is published and
no real access is granted. To work with registry bytes, [publish and fork a test release](marketplace.md).
To write the access check yourself, [revoke a document grant in TypeScript](providers.md#authority-and-cleanup).

## Browser application: input, state and composition

Open the [running counter](https://isaac10334.github.io/loop/docs/_demo/index.html).
Enter `5`, press Tab to commit the amount and activate **Increment** with Enter,
Space or a click. The count goes from zero to five. Enter `0` and leave the field:
the count stays at five and the button becomes unavailable. Stop the application,
then start a fresh one. The count resets to zero.

The site runs the official browser kit and semantic DOM renderer. To edit the
same app locally, [build the counter](quickstart.md#2-build-a-browser-counter-typescript-host-kit)
with the Windows CLI and public npm packages. Choose the file that owns the change:

| Change | Source |
| --- | --- |
| Input draft, semantic frames and event handling | [app.ts](../../examples/host-kits/custom-provider/app.ts) |
| Capability identity and named service | [counter.ts](../../examples/host-kits/custom-provider/counter.ts) |
| Count state, bounds and overflow checks | [counter-provider.ts](../../examples/host-kits/custom-provider/counter-provider.ts) |
| Initial count, provider and renderer selection | [official.config.ts](../../examples/host-kits/custom-provider/official.config.ts) |

Try changing `initial: 0` to `initial: 40` in the official config. Stop the
previous instance and run the reviewed config again. Two increments of one
should reach 42. The input accepts integers from 1 to 100; the provider checks
the bounds again even for direct calls. Shutdown closes pending event reads,
waits for the scoped task, releases the service and clears the DOM.

### Extend a kit explicitly

To study lifecycle hooks, review the [custom config](../../examples/host-kits/custom-provider/loop.config.ts),
[factory](../../examples/host-kits/custom-provider/counter-kit.ts) and
[coordinator](../../examples/host-kits/custom-provider/counter-runtime.ts).
Select `--config loop.config.ts` instead of `--config official.config.ts` when
running the counter. This kit reuses the browser bootstrap under its own
identity and logs `prepare`, `ready` and `quiesce` in Bun. Static build refuses
this config because those live callbacks can't run in the browser bundle.

### Check a source build

If you're testing changes to the SDK itself, use the separate
[offline fixture preparer](../../examples/host-kits/custom-provider/prepare-fixture.ts)
with reviewed tarballs. From the Loop checkout root with dependencies and built
packages ready, run:

```sh
bun test examples/host-kits/custom-provider/app.test.ts
```

These tests check provider behavior and semantic events. The separate
[browser check](../../examples/host-kits/custom-provider/README.md) uses
Playwright and the CLI to test actual DOM controls, static relocation and
shutdown. A recording surface alone can't establish browser behavior.

## Resource ownership without a host kit

For a two-file experiment with public npm packages, start with
[shared and independent counters](providers.md). To measure real timer latency,
try the [lifecycle monitor](../../examples/lifecycle-monitor/README.md) in a
checkout. It replaces a 10 ms sampler with a 20 ms sampler, cancels a collection
and keeps the journal alive until final disposal. Timing depends on system load.
Its browser page tests lifetimes independently of the semantic DOM renderer.

## TypeScript editing against WIT

The [WIT editor](../../examples/wit-editor/README.md) checks TypeScript against
a WebAssembly Interface Types contract. Pass a number in place of a string
revision to see the compiler diagnostic. The content mapper executes code;
review it before granting workspace and extension trust. Type-checking doesn't
load a Component. To run an actual function, see the [custom WIT CLI example](cli.md#call-your-own-wit-world-without-host-access).

## Foundation for a future interactive shell

For an editor, try opening two counters with separate providers before adding
persistence. Which state should survive closing one view? Keep shared work in a
longer-lived owner, as the monitor does with its journal. Leave input drafts
and focus with the view. The [browser renderer](../../packages/host-browser/README.md)
explains when it can retain a control across frames.

## Rust and Windows application behavior

For a native viewport, [build the game starter](quickstart.md). Replay a trace
in two parts and compare its final state hash with a full replay. Checking
state doesn't check pixels. For authored scenes, see [recording and capture](cli.md#rust-game-host-and-desktop-commands-no-js-prerequisite).

For a WebView2 desktop app, [run the Rust notes example](native.md). Try the
asynchronous timer, a denied save and a writable note, then package a separate
desktop directory. This application uses a different interface from the
TypeScript native kit. Check [platform support](support.md) and
[compatibility](compatibility.md) before choosing a bridge.

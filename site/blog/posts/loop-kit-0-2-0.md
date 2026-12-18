Give the press a small fault. Move the vermilion ink four steps to the right. Look at the red ring on the moth’s lower wing, first on the halftone print, then on the engraving.

:::press engraving

The dots have gone. The fault is still there. That second part is surprisingly easy to get wrong in software.

A screen decides how to print a shade. The halftone screen grows dots until they run together. The other one bends fine lines across the wing. Neither gets to decide where the paper goes. The press lays down the dark ink, then shifts the vermilion pass by the amount you chose. Set the register back to zero and look again. The little white crescents inside the rings are off-center **on purpose**. They’re in the drawing.

The press is an invention for this page. The screens are two local TypeScript functions, not WebAssembly components fetched from a registry. Loop Kit lets a host program pick between implementations of the same interface. The interesting decision comes a little earlier: which part of the program should remember the four steps?

## The cursor was still there

A text box in Loop had an excellent disguise for a bug. It kept focus.

Start with `draft`. Select the three middle letters and type `X`. You have `dXt`. Then the application sends another frame, perhaps because a counter elsewhere changed. The cursor is still in the field. The text is `draft` again.

[The browser renderer in this release](https://github.com/isaac10334/loop/pull/100) can keep the actual input element. Give it the same key and control type, and leave the model value alone while the field has focus. The browser gets to keep the uncommitted edit. Your app still has to [keep reading events and commit the value](https://github.com/isaac10334/loop/blob/v0.2.0/packages/host-browser/README.md#L52-L57).

On the press you want to replace a part and keep the job. Here the part *is holding* a piece of the job. Replacing it and faithfully copying back everything the app knows will still lose a letter.

## A replay can be perfectly wrong

In the Windows preview, a Rust WebAssembly Component can now supply the camera, lights and mesh for a scene. There’s a [very small game](https://github.com/isaac10334/loop/blob/v0.2.0/tests/fixtures/authored-game/lib.rs#L88-L103) with a yellow triangle behind another triangle. Move the camera with D. Press E to move the front triangle out of the way. You should see yellow.

Leave E out of the recording and [replay still passes](https://github.com/isaac10334/loop/pull/97). The fresh game produces the same state and the same sampled pictures as the recording. Of course it does. Nobody asked it to move the triangle.

That’s why there’s [a test for the color of a pixel](https://github.com/isaac10334/loop/blob/v0.2.0/crates/loop-cli/tests/authored_game.rs#L1187-L1193) near the middle of the picture. It asks something the recording can’t tell you: did the edit you meant to make reach the screen?

:::film triangle

Try tick 2. The center pixel at (480, 270) is `#FCD154`. A second take with just the E press removed gave `#97C5A2` there. Both passed replay, three samples out of three.

There’s a catch to looking at every frame. In a separate test on Windows x64 with the 0.2.0 ZIP and an RTX 3060 running Vulkan, the same scripted scene ran for 32 steps per pass at 960 × 540. With capture off, the median time from input snapshot to the CPU returning from present was **0.482 ms** in both runs. Saving every frame pushed that to **12.999 and 12.836 ms**. The PNG copy step alone took about 12 ms.

That measures host work on one tiny scene with a debug guest. It won’t tell you a game’s frame rate or when a pixel reached your eye. To see the difference on your machine, [profile the same input twice](https://github.com/isaac10334/loop/blob/v0.2.0/crates/loop-cli/WINDOWS.md#profile-a-moving-authored-scene), first with `--profile-authored no-capture`, then with `capture`.

The idea of an independent check works without pixels, too. For a Rust Component with [a custom WIT interface and no host grants](https://github.com/isaac10334/loop/pull/96), `loop oracle` compares the return value against examples you supply. You get to say what counts as yellow.

## Print one row

You can try the swap without a GPU or the Windows CLI. In an empty directory with [Bun](https://bun.sh/) installed, get the two published packages this example uses:

```sh
bun add --exact --ignore-scripts @loop-kit/host@0.1.2 @loop-kit/capabilities@0.1.2
```

Save this as `press.ts`. The drawing is one row of numbers. Each number says how much ink to put down. Two tiny screens turn it into type.

```ts
import { defineCapability } from '@loop-kit/capabilities';
import { createHost } from '@loop-kit/host';

const screen = defineCapability<(tone: number) => string>({
  id: 'print:proof/screen', version: '1.0.0',
});
await using host = createHost();
await using job = host.scope();
const row = [1, 2, 4, 2, 1];

const marks = { dots: '.', lines: '/' };
for (const [serviceId, mark] of Object.entries(marks)) {
  host.provide(screen, {
    create: () => tone => mark.repeat(tone).padEnd(4),
  }, { serviceId });
}

for (const serviceId of ['dots', 'lines', 'dots']) {
  await using tool = await job.acquire(screen, { serviceId });
  console.log(row.map(tool.value).join('|').trimEnd());
}
```

Run `bun press.ts`. The middle impression should change. The last should match the first.

```text
.   |..  |....|..  |.
/   |//  |////|//  |/
.   |..  |....|..  |.
```

`await using` releases each handle at the end of its turn through the loop. The row lives outside that loop. Both providers are ordinary, trusted JavaScript. Matching a contract doesn’t give a tool permission to open a file, and releasing a handle can’t sandbox a function you’ve already copied out of it.

## Moving to 0.2.0

The [Windows x64 preview](https://github.com/isaac10334/loop/releases/tag/v0.2.0), [Rust host](https://crates.io/crates/loop-host/0.2.0) and [browser host](https://registry.npmjs.org/@loop-kit/host-browser/0.2.0) ship as `0.2.0`. The other four public npm packages ship as `0.1.2`. The `loop-core` and `loop-captp` crates stay at `0.1.1`. See [installation](../../../docs/public/installation.md) for the individual pins.

Keep your locks and checkpoints before upgrading. Games use the embedded host, so omit `--host` and `--host-source`. Keep `game-app` for the sample renderer or [switch to the authored scene](https://github.com/isaac10334/loop/blob/v0.2.0/contracts/game/wit/game.wit) with `authored-game`. If you run a local registry, [back up its database and blobs together](https://github.com/isaac10334/loop/releases/tag/v0.2.0) before starting the new binary.

One more thing to try in `press.ts`: change **only** the middle request to a name you didn’t register. A blank sheet would be ambiguous. A row of dots would be worse. The host should refuse the job.

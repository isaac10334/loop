We put two versions of an image filter on Loop Cloud. In the second one we swapped red and blue. If you’re checking our work, the last thing you want to do is run the filter and take a screenshot.

You’ll get the same picture twice.

## Why the filter stayed orange

In [Loop Kit 0.2.0](./loop-kit-0-2-0.md) we printed a moth two ways. The press picked between two TypeScript functions we’d written into the page. This time you can download the parts and see where the color comes from.

Both kits contain the same compiled application, right down to the last byte. It’s a WebAssembly Component with a question for another piece of software: what tint should I use for this exposure?

We’ve supplied three ways to answer. Here’s what each palette returns when the exposure is 17.

:::palette workshop

We [changed two lines of arithmetic](https://github.com/isaac10334/loop/blob/455fe940d2eb7060fa8050a4045bbbfc7b32582e/examples/kit-workshop/prepare.py#L84-L99), one in Rust and one in JavaScript. We left the WebAssembly palette alone. Guess which one draws the picture.

In this workshop the Rust and JavaScript hosts stop to inspect the color the application sends to the GPU. Only the third host goes ahead and renders a frame. A screenshot misses both edits. Checking the numbers on the way to the GPU catches them.

## An image filter shouldn’t need a camera

Loop already had a renderer that understood cameras, lights and meshes. It was a good fit for [the yellow triangle](./loop-kit-0-2-0.md#a-replay-can-be-perfectly-wrong). Teaching it about every new kind of application was going to get old pretty quickly.

In 0.3.0 the filter brings its own shader and issues its own graphics commands. The host checks the commands and owns the device. You can embed [the graphics runtime](https://github.com/isaac10334/loop/tree/455fe940d2eb7060fa8050a4045bbbfc7b32582e/crates/loop-host) in a Rust program with the `loop-gpu` feature and render offscreen, without starting the Loop CLI. The browser has its own adapter for WebGPU.

That change is part of a [larger refactor](https://github.com/isaac10334/loop/blob/455fe940d2eb7060fa8050a4045bbbfc7b32582e/ARCHITECTURE.md#workspace-engine). We’ve been pulling apart work that used to look like one operation from the command line. `loop-core` can check a plan without opening a file or starting a process. `loop-host` takes responsibility for running it. A Rust application can use the same task executor as the CLI and keep control of which tools it’s willing to run.

Down at the scale of a single color, you can see the split in [a few lines of WIT](https://github.com/isaac10334/loop/blob/455fe940d2eb7060fa8050a4045bbbfc7b32582e/examples/composed-filter/wit/tones.wit), the interface language for WebAssembly Components:

```wit
resource preset {
    constructor(key: string);
    resolve: func() -> result<tint, problem>;
}
```

What’s inside a preset? In our implementation, the word `exposure`. The number 17 lives with the host. Each time the app calls `resolve`, the palette has to ask for it. The host can say no. When the app drops the preset, the palette gets to clean it up.

Here are the two permissions we give the [linked filter](https://github.com/isaac10334/loop/tree/455fe940d2eb7060fa8050a4045bbbfc7b32582e/examples/composed-filter):

```text
--gpu-for app --lookup palette:exposure=17
```

The app can submit work to the GPU. The palette can read one number. Linking them doesn’t give the palette access to the device.

## Leave the window open

A pleasant consequence of the host owning the device is that it can keep a Vulkan window open while you edit the shader. In a `loop profile develop` session you can even try a replacement for the application itself at a checkpoint, provided the new Component agrees with the old bindings and state format.

You might happily spend an afternoon breaking the filter this way and still want the last good version for a demo at five. A development session takes [separate approval](../../../docs/public/cli.md). Trying an edit doesn’t change the approval you saved for `loop run --named`.

## Loop Cloud Alpha

The first thing we’re hosting is the [Registry](https://registry.ijharvey456.workers.dev/api/v1/featured-kits) that serves those two kits. Anyone can read it. We’re keeping publishing private for now, and builds still run on your machine.

Open [Marketplace](https://isaac10334.github.io/loop/marketplace/), expand **Provider kits** and choose **Browse Loop Cloud alpha**. Select `kit-workshop` 1.0.0. Copy its manifest SHA-256 into the expected hash field and pick 1.1.0 instead.

The browser will refuse to download it. You asked for a particular set of files, and the new kit doesn’t match. Clear the field to compare both versions against the hashes we shipped with the website, independently of the Registry.

Or, with the [Windows CLI](../../../docs/public/installation.md), run this in an empty directory to fetch 1.1.0:

```powershell
loop cloud kits --url https://registry.ijharvey456.workers.dev --manifest-sha256 9c33d9f422fc525c43b771ca57537d90ea76d8e28a1af05a97f4da318fdf6109 --out palette.loopkit
```

The command stops after writing `palette.loopkit`. Both kits target Windows x64 and include native code. Review it before you build or run it, even if every hash matches.

For a [fork of your own](https://github.com/isaac10334/loop/tree/455fe940d2eb7060fa8050a4045bbbfc7b32582e/examples/kit-workshop), try moving all 17 into green in the JavaScript palette. I’d leave the screenshot test alone.

# Nocturne · an optical press you can take apart

The cassette changes a rule for depositing ink. It does not contain a second drawing. [Open the press](https://isaac10334.github.io/loop/), pull a proof, change the screen and print again. Follow **View 2 prints** to Playground. Move a loupe across the sky above the antennae. A second lens follows the same coordinates on the other print, even where the ink runs thin.

## What runs where

| Surface | Loop job | Trusted host or static HTML |
| --- | --- | --- |
| Press and Playground | [One scoped host](job.ts) provides two services for `exhibit:optics/screen@1.0.0`. [Keyed controls](controls.ts) deliver semantic events. The inspector uses a real failed v2 acquisition. | The browser holds the recipe, the last four prints, permission to read a second input (a wing crop), pixel buffers, PNG and clipboard. The recipe log can reconstruct prints in this tab. It never stores permission. |
| Article | Two jobs share the same control tree and register value. [A recorded trace](job.test.ts) drives the article and the single-job panel. The [scene player](../film/app.ts) advances through a recorded take. | Markdown, captions and stills work without scripts. The browser projects the two sheets and shows sampled PNGs; it does not execute the native scene. |
| [Marketplace](../workbench/app.ts) and Source desk | Retained catalog, review, comparisons, actions and outcomes. Checks run in a separate scope with substitute providers. | The host resolves trusted illustrations, handles files, credentials, origin selection, history, source editing and links. Checking source text does not compile it. A registry operation requires a real user-selected source. |
| [Tide and Rosette](../labs/app.ts), [Studio](../studio/app.ts), [counter](../demo-build.ts) | Subscriber grants and replay, validated transformation and rollback, compute providers, app lifecycle and interactive controls. | Drawing and simulation timing, state storage, source downloads, text editors and disposal belong to the host. The old gears are an illustration only. |
| [Search](../search.ts) and navigation | A shared Loop surface selects the section to search. | Native dialog, text selection, search index, standard links, browser history, document navigation, theme and installation helper work independently of the examples. |

The browser services are trusted TypeScript. Contract matching is not authorization. The extra read exposes coordinates on the host’s inspection slide; there is no file picker, network read or isolation boundary. Changing screens clears access. A screen must be acquired and its output checked before it takes over. The first-party DOM adapter has no primitive for a projected drag on a print lever. The host samples the pointer and commits **one** ordinary button activation at the stop; click and keyboard work without dragging. A useful future adapter hook would expose cancellable, normalized drag progress while keeping pointer capture and hit testing local. No new wire event is needed for this demo.

## Make the pictures

[The artwork](art.ts) is an original drawing in 1200 × 960 stock coordinates. Two channels encode ink demand. The third marks the washes that should take the ruling. The dot operator rotates a square lattice 45°; engraving warps two sets of parallel cuts. Solids and knockouts survive both operations. A seeded tooth pattern modulates the two inks before the vermilion layer multiplies over the petrol layer. Positive register moves vermilion right in source pixels.

The press is an invented cast bench, enamel covers and machined carriage. Film registration pins and a common optical axis come from studying the [Oxberry printer](https://filmlabs.org/docs/Oxberry1500.pdf). A [platen press in operation](https://www.youtube.com/watch?v=3Go7BFJPTrw) suggested the brief handoff pause. The projecting lamp, sliding mask and paper path together are a visual explanation, not a historical device or a mechanical simulation. The geometry, labels, shading and marks are generated here. No photographs or third-party models are embedded.

A normal site build uses the checked-in WebPs and projection data. To regenerate them from the repository root, use Node 24, Bun, Chromium with Playwright Core, Blender 5.3 and Python with Pillow. Set `PLAYWRIGHT_MODULE` to the file URL of an existing Playwright entry point and `CHROME_PATH` to a local browser. Use a new output folder for each run:

```sh
node site/press/atelier/proofs.ts
blender --background --factory-startup --python-exit-code 1 --python site/press/atelier/press.py -- layers target/nocturne 18 1440
python site/press/atelier/pack.py target/nocturne site/press/art/halftone.webp
bun run docs:build
bun test site/press
```

[The Blender recipe](atelier/press.py) loads the [machining pass](atelier/machining.py) as part of the scene. `study` instead of `layers` renders three compositions. `layers` renders the assemblies, records camera coordinates, and saves an editable `Nocturne.blend` with packed art if that name is free. Check closed, released, withdrawn, empty, replaced, pressed and service views before packing. The latch turns 82°, the rail has 13.74 cm travel, the bridge lifts 4.26 cm, and the handle swings 75° around the X axle. [Camera projection](travel.ts) shortens the arm in screen space. The browser draws the live proof along the exit tangent and puts the extension rods behind the spring collars. Lighting in the passes is baked, not recalculated as parts move. Review silhouette, grip and paper contact in the browser as well as Blender. Anti-aliasing, denoising and compression may vary across machines.

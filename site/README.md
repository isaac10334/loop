# Public website development

`content.ts` is the explicit publication allowlist. Canonical public guides live in
`docs/public/`; selected package READMEs provide advanced references. Internal
plans, evidence, prompts, contribution/release procedures and repository instructions
are preserved in place but are not catalog entries.

```powershell
bun install --frozen-lockfile
bun run docs:build
bun test site
bun site/serve.ts
```

The landing pairs the live [optical press](press/markup.ts) with a guided
[layout edit](workspace.ts). The original VectorCraft gears under `assets/`
remain in Playground alongside the browser counter.
`mechanism-state.ts` owns the illustrative run/pause/reverse/step/scrub transitions;
`mechanism.ts` owns its DOM projection and pauses frame scheduling offscreen or
when hidden. Reduced motion keeps manual controls but disables continuous playback.
This illustration is separate from the real Loop Kit demo. Earlier CAD exports
are retained locally but no longer published.
Theme changes propagate to that same-origin demo; its message handler checks both
origin and parent. Native view transitions enhance pointer theme changes, while
keyboard and reduced-motion changes are immediate. Reveal content remains visible
without JavaScript. No React or GPU dependency is required for this landing.

Preview: `http://127.0.0.1:3098`. The build emits only public artifacts to
`target/site`; Pages uploads that directory, never this source directory. It does
not deploy or publish. `DOCS_BASE_URL` can override the canonical directory URL
(default `https://isaac10334.github.io/loop/`); relative navigation works under a
subdirectory. The installer and real Windows release links are preserved.

The same catalog generates HTML, search, Markdown alternatives, `llms.txt`, sitemap
and build receipt. `support.ts` supplies the small structured support catalog,
rendered API catalog, browser/native/headless engine capability matrix and JSON export. The existing `entries` JSON field remains compatible; `capabilityMatrix` adds the roadmap states and boundaries. Support is not authority; status and evidence
must remain explicit. New public content requires a catalog entry and audience
review; do not recursively discover Markdown.

`demo-build.ts` bundles the canonical counter example's official config, provider
and application through public host-kit resolver/bootstrap APIs. The resulting
in-browser demo runs real semantic input/state/disposal, not a simulated interface.
Its build receipt is a site-bundling receipt, not an evaluated CLI or installed
release receipt. The separate outside-checkout example check owns those claims.

## Edit the landing page

Open [the local workspace](http://127.0.0.1:3098/loop/#workspace) after starting the preview.
Acquire the bundled layout provider, choose 10 or 20 px and bind it. Inspect
requirements and history before authorizing. Cancel leaves Expand disabled.
Allow and activate, then expand the shutter over the Nocturne print.

The [page](workspace.ts) embeds the [provider manager](../examples/host-kits/provider-manager/surface.ts).
The editor shows the specimen, binding and configured step. Expand checks all
three against the active provider and its live step on every click. The pin
identifies this local recipe. It makes no claim about the publisher or image bytes.
Revoke stops further expansion. Undo rolls back the last resize. Restore asks
for permission again. Reset clears the binding and history so you can try the
other step. Tab storage retains the configuration and audit across reloads.
Permission and shutter height expire when you leave the page.

The Cloud link opens the read-only kit catalog. This project has no paired
runner. No shutter configuration goes to the Registry.

## Docs shell, icons and capability explorer

`docs-theme.css` applies the landing's dark/light palette and font pairing to the
reading layout. `docs-navigation.ts` progressively replaces the article and TOC
while keeping the header, sidebar and theme alive. It intercepts only allowlisted
same-origin docs pages; modified clicks, downloads and external links remain normal.
It keeps at most eight fetched pages, prefetches at most two concurrently on intent,
cancels superseded navigations, restores history/scroll, and falls back to ordinary
navigation for incompatible builds or failed fetches. Static links work without JS.
`client.ts` remounts TOC observation and delegated interactions after each swap.

`icons.ts` is the only glyph source. Call `icon('browser')` with a semantic
`IconName`; replace its registry to change the icon family. Icons are decorative
by default. Supply `{ label: 'Meaning' }` for a standalone meaningful image; name
icon-only buttons on the button. No icon font or React dependency is involved.

`capability-explorer.ts` projects the reviewed `support.ts` catalog into static
HTML; its client enhancement adds host selection, search and status filtering.
The landing uses a compact host showcase from the same catalog. All host notes
and evidence remain readable in native disclosures without JavaScript. Full
Markdown and JSON exports are unchanged. `landing-content.ts` owns the broader
product narrative and labels engine/agent ambitions separately from current support.

## Headless browser check

Use an existing Playwright ESM installation and Chrome. The script installs nothing,
uses an isolated profile under `target/docs-browser-check`, and opens no visible
native window. With the preview running:

```powershell
$env:PLAYWRIGHT_MODULE = 'file:///absolute/path/to/playwright/index.mjs'
$env:DOCS_ORIGIN = 'http://127.0.0.1:3098'
node site/browser-check.mjs
node site/docs-browser-check.mjs
node site/workspace-check.mjs
bun site/origin-check.mjs
```

The workspace check saves screenshots of keyboard journeys at 390 and 1440 px under
`target/workspace-*`. Set `PROOF` to a private directory and `VIDEO=1` to record
these journeys there. For cold browser measurements, run
`node site/load-check.mjs` with the default preview running.

`CHROME_PATH` selects another existing Chrome executable. Run through Node on
Windows for Playwright pipe support. The script checks the real counter demo,
shutdown/restart, navigation/TOC/search, Markdown alternatives, content exclusions,
keyboard focus, theme and mobile overflow/menu. Receipts and desktop/mobile
screenshots are local generated artifacts. Unit tests and HTTP checks do not
replace this browser check, nor does Chrome prove native Tao/Wry behavior.
The docs-specific check verifies persistent shell identity, nested paths, Back/Forward
scroll restoration, late-request races, ordinary-navigation fallback, explorer filters,
mobile navigation, and no-JavaScript links. It writes screenshots and a receipt under
`target/docs-navigation-check`.

### Rehearse a change of address

After the default build, run `bun site/origin-check.mjs https://www.example.org/`
with the proposed HTTPS root. The check renders Pages, the proposed site and
Pages again in memory. It checks canonical URLs, local assets, Playground
queries and fragments, the public catalog link and the Windows installer.
It makes no network requests. A push to `main` that changes `site/**` triggers
the Pages deployment workflow.

Keep [Pages](https://isaac10334.github.io/loop/) and its `/loop/install.ps1`
available throughout. Publish the same revision under the new root with its
own canonical URLs. Preserve query strings and fragments when translating
links, for example `/loop/playground/?example=code#code` to
`/playground/?example=code#code`.

Before switching traffic, verify DNS and certificate coverage for the new
hostname. Route it separately from the [invited desk](../deploy/README.md#supervised-invited-desk).
Keep the desk host and its exact `/auth/callback` unchanged. Test anonymous
[Registry reads](../deploy/README.md#monitor-a-public-kit-through-the-proxy)
from **both** site origins. The reader allows one exact CORS origin at a
time. Resolve coexistence before cutover. A working download from a terminal
doesn't prove browser access.

Browser storage stays with each origin. Export work before moving, prepare
offline tools again and reselect the local VM kit if needed. Test offline
reopening on both origins. If a check fails, restore Pages links, traffic and
the previous Registry origin policy. Recheck the old installer and deep links.
Keep both addresses reachable so users can recover edits in the original browser.

## Compare languages in the Playground

Open `/playground/?example=code#code`. Choose **Prepare offline tools** while
connected. After it succeeds, disconnect, edit the function and `tests.txt`,
then press Ctrl or Command + Enter. Escape cancels an active run. To compare
routes, change the multiplier from 2 to 3 and enter `4 -> 13` and `-3 -> -8`
on separate lines. Each language has its own local draft and shares the tests.
**New draft** clears the current source. **Undo replace** restores it.
**Forget local draft** removes the stored copy. The next edit saves again.

| Route | Execution and output |
| --- | --- |
| Direct WAT | Jco 1.15.2 parses the text. The browser runs the admitted core module and assembles an import-free Component with one typed WIT export. Inspect the core disassembly before download. |
| JavaScript and TypeScript | TypeScript 5.9.3 parses one numeric function. A restricted interpreter evaluates arithmetic, bitwise operations, comparisons, conditional expressions and local constants. The parser stays warm, each vector gets fresh locals. Preview only. |
| User-installed VM | A fresh 128 MiB i386 Linux guest compiles WAT with WABT 1.0.32 or previews Lua 5.4.4 and GNU dc 1.07.1. VM core bytes pass the direct route’s admission checks before execution and Component assembly. |

Runs accept up to 16 KiB of source and 64 signed 32-bit test pairs. The
editor terminates the worker on cancellation, edit or timeout. Direct jobs
get five seconds and VM jobs one minute. The guest has no host mount, shell,
network relay or general Lua standard library. Lua supports functions, tables,
loops and six numeric operations in `math` (abs, min, max, floor, ceil, sqrt).
Use **Load challenge** for a bounded sum in Lua, a JavaScript clamp or a
TypeScript grading function. Keep your own tests or adjust expected values. The dc subset accepts unsigned
literals up to nine digits and binary `+ - * / %`. No paired Node or Cloud
executor is bound to this project. Registry access cannot grant a build.

Save `project.json` for the source, tests, route, tool hashes and WAT binding.
This is a Playground receipt. The native replay input is the separate
`calculator.wasm` download. Use `wasm-tools validate calculator.wasm` and
`wasmtime run --invoke 'transform(4)' calculator.wasm`. The browser tests
the core. Native replay tests the Component. Neither supplies a Loop workspace
manifest. See the [execution contract](../specs/toolchain-and-execution-context.md#guest-languages-and-playground-routes).

### Direct tool notices

Open **Tool licenses and notices** below the editor. The site build combines
the installed TypeScript license and third-party notices, the shared Jco and
Preview 2 shim license, and [embedded tool notices](workbench/wasm-notices.txt).
The offline cache checks the same file. The build inspects Bun’s worker inputs
and rejects unexpected packages or changes to pinned files. It disables
Node module loading in the browser parser to exclude unused polyfills.

For upgrades, compare installed files with the tagged releases and inspect the
[Jco compiler dependency tree](https://github.com/bytecodealliance/jco/blob/jco-v1.15.2/Cargo.lock).
The stripped Wasm does not inventory every linked runtime object. The notices
include potential [WASI runtime dependencies](https://github.com/WebAssembly/wasi-libc/blob/3f7eb4c7d6ede4dde3c4bffa6ed14e8d656fe93f/LICENSE)
as a precaution. The VM kit has a separate distribution review.

### Local browser proof

Build the site first. Set `PLAYWRIGHT_MODULE` to an installed Playwright module
URL and `CHROME_PATH` to Chrome. With Node, wasm-tools and Wasmtime on PATH,
run `node site/workbench/editor-check.mjs`. It serves only loopback, simulates
a missing worker, repairs an evicted cache entry, disconnects Chrome and checks
desktop and narrow layouts, repair, cancellation, timeout, export and replay.

### Install the optional VM

The normal site build includes a local file picker and the trusted adapter.
No third-party VM files are published. To install, open **Install an offline
x86 VM**, choose `loop-i386.kit` and wait for verification. Prepare the editor
for offline use separately. Switch WAT to **Linux · x86 VM** or select Lua
or GNU dc. **Forget VM kit** cancels the current job and clears the local
kit without deleting source. Other tabs verify the stored kit on each VM run.

The optional kit recipe requires separate acquisition approval. Use Windows
tar, Python 3.11+, Clang and ld.lld 22.1.2. The first two commands fetch
pinned inputs. For offline rebuilds omit the first and drop `--download`.

```powershell
bun site/workbench/vm-host-build.ts "$env:TEMP/loop-code-vm"
python site/workbench/vm-image.py "$env:TEMP/loop-code-vm/image" --download
bun site/workbench/vm-trial.ts
node site/workbench/editor-check.mjs --vm "$env:TEMP/loop-code-vm/loop-i386.kit"
```

The local recipe writes the kit to the path above. It
uses v86 0.5.553 with matching firmware and the Wanix Linux kernel from
`wanix-extras` 0.4.0-rc2. A complete RAM disk contains the fixed serial
adapter and Debian i386 tools. No remote disk blocks or precompiled answers
are needed. The browser checks the complete file against the source pin in
[vm-kit.ts](workbench/vm-kit.ts) before storage and again before importing
the emulator from a private snapshot. The browser proof rejects a changed
kit and changed worker, then runs the real kit from an offline reload. Keep
the kit private. Firmware, kernel, libraries, GPL-covered dc and bundled tool
notices need review before distribution. To roll back, forget the kit,
close Playground tabs, unregister the Playground service worker and
clear its `loop-editor/` cache. Keep exported work before clearing site data.

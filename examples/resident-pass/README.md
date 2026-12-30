# Render an authored scene with a reviewed GPU program

Use the same [scene Component](scene/src/lib.rs) in the authored viewport and
as a provider for a [linked renderer](renderer/src/lib.rs). The renderer imports
the existing [simulation, viewport and stream-v1 interfaces](../../contracts/game/wit/game.wit).
Only the renderer imports [GPU submission](../../contracts/runtime/wit/runtime.wit).
Opt in by running the linked profile. The authored project still works on its own.

| Initial view | Camera moved |
| --- | --- |
| ![Initial gallery](start.png) | ![Camera moves right](move.png) |
| **One edit at the same camera** | **Authored viewport at the same tick** |
| ![Raised coral block, shadow and reflection](edit.png) | ![Same geometry with the stock viewport](authored.png) |

The [reviewed shader](gallery.wgsl) traces the floor's shadow and reflection
against the triangles it draws. It reads the current buffers, so the raised
block affects both queries in the same frame. The host owns the RGBA8 color
and Depth32Float depth targets. Resizing the desktop surface scales the fixed
640 × 360 output. Exiting drops the session, including its targets and buffers.

## Reproduce with one scene binary

Use PowerShell 7, Python 3, Rust 1.98 with the wasm32-wasip2 target, cached
locked crates, a Vulkan adapter and a [source-built Windows CLI](../../crates/loop-cli/WINDOWS.md).
Start in this directory. Use a new path for each build and capture.

```powershell
$cli = (Resolve-Path ../../target/debug/loop.exe).Path
$out = Join-Path $env:TEMP ("gallery-" + [guid]::NewGuid())
$game = Join-Path $out authored
& $cli create $game --template game --language rust --yes
$manifest = "$game/loop.toml"
(Get-Content $manifest -Raw).Replace('game/game-app@','game/resident-game@') | Set-Content $manifest -NoNewline
(Get-Content scene/src/lib.rs -Raw).Replace('../../../contracts/game/wit','wit') | Set-Content "$game/component/src/lib.rs" -NoNewline
'[{"advance":1},{"advance":1}]' | Set-Content "$game/edits.json"
& $cli inspect $game --json
```

Review the generated project, local tools and hashes before approving the
offline build. Cargo executes trusted build code. Stop on any failed command.

```powershell
Push-Location $game
& $cli run . --offline --headless --scope view --trace edits.json --approve-tools --offscreen captures --capture-ticks '0@640x360,1@640x360,2@640x360' --json
Pop-Location
$scene = "$game/component/target/wasm32-wasip2/debug/authored.wasm"
Get-FileHash $scene
(Get-Content "$game/captures/frames.json" -Raw | ConvertFrom-Json).source.componentSha256
cargo test --locked --offline --workspace --target-dir "$out/target"
cargo build --locked --offline --release --target wasm32-wasip2 --target-dir "$out/target" -p gallery-renderer
python pack.py $scene "$out/target/wasm32-wasip2/release/gallery_renderer.wasm" "$out/linked"
$profile = "$out/linked/gallery.loop.toml"
& $cli compose $profile
```

Match the scene digest to the capture. Review both Components, bindings,
[Program v1](../../crates/loop-host/src/runtime/graphics/README.md) and shader.
Approved WGSL runs on the driver. Neither Component receives a device or
supplies shader code at runtime. Review the desktop and headless plans separately.

```powershell
$pin = Read-Host 'Reviewed profile SHA-256'
$headless = Read-Host 'Reviewed headless plan ID'
$desktop = Read-Host 'Reviewed desktop plan ID'
python check.py $cli $profile $pin $headless $desktop "$out/proof"
& $cli run $profile --offline --gpu-for renderer --approve-plan $pin --expect-host $desktop
```

The [check](check.py) opens a finite native window between headless runs.
Leave input idle during the check. In the optional interactive run use A/D
to pan and E to change the block height after the opening animation.
Changing the grant to `--gpu-for scene` must fail with `E_GPU_GRANT`.

## Check linear light and presentation

Keep the same scene binary. Build the renderer with `--features hdr` added
to the Cargo build above. Use a fresh profile directory for each pack.
`--hdr` selects [native Program v2](../../crates/loop-host/src/runtime/graphics/README.md#program-v2-on-native-vulkan).
Omit both switches to keep the original single-pass path.

```powershell
$renderer = "$out/target/wasm32-wasip2/release/gallery_renderer.wasm"
python pack.py $scene $renderer "$out/hdr" --hdr
python pack.py $scene $renderer "$out/small" --hdr --chart
python pack.py $scene $renderer "$out/large" --hdr --chart --size 1280x720
```

Compose and review each profile separately as above. Run `check.py` on
the HDR gallery. For each chart, set `$profile`, `$pin`, `$headless` and
`$desktop` from that review. Keep the Windows client fully visible.

```powershell
python compare.py $cli $profile $pin $headless $desktop "$out/small-proof" 640 360
# After reviewing the larger profile and replacing all four variables
python compare.py $cli $profile $pin $headless $desktop "$out/large-proof" 1280 720
```

The [scene shader](hdr.wgsl) treats the panel as prelit and adds emission.
Other surfaces receive light. [Color functions](color.wgsl) work in linear
sRGB primaries, attenuate radiance by distance in metres and exempt sky.
The [display draw](resolve.wgsl) applies 1.5x exposure and Reinhard compression,
blends a half-white HUD in display-linear light and encodes sRGB once.

The [chart](chart.wgsl) replaces geometry with overlapping triangles.
It compares unlit, one-eighth-lit and emissive ramps through 8, a fogged plane
meeting sky, near and far fragments at depths 0.25 and 0.75, and rejection at
clear depth. [The check](compare.py) compares 35 RGBA8 samples including
the horizon and HUD against independent arithmetic within one channel step.
It compares the same RGB points in the visible client within two steps.
This measures desktop pixels before physical display calibration.

For an explicit reduced profile, pack `--chart` with the default renderer
and omit `--hdr`. Repeat the review and comparison in fresh directories.
This v1 path converts fragment values directly to RGBA8Unorm. It retains
no HDR intermediate for later passes. At clear depth it leaves transparent
black where the v2 fullscreen draw writes opaque black.

### Native measurements

One Windows Vulkan run on an RTX 3060 with a debug CLI produced the following
results. All 35 samples per profile matched the CPU reference and the visible
desktop exactly. Across every RGB pixel the largest difference between the
two captures was one step at 640 x 360 and zero at 1280 x 720.

| Chart | Logical bytes | Frame CPU p50 / p95 (us) | Intervals over 1/30 s |
| --- | ---: | ---: | ---: |
| 640 x 360 v1 | 1,858,128 | 2,113 / 3,540 | 42/89 |
| 640 x 360 v2 | 3,701,328 | 1,481 / 2,581 | 44/89 |
| 1280 x 720 v1 | 7,387,728 | 1,446 / 2,612 | 48/89 |
| 1280 x 720 v2 | 14,760,528 | 2,254 / 3,743 | 44/89 |

Each desktop run presented 90 frames with zero guest readback. CPU time
covers acquisition completion through the present call. Scheduling, the
external pixel probe and concurrent builds can affect these short runs.
GPU timestamps were unavailable. The reproducible added cost is one
fullscreen draw, one pipeline and eight bytes per pixel. Uploads were
unchanged. The comparison covers an ordinary restart and surface resize.
It does not simulate physical device loss.

## What the adapter accepts

The [adapter](renderer/src/adapter.rs) accepts a snapshot of up to 192 vertices,
192 indices and 64 rigid placements. Placements partition the triangle list in
order. Their ordinals select materials (0 receiver, 4 wall, others lit).
Indices carry both vertex and placement IDs. Within a revision chain, a patch
can update positions and normals together, colors, indices or transforms.
Changing counts or draw boundaries requires a new snapshot. Stale epochs,
bases, invalid transforms and out-of-range writes fail before submission.

Each launch starts with an empty replica. A 30-byte GAL1 checkpoint carries
only simulation fields. The first frame restores that tick and requests a
snapshot. After an error discard the session and restart with the last good
checkpoint. The authored host keeps its own checkpoint format.

| Tick | GPU writes in that frame |
| --- | ---: |
| 0 | 4,224 vertex + 1,056 index and placement ID + 320 transform + 80 view bytes |
| 1 | 80 view bytes |
| 2 | 1,152 bytes for vertices 4 through 27 + 80 view bytes |
| 3 through 13 | 80 view bytes each |

These are buffer writes measured by differencing cumulative CLI counters on
an RTX 3060. Each run built one pipeline and reported 1,858,128 resident bytes.
The test reads back the last headless frame for comparison. GPU timestamps
were unavailable. The images above are lossless PNGs from those CLI captures.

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

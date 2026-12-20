# Edit a field without transferring the mesh

Orbit a checkerboard field, lower one tile, wet it, retire a corner and change the sampling resolution. A Rust Component sends parameters. A fixed compute pass writes vertices straight into a buffer that the native renderer draws. No guest code runs on the GPU.

## Run on Windows

Use a [development build](../../crates/loop-cli/WINDOWS.md#development-checkout-no-installed-loop-required) from this revision, Rust 1.98.0, the `wasm32-wasip2` target, cached starter dependencies and hardware Vulkan. The 0.2.0 archive predates `field-game`. Start in the repository root with a new, user-owned directory outside the checkout:

```powershell
$cli = (Resolve-Path ./target/release/loop.exe).Path # or the relocated executable
$example = (Resolve-Path examples/field-pages).Path
$parent = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString('N')))
Push-Location $parent
& $cli create field --language rust --template game --yes
Set-Location field
(Get-Content loop.toml -Raw).Replace('game/game-app@','game/field-game@') | Set-Content loop.toml -Encoding utf8NoBOM
Copy-Item "$example/*.rs" component/src/
Copy-Item "$example/input.json" .
'[]' | Set-Content empty.json -Encoding utf8NoBOM
$env:CARGO_PROFILE_DEV_OPT_LEVEL = '3'
$env:CARGO_PROFILE_DEV_DEBUG = '0'
& $cli run . --offline --headless --scope field --trace empty.json --save-checkpoint start.json
```

Inspect the tool paths before approving local execution. Run the example with `& $cli run . --offline --scope field --checkpoint start.json`. Click to capture. Hold **A** or **D** to orbit. Press **E** to excavate one step, **Space** to change moisture, **W** to cycle 8, 16 and 32 cells per side, or **R** to retire and restore the far tile. Escape releases the pointer. Close the window before recording.

```powershell
$run = 'run','.','--offline','--scope','field','--checkpoint','start.json','--input-script','input.json','--record-frames','8','--profile-authored','capture','--json'
$env:LOOP_RESIDENT_FULL = '0'
& $cli @run --record-interaction partial
$env:LOOP_RESIDENT_FULL = '1'
& $cli @run --record-interaction full
$pin = (Get-FileHash partial/interaction.json).Hash
& $cli run . --offline --scope field --headless --replay-interaction partial --interaction-sha256 $pin --json
$env:LOOP_RESIDENT_FULL = '0'
& $cli run . --offline --scope field --checkpoint partial/final.json
Pop-Location
```

Run these commands in a dedicated shell so its environment overrides end with the experiment. The last command restores the wet, excavated field at lower resolution. Use a new directory for each recording. The [external CLI test](../../crates/loop-cli/tests/authored_game.rs) also splits the script after step five with a tile absent and compares the remaining three frames after a fresh native start.

## Check the work

Compare the state, scene and PNG digests in each `frames.jsonl`. With the same adapter the eight frames should match the forced compute rebuild. Excluding the initial table, expect:

| Step | Logical WIT values | GPU descriptors | Drawn pages |
|---|---:|---:|---:|
| Orbit twice | 0 | 0 | 64 |
| Dig, then wet | 44 bytes each | 64 bytes each | 64 |
| Retire the corner | 4 bytes | 0 | 63 |
| Hold | 0 | 0 | 63 |
| Restore, then resample | 44 bytes each | 64 bytes each | 64 |

`profile.json` separates the initial upload, generated vertices, workgroups, CPU submission time, GPU compute and draw times. Expect one compute pipeline creation in `initialUpload.field.computePipelinesCreated` and zero in `field.computePipelinesCreated` during the script. This counts host calls, not driver compilation. `witBytes` counts field descriptors only. It excludes tags, container metadata, the camera and checkpoint calls. Each recorded step and verification snapshot separately reads 18 logical bytes plus the schema and version. `authoredScene.activeVertices` counts resident vertices; `work.upload.field.generatedVertices` counts only work submitted this frame. Each changed page costs 22 groups of 64 invocations, with an early return after its active vertices. There is one batch per dirty frame. The host retains a 3,117,312-byte vertex atlas, 4,096-byte parameter buffer and 37,632 bytes of shared indices, excluding uniforms and targets. Retiring a page drops its draw, not the allocation. A camera-only frame still writes 112 uniform bytes. The CPU supplies the shared indices once at startup. Subsequent edits upload no vertices or indices.

The final profile probe maps at most 2,304 bytes after presentation, including in `no-capture` mode. It reports one center vertex per active page and compares it with an independent CPU evaluation. This checks samples, not the whole mesh. GPU timestamps can be missing; CPU queue submission is not GPU duration. For a separate CPU mesh reference set `LOOP_FIELD_CPU=1` **before starting a fresh process** with the same input. Compare logical state and decoded images rather than requiring exact PNG hashes across CPU and GPU trigonometry. Use the compute path again to replay a compute recording. There is no automatic renderer switch during play.

## Contract and recovery

The [field contract](../../contracts/game/wit/game.wit) advertises 64 slots and up to 32 cells per side. Each slot is a square sampled in world XZ. Height is `base + amplitude * sin(0.1*x) * cos(0.1*z)`. Analytic normals light the surface. Moisture blends toward blue; it is not a water solver. Four dark side strips end at `base - abs(amplitude) - 2`; this hides small steps, not arbitrary discontinuities. Use extents 0.125–1,024, origins and base heights within ±16,384, amplitudes within ±1,024, moisture and linear RGB in 0–1. Only 8, 16 and 32 cells are valid.

The host rejects a bad table before changing residency. Echo the requested epoch and base, sort unique slots, and replace the whole table on a cold request. A patch advances the revision. A missing tile value retires an existing page. No CPU mesh may accompany a field proposal. A fresh viewport regenerates from the last complete descriptors. A device failure can still terminate the process; restart from the last saved checkpoint.

Version 2 checkpoints store a schema name, positive version and at most 12 KiB of logical data alongside the simulation scalars. The example uses 18 bytes. The host verifies scope, Component, brush and state digest, loads a fresh instance and checks the round trip. These hashes detect changes; they do not authenticate who supplied the save. No guest filesystem, shaders, device handles or GPU contents are persisted. Keep the exact Component and brush for recovery. Existing worlds still use version 1. Rolling back the CLI requires the old matching world and save, not an edited version number.

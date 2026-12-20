# Orbit Yard

Seven gardens form a curved island. Tilt through the pole, roll the horizon, separate the gardens and excavate a moving sector. This Rust example needs the `spatial-game` world. It uses host-owned rendering and no external assets.

## Run with a compatible CLI

From the repository root on Windows, choose a fresh directory for the project and set `$loop` to the absolute path of the CLI you built. The commands below use a prepared offline Rust cache. Review the copied sources and toolchain before granting local build permission.

```powershell
$example = Resolve-Path examples/orbit-yard
& $loop create yard --language rust --template game --yes
Copy-Item "$example/lib.rs","$example/tests.rs" yard/component/src
Copy-Item "$example/input.json" yard
$manifest = Get-Content yard/loop.toml -Raw
$manifest.Replace('game/game-app@', 'game/spatial-game@') | Set-Content yard/loop.toml -NoNewline
Push-Location yard
cargo test --locked --offline --manifest-path component/Cargo.toml
& $loop run . --offline --approve-tools --scope yard
Pop-Location
```

W/S tilt, A/D turn, left/right roll, up/down zoom. Space separates or reassembles the gardens. E lowers a sample in the amber garden by 1/16 unit, up to 16 times. R moves the island and camera together between zero and 2³⁸ on each axis. Older worlds keep their original camera. They cannot express this roll or origin shift.

## What to compare

Use [Frame review](../../tooling/frame-review/README.md) to check the two captures against their pins, locate the first changed frame and replay the shortest input prefix that reaches it.

Run [the input trace](input.json) with the native interaction flags described in the [Windows guide](../../crates/loop-cli/WINDOWS.md). In a second run set `LOOP_RESIDENT_FULL=1` and compare captured frames. After the initial mesh, camera-only frames on the intact island leave geometry untouched. Each authored step includes `Advance(0)`. When separated, the gardens move every unpaused step, so digging on a moving garden can change both a vertex and the seven placements. A cold restore needs a full snapshot. Checkpoints contain logical state and camera controls, not a mesh or device cache.

This example changes an analytic surface, not a volumetric channel. For a fixed visible window in a much larger coordinate space, try [Sparse window](../sparse-window/README.md).

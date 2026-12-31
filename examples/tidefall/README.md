# Tidefall

Fly from a beach through a cloud layer, orbit a small planet as its eight
sectors separate and rejoin, then return to the cut in the sand. One scripted
flight takes 1,440 fixed steps at 120 Hz. The camera stays on the same globe.
Press E in the first second to remove the orange 6.25 cm square early.
Otherwise the route removes it at step 120.

## Prepare the guest

Use PowerShell, a CLI with [spatial-game support](../../crates/loop-cli/WINDOWS.md),
Rust with wasm32-wasip2 and a prepared offline Cargo cache. Set $cli to the
absolute CLI path. From the repository root, choose a fresh destination and
review the sources before allowing local tools.

~~~powershell
$src = (Resolve-Path examples/tidefall).Path
& $cli create tidefall --language rust --template game --yes
Set-Location tidefall
(Get-Content loop.toml -Raw).Replace('game/game-app@','game/spatial-game@') | Set-Content loop.toml -NoNewline
Copy-Item "$src/lib.rs","$src/tests.rs" component/src
Copy-Item "$src/flight.json" .
rustc --edition 2024 -O "$src/bake.rs"
./bake.exe
cargo test --locked --offline --manifest-path component/Cargo.toml
~~~

The baker creates new files only. It writes 8,192 × 4,096 little-endian
height and moisture pairs (i16 and u16) to terrain.raw. It averages each
64 × 64 block into component/src/atlas.rs during the same pass. The source
is 128 MiB with SHA-256
E65DE9E1BAB7CB7A7428259DAD18B7EA4C3F4791E1F7846DA965BABF1CFAADE5.
Only the 128 × 64 atlas enters the guest. This measures a small resident mesh.
It cannot establish streaming or runtime performance for a 128 MiB scene.

## Run and reopen

~~~powershell
$common = @('run', '.', '--offline', '--scope', 'tidefall')
$pin = (Get-FileHash flight.json).Hash
& $cli @common --approve-tools --headless --trace flight.json --save-checkpoint return.json --json
'[]' | Set-Content empty.json -Encoding ascii
& $cli @common --headless --checkpoint return.json --trace empty.json --json
~~~

Compare the final mesh digest and camera in both reports. The checkpoint stores
route time, fractional clock remainder and the edit flag. A fresh instance
rebuilds the geometry from its atlas. Use the same Component and scope.

For a live flight run the following command without headless flags.
The guest accumulates up to 100 ms per input sample.

~~~powershell
& $cli @common
~~~

For separate hardware Vulkan stills, choose a new output directory.

~~~powershell
& $cli @common --headless --trace flight.json --trace-sha256 $pin --offscreen frames --capture-ticks '0@1920x1080,1@1920x1080,3@1920x1080,5@1920x1080,7@1920x1080,13@1920x1080' --json
~~~

Each trace command advances up to 120 fixed steps analytically. Capture ticks
count commands. Compare the intact beach at 0, cut at 1, cloud passage at 3,
orbit at 5, fracture at 7 and return at 13. This short trace skips intermediate
presentations. The unit test exercises every step with 8, 8, 9 ms inputs.
Clouds and changing light are visual effects. This example has no player
physics, spatial sound or fault injection.

# Tidefall

Fly from a beach through a cloud layer, orbit a small planet as its eight
sectors separate and rejoin, then return to the cut in the sand. One scripted
flight takes 1,440 fixed steps at 120 Hz. The camera stays on the same globe.
Press E in the first second to remove the orange 6.25 cm square early.
Otherwise the route removes it at step 120.

## Run the resident GPU flight

Choose this route to exercise the entire 8192 × 4096 terrain. The
[authored fallback](#run-the-authored-fallback) below uses a smaller atlas
and a different checkpoint format. Neither guest loads the raw bake from disk.

Start in the repository root with PowerShell and set `$cli` to an absolute
Loop path supporting [linked GPU programs](../composed-volume/README.md).
Use Rust 1.98.0 with wasm32-wasip2, a prepared offline Cargo cache, wasm-tools
1.263.0 and Python 3.11+. Keep the sibling composed-volume directory in place
for its WIT, pinning and image helpers.

~~~powershell
Set-Location examples/tidefall/resident
python -B prepare.py
& $cli compose out/flight.loop.toml
~~~

Review the guest, shaders and generated plan before granting the GPU to
the app. Choose fresh output paths. This example saves at peak separation
and resumes in another process. The first frame of a new instance displays
its starting state. 631 frames cover steps 810 through 1440 inclusive.

~~~powershell
$pin = (Get-FileHash out/flight.loop.toml).Hash.ToLowerInvariant()
$run = @('run', 'out/flight.loop.toml', '--offline', '--headless', '--gpu-for', 'app', '--approve-plan', $pin)
& $cli @run --frames 811 --key-at 120:KeyE --write-state split.bin --rgba split.rgba --json
& $cli @run --frames 631 --restore-state split.bin --write-state back.bin --rgba back.rgba --json
~~~

The outputs are tightly packed 1920 × 1080 RGBA8. For a continuous scheduled
flight use 1441 frames with the same key and omit restore. Headless execution
is unpaced. The schedule advances one 120 Hz step per subsequent frame.
The nine-byte reply contains TDF1, a little-endian u32 step and a cut flag.
Restore requires a compatible guest and terrain recipe. A checkpoint carries
no GPU handles or permissions.

### What stays resident

[Generation](resident/shaders/generate.wgsl) writes 32 strips of 4096 × 256
samples into two RGBA8 textures. Each sample packs signed height and unsigned
moisture as two little-endian 16-bit fields. The equator is 512 metres long.
The cut replaces cell (0, 2048) with an all-ones sentinel. Only its 8 × 8 block
and one [overview](resident/shaders/reduce.wgsl) texel are regenerated.
The [renderer](resident/shaders/flight.wgsl) reads the full tiles at the beach
and blends into the 1024 × 512 overview with distance. Each overview value
averages 64 samples. Fracture moves the eight sectors without rewriting terrain.

The flight accounts for 134,217,728 terrain bytes, 2,097,152 overview bytes,
8,294,400 color bytes and a 16-byte uniform. The host reports 144,609,296
logical bytes. These counts exclude driver overhead and cannot establish
physical VRAM use, disk streaming or presented frame pacing.

### Compare against the CPU

Run these commands from the same resident directory. Use terrain.raw from
the fallback bake below. For a fresh reference alone, compile ../bake.rs and
run it from an empty directory containing an empty component/src directory.
Set $raw to the absolute terrain.raw path.

~~~powershell
cargo test --locked --offline
rustc --edition 2024 -O reference.rs -o out/reference.exe
python -B verify.py --loop $cli --raw $raw --reference out/reference.exe --results out/evidence
~~~

[Verification](resident/verify.py) automatically approves all four local
profiles. Review the files in out first. Use a new results directory.
The pages profile returns a word-wise FNV checksum, a raw sample and an
overview sample for every 64 × 64 page. The two control profiles replace
one hemisphere at a time with deep ocean. Check changedPixels in reports.json
for their effects at shore and during fracture. The script also checks denial,
cold reconstruction, interrupted flight and a replay without pixel readback.
Keep the plans, program and Component with the reports and PNGs.

## Run the authored fallback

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

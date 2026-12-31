# Sculpt a sandstone arch

Orbit a rock formation, cut through its walls and restore the result in another
process. The Rust Component owns the edit log, camera and GPU commands. Its only
Loop import is `loopkit:runtime/gpu@0.1.0`. The host supplies input, approves the
program and decides whether to save the reply. No mesh or field comes back to the CPU.

## Run a burst and restore it

Copy this directory anywhere. Build with Rust 1.98.0 and `wasm32-wasip2`,
`wasm-tools` 1.263.0 and Python 3.11+ (standard library only). Use a Loop executable
that supports `run --approve-plan`. From this directory in PowerShell:

```powershell
python build.py
# Review out/volume.loop.toml and its pinned program and guest before approval.
$pin = (Get-FileHash out/volume.loop.toml -Algorithm SHA256).Hash.ToLowerInvariant()
$scene = @('run','out/volume.loop.toml','--headless','--offline','--gpu-for','app','--approve-plan',$pin)
loop @scene --frames 3 --key-at 2:KeyB --write-state burst.vxl --rgba burst.rgba --json
loop @scene --frames 2 --restore-state burst.vxl --rgba restored.rgba --json
Get-FileHash burst.rgba,restored.rgba
```

Use new output paths. Both captures should match on the same adapter. They are
768 × 432 tightly packed RGBA8 by default. Change `--width` and `--height` at
build time. The second profile, `out/azurite.loop.toml`, pins the same Component
with a different [material](shaders/azurite.wgsl). Each profile needs its own
approval. `python build.py --skip-build` re-pins edited shaders and the existing
trusted guest. Neither pins nor compiler-generated WASI imports grant authority.

## Controls

A presenter passes held physical key codes and pointer coordinates in output pixels
from the top left. On either target, `--key` applies on tick 0. Repeat `--key-at N:CODE` for
additional frames. Movement steps once per frame. Edits fire once per press.

| Input | Effect |
| --- | --- |
| Arrow keys | Orbit and tilt |
| A / D, S / W, Q / E | Move the brush along X, Y, Z |
| Space / F | Carve / fill one sphere |
| B | Cut a diagonal bore with eight overlapping strokes |
| MouseLeft / MouseRight | Aim in the plane through the brush and carve / fill on press |
| H / R | Hide the brush while held / reset the scene |

## Compare a fixed keyboard schedule on Windows

Run this only on trusted local build output. The probe approves each target's GPU
plan separately, rejects swapped host pins and compares checkpoints and packed
output at ticks 7 and 9 across a camera rebase. Use a new results directory.

```powershell
python replay.py --loop loop --out out --results replay-results
```

Supply `--frames` on desktop (headless defaults to one). With either key flag,
each successful frame advances one tick. Elapsed microseconds equal
`floor(tick � 1000000 / 120)` even if presentation misses a slot or runs at
another rate. Repeat a key on adjacent ticks to hold it. Omit it to release.
Ending while held adds no release. Use at most 100,000 ticks and 100,000 key
samples, with up to 256 distinct nonempty keys of at most 128 UTF-8 bytes per tick.

The scheduled window opens without requesting focus. Close and cancellation
remain available. Live keys, pointer and controller input are excluded, as are
device grants and `--exercise-surface`. An interrupted schedule saves no reply.
The JSON `inputTrace` (under `presentation` on desktop) counts completed ticks,
key samples, presses and releases. Pass its `sha256` to `--expect-input` on
another run to check the rate, frame limit and ordered keys per tick before
launch. Pin the profile, host and starting checkpoint separately.

## What to inspect

- [The guest](app.rs) subtracts a camera-relative origin in `f64` before packing
  `f32` uniforms. At startup it generates a 96 × 64 × 64 coarse field and the front
  half of a 128 × 96 × 96 detail field. The next frame fills the back half. Coarse
  samples remain available at the moving boundary and outside the detail box.
- [Field generation](shaders/field.wgsl) evaluates the tunnel and ordered strokes
  directly into two resident 3D textures. A new stroke dispatches just its box plus
  the half-metre distance band and a texel of filter support. A burst shares one
  box per level. After refinement, orbiting skips both field dispatches.
- [Culling](shaders/cull.wgsl) tests each 16 × 16 screen tile against occupied
  two-metre bricks. Carves may leave conservative false positives until reset.
  Compute writes both the compact tile list and indirect draw arguments.
  [Ray marching](shaders/march.wgsl) samples the textures for distance, normals
  and shadows. Water, rock and the brush share a depth buffer.
- `application.frame` returns `VXL1`, then little-endian 16-bit yaw, pitch, brush
  XYZ, stroke count and signed XYZR strokes in sixteenths of a metre. Negative
  radii cut. The log holds 128 strokes; a batch that cannot fit is ignored in full.
  Restore one selected reply as the **first** input checkpoint in a fresh instance.
  The guest rejects malformed or late checkpoints. It never persists GPU handles.

## Verify

`cargo test --workspace --locked` checks the scheduler, bounds, rebasing and
checkpoint codec. For real GPU comparisons, review both generated profiles first:
[check.py](check.py) automatically approves them. Run it on the default-size
trusted build, with a new results directory:

```powershell
python check.py --loop (Get-Command loop).Source --out out --results out/proof
```

Inspect the PNGs and `reports.json`. The checks compare resident edits with clean
regeneration, distinguish two saved replies, test buried versus visible brush pixels,
verify camera-only command counts and swap the material without changing guest bytes.
They compare exact captures within a backend, not across different graphics drivers.
They do not measure presentation pacing.

Add `--diagnostics` to generate and approve four test-only profiles under the
results directory. Review [their WGSL edits](diagnostics.py) first. One profile
uses three corner pixels to report clipped texel work and emitted tiles. The
others force coarse sampling, disable tile rejection, or swap the lit red and
blue channels. `diagnostics.json` compares counts with the expected dirty boxes,
not elapsed GPU time. These checks also restore divergent same-length replies,
reject a truncated log and compare an edit across a camera origin change with
an unculled restart. Selection uses explicit `--restore-state` paths, not a
replication or conflict-resolution service.

## Replicate an edit locally

Build the [filter](../composed-filter/README.md) with its default warm provider
and normal shader. Review both profiles, their pinned files and the filter's
exposure of 17. From this directory, supply the two reviewed SHA-256 values
and a fresh results directory.

```powershell
python check_sessions.py --loop (Get-Command loop).Source --results out/sessions `
  --volume out/volume.loop.toml --volume-pin $volumePin `
  --filter ../composed-filter/out/filter.loop.toml --filter-pin $filterPin
```

[session.py](session.py) implements a trusted, single-writer example over stock
Program v1. The caller pairs each reviewed profile digest with its supported
options. The supervisor rejects a missing option or version before invoking Loop.

| Option | What the supervisor does |
| --- | --- |
| `camera-keys@1` | Send an orbit key on the final frame. The guest owns rebasing. |
| `logical-checkpoint@1` | Read or write a local VXL1 file selected by the caller. |
| `snapshot-replica@1` | Forward a full reply with its profile digest and next revision to a fresh process. |

The receiver stages bytes in a temporary directory and advances only after
the guest returns identical bytes. The check compares rendered pixels after
orbit and again after carving, rejects gaps, wrong profiles and stale revisions,
then checks the filter against its CPU reference on the same executable.
The revision counter lasts for one supervisor session. Peers are trusted local
processes. Network transport, authentication and concurrent edits are outside
this example.

To refresh both vendored WIT files, run `python build.py --copy-wit-from DIR` with
`composed-volume/wit/volume.wit` and `runtime/wit/runtime.wit` under `DIR`.

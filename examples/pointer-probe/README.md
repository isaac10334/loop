# Windows pointer probe

Use this test application to check relative turns, menu hit targets and fresh
clicks with the stock linked runner. The only edit is an in-memory counter.
Closing the window discards the session.

## Prepare a local copy

From the checkout root use Rust 1.98 with the wasm32-wasip2 target and cached
locked crates, Python 3.11+, wasm-tools 1.263 and a Windows CLI with
`profile preview --pointer-for`. Pick a new output directory. Review the source,
including the [shared pin and import checks](../composed-filter/build.py).

```powershell
$d = Join-Path $env:TEMP 'pointer-check'
python -B examples/pointer-probe/build.py $d
Copy-Item -LiteralPath 'path/to/reviewed/loop.exe' -Destination "$d/loop.exe"
python "$d/attend.py"
```

The last command prints the executable digest and desktop preview. Check the
CLI, app and program pins, desktop host, GPU and pointer grants to `app`.
The launcher uses a fresh temporary operator directory for each run.

## Run with a person present

```powershell
python "$d/attend.py" --desktop
```

Review the preview again before typing `CAPTURE`. That approves the displayed
scope and launches a window. The launcher revokes its temporary profile when
the CLI returns. Run without any cursor wrapping or clipping utility.

- Click once. Expect **GRANTED**, a hidden cursor and zero edits. At 0.25°
  per raw horizontal count, each 720° leg takes 2,880 counts. Turn right
  twice, then left twice. Watch the four bars and unwrapped yaw cross +720°,
  +1440°, +720° and 0°. Check for jumps, stalls or cursor warps. R resets
  the counters. Repeat after resizing and moving to a higher-DPI display
  with a negative origin.
- Press Tab while captured. The cursor should appear. Hover over **Resume**
  to check the hit target. A click outside it must leave the menu open.
  Click Resume and release. The edit count should stay unchanged and the
  held mask return to zero. One deliberate left click adds exactly one edit.
- Check wheel lines and the [remaining release cases](../../crates/loop-host/README.md#check-capture-on-windows).
  Record any untested hardware or failure cases separately.

## Check without a window

```powershell
cargo test --locked --offline --manifest-path examples/pointer-probe/Cargo.toml --lib
cargo test --locked -p loop-host --all-features --lib linked_turns_replay
$p = & "$d/loop.exe" compose "$d/probe.loop.toml" | ConvertFrom-Json
$p.profile
# After reviewing the headless host, app, GPU program and digests, use a new file.
$r = & "$d/loop.exe" run "$d/probe.loop.toml" --headless --offline --gpu-for app --approve-plan $p.sha256 --expect-host $p.hostPlans[0].planId --frames 3 --rgba "$d/check.rgba" | ConvertFrom-Json
[Text.Encoding]::UTF8.GetString([byte[]]$r.response)
```

The first test command supplies synthetic snapshots to the probe. The second
exercises the Windows input adapter with a fake cursor and two instances of
a separate linked test guest. The CLI renders the actual probe offscreen
and should return `DENIED yaw=0 legs=0 held=0 edits=0`. None of these checks
exercises physical pointer capture.

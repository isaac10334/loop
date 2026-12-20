# Find the first changed frame

Two runs can finish with the same checkpoint even when an image disappears for one frame. Compare the **recorded input and state at each step**, then check the submitted camera, mesh summary and sampled pixels. Replay the first difference with the installed host before deciding what to fix.

## Record and compare

Use the Windows [interaction recorder](../../crates/loop-cli/WINDOWS.md) with `--profile-authored capture`. Start with the reviewed, offline [Orbit Yard](../../examples/orbit-yard/README.md) project. Run this from the repository root with `$loop` pointing to the compatible executable. Use a fresh project directory, a prepared toolchain and the default brush. The two captures below change only the renderer's full-rebuild switch.

```powershell
$compare = (Resolve-Path tooling/frame-review/compare.ts).Path
Push-Location yard
$flags = 'run','.','--offline','--scope','yard','--input-script','input.json','--record-frames','7','--profile-authored','capture','--json'
$previous = $env:LOOP_RESIDENT_FULL
try {
  $env:LOOP_RESIDENT_FULL = '1'
  $a = & $loop @flags --record-interaction reference | ConvertFrom-Json
  if ($LASTEXITCODE) { throw 'Reference failed' }
  $ap = (Get-FileHash reference/profile.json).Hash.ToLowerInvariant()
  $env:LOOP_RESIDENT_FULL = '0'
  $b = & $loop @flags --record-interaction candidate | ConvertFrom-Json
  if ($LASTEXITCODE) { throw 'Candidate failed' }
  $bp = (Get-FileHash candidate/profile.json).Hash.ToLowerInvariant()
  bun $compare reference $a.interaction.manifestSha256 $ap candidate $b.interaction.manifestSha256 $bp review --clip
  $verdict = $LASTEXITCODE
} finally {
  $env:LOOP_RESIDENT_FULL = $previous
  Pop-Location
}
```

The command takes two triples (directory, lowercase interaction SHA-256, lowercase profile SHA-256), a **new directory**, an optional positive integer CPU budget in microseconds, then optional `--clip`. Use a simple output name directly inside the guest project. It never starts a build, guest, server or browser. Exit `0` means the compared data matched, `1` means a divergence, and `2` means invalid evidence or an output failure. Don't consume partial output after an error. Keep the printed report SHA-256 separately.

The command above pins a new local experiment, not a baseline. For regression testing, keep the original reference pins and review their provenance **before** running the candidate. The interaction pin binds the snapshots, selected scene fields, state digests and sampled images. The separate profile pin binds work metrics through the trace digest. Neither pin authenticates the recorder. Require human review of any new reference. There is no update switch, threshold mask or golden-file writer. Keep any experimental tolerance policy outside the original captures.

## Read the result

- Open `review/review.html` offline. The contact sheet selects paired samples by zero-based **frame ID**, not simulation tick. Use the arrow keys to inspect adjacent samples. The browser shows decoded RGB and downloads losslessly repacked PNGs. For byte-exact files use `review/reference/frame-0000.png` and its candidate counterpart.
- Read `review/report.json` for the first difference, the two preceding and following input snapshots when available, and CPU/GPU measurements aligned by frame. `samples` records missing coverage, exact RGBA counts, peak channel delta and inclusive bounds with origin at top left. A changed pair has a `diff-*.png` showing absolute RGB differences, with alpha changes marked magenta. No diff file is needed for an identical pair.
- `--clip` adds `candidate.apng` from paired samples only. `clip.ids[i]` gives the original frame ID at animation index `i`, including consecutive equal images. It plays once at 100 ms per sample, **not** at the recorded cadence. Use the PNGs and sheet if the decoder doesn't support animated PNG. No desktop, microphone or additional window is captured.

At a given step, input differences take priority over state, camera, mesh, other scene fields, missing counterpart, pixels, then budget. One-sided sampling is a difference. Two unsampled images are unknown, not a match: the tool still compares their logical receipts and keeps searching. The mesh digest and placement count are not a list of transforms. The CPU limit tests the candidate's input-to-present-call duration in nanoseconds, including capture work. It is neither a frame-interval limit nor proof of display timing.

## Seek and verify

Inspect the argument arrays under `commands`. Run them with the matching `loop` binary from the guest project, with the original adapter, brush and environment for each side. Do not evaluate a report as shell code. For the example above, check the candidate with:

```powershell
Push-Location yard
$report = Get-Content review/report.json -Raw | ConvertFrom-Json
$parts = $report.commands.candidate  # review the arguments first
& $loop @parts
Pop-Location
```

`reference` and `candidate` run full pinned headless replays on private copies. Only the host can verify execution. `seek` restores the candidate's initial checkpoint and feeds the shortest recorded prefix through the first difference, or all steps on a match. It captures the first and last images in a fresh sibling directory. Compare the new last image and state against that frame, not against the original final checkpoint. This is a recapture, not a timing replay. A changed guest needs its own new pair; do not transplant checkpoints across component versions.

Use trusted, quiescent local captures only. A concurrent file substitution is outside this tool's protection. Reports contain private input, checkpoint and viewport data. The reader targets `stream-v1` (including `camera-v1`) and `field-v1` native captures. It accepts the host's own unfiltered RGBA8 PNG format, 960×540 or 1920×1080, up to 2,048 steps and 32 or 16 images per recording respectively. Limit the embedded sheet to 64 MiB of encoded images. Use a shorter interval if necessary. Both sides need the same scope, component, brush, initial state, viewport, adapter and step count. A no-capture profile cannot establish pixel equivalence.

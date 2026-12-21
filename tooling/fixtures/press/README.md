# Print desk Components

Tide and Ember each turn a zero-based index into one of three repeating RGB
colors (`0xRRGGBB`). They implement the same palette world. Pages calculates the
number of folded sheets needed to print a booklet. It belongs to a different
world, even though all three functions take and return one `u32`.

These are import-free WAT sources under the repository's MIT license. The
project manifests describe the oracle's WIT contracts, not Cargo builds. They
request no grants and deny WASI imports. From this directory with `wasm-tools`
and `loop` available, run this in PowerShell with a fresh output directory:

```powershell
$out = New-Item -Type Directory ./verified
foreach ($name in 'tide','ember','pages') {
  $project = if ($name -eq 'pages') { 'estimate' } else { 'palette' }
  wasm-tools parse "$project/$name.wat" -o "$out/$name.wasm"
  if ($LASTEXITCODE) { throw 'assembly failed' }
  loop oracle "$out/$name.wasm" --project $project --cases "$project/$name.json" --out "$out/$name.receipt.json" --json
  if ($LASTEXITCODE) { throw 'oracle failed' }
}
```

Check `receipt.passed` and the world, grants and artifact hash under
`receipt.source`. Compare Tide against Ember's cases to see why matching a
world doesn't prove matching behavior. Pages must fail the palette oracle.
These commands never publish a release. For curation use the exact source bytes
and Git revision alongside the matching artifact, not the oracle receipt as a
substitute for either hash.

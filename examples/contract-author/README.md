# Upgrade a local contract without moving an old consumer

A swatch client opens key 42. In version 1 it reads the same borrowed swatch
twice, returns 84 and drops the handle. In version 2 the provider consumes the
swatch on the first read. The new client returns 42. An
[explicit adapter](provider.mjs) can reopen this immutable key for each read
while preserving the original client's ownership. This would change the meaning
of a unique or mutable resource. The adapter is specific to this example.

## Run the proof

Use a prepared Windows x64 checkout with Bun, Node, the locked jco dependency,
a stable Rust toolchain with `wasm32-unknown-unknown` and the
[MoonBit cache](../moonbit-check/README.md). Set `LOOP_MOONBIT_TOOLS` to its
absolute directory. The [tool pins](../moonbit-check/pins.json) identify
wit-bindgen 0.64.1, wasm-tools 1.263.0 and the MoonBit compiler. The Rust client
also needs the matching 0.64.1 runtime. With network access for preparation,
run the first command once from the repository root. The second runs offline.

```powershell
cargo +stable fetch --locked --manifest-path examples/contract-author/rust/Cargo.toml --target wasm32-unknown-unknown
bun tooling/contract-release/proof.ts
```

The [proof](../../tooling/contract-release/proof.ts) creates two independent
author directories. It compares the actual imports before jco strips version
suffixes, tests stale code, moves both releases into a second store and removes
the originals. It runs each client directly, denies the wrong pin before
provider load, exercises the reviewed bridge and replays both original binaries.
The host also revokes access between open and read. A trapped borrower cannot
drop its remaining swatch, so host teardown releases it once. The receipt
reports release and artifact digests, observed
calls, drops and remaining live handles. The trusted provider runs in Node.
The Rust and MoonBit clients are real Components.

## Make the two releases

Use a fresh folder outside the checkout. The following commands leave the two
versions side by side. The [starter](../../contracts/contract-author/wit/palette.wit)
includes a versioned dependency, effect documentation and executable vectors.

```powershell
$tool = (Resolve-Path tooling/contract-release.ts).Path
$lab = Join-Path ([IO.Path]::GetTempPath()) ("contract-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $lab | Out-Null
Set-Location $lab
bun $tool init first
bun $tool lint first
bun $tool generate first
bun $tool pack first old
bun $tool import studio old/pin.json old/release.json
bun $tool init second
```

In `second/wit/palette.wit`, change the package to `sample:palette@2.0.0`
and `borrow<swatch>` to `own<swatch>`. Update the function comment and
`effects.md` to say the provider consumes and drops the swatch on each call.
Change the expected value in `vectors.json` from 84 to 42.

```powershell
bun $tool generate second
bun $tool pack second new
bun $tool import studio new/pin.json new/release.json
bun $tool resolve studio old/pin.json
bun $tool diff studio old/pin.json new/pin.json
```

The diff names `sample:palette/client@1.0.0` and the changed parameter.
Inspect both complete pins, the [provider and adapter](provider.mjs) and
the requested direction. Only after review, supply the returned `review`
digest to the test command. A changed pin, adapter or direction invalidates
that review. A review digest does not authorize resource access. The provider
checks the key and its current grant independently.

```powershell
bun $tool test studio old/pin.json new/pin.json $review
bun $tool export studio old/pin.json transfer
bun $tool import offline old/pin.json transfer/release.json
bun $tool restore offline old/pin.json reopened
```

Retain the expected pin independently of the bundle. Import checks the bytes,
world, profile and recorded closure against the pin. The store and its ancestors
must be private, trusted and support hard links. Entries are immutable. A
damaged or multiply linked entry fails closed. Recover by importing a verified
bundle into a fresh store. A digest cannot identify a publisher.

## Limits and identity

- `contract.json` selects a world, profile, exact generators and a digest per
  vendored dependency. Use flat WIT files and one `wit/deps/<package-name>`
  folder per dependency, including transitives. Review dependency changes
  separately. The tool never downloads or updates a dependency pin.
- `generated/receipt.json` binds the source inventory, parser output, profile,
  generator IDs and binding bytes. Packing regenerates in a fresh directory
  and refuses any mismatch. Start a new generation in a fresh author directory.
  The resolved digest identifies this parser's output, without promising a
  universal ABI hash. The release also covers documentation and vectors.
- The comparator supports versioned packages, synchronous freestanding
  functions, primitives, aliases and resource handles. It rejects unsupported
  shapes such as methods and composites. A report describes changes and
  affected imports. It cannot establish semantic compatibility.
- The sample test executes this particular swatch world and vector only.
  Rust distinguishes `&Swatch` and `Swatch`. The generated TypeScript
  declarations and MoonBit signatures use the same visible argument type
  for both. MoonBit callers must follow the documented ownership rule.
  TypeScript declarations alone do not qualify a TypeScript guest.
  The [measurement example](../measure-provider/README.md) compiles a
  synchronous data world to real Rust and TypeScript Components. Its
  opt-in MoonBit generator profile sorts independent extern helpers.
  Existing swatch releases keep their original generator pins.
- Each UTF-8 input is bounded to 2 MiB. A pin must fit in 4 KiB including its
  trailing newline. A release has at most 512 files and
  16 MiB of encoded data. Keep records, generated workspaces and build
  outputs separate. No command publishes a release or changes an installed kit.

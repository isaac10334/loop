# loop-host

Build a native host for Loop's WebAssembly component applications. Run your
application headlessly or use the optional Windows desktop feature.

The host uses Wasmtime and exposes scoped capabilities through WIT interfaces.
It supports Loop's application dispatch contract, including Rust async components.

> [!WARNING]
> Experimental API. Requires Rust 1.98 or newer. The desktop feature supports
> Windows with WebView2. See the repository for supported component contracts.

## Link your own Components (source candidate)

Compile each WIT world to a separate binary Component. With Rust 1.98, use
`wit-bindgen = "=0.61.1"`, a `cdylib`,
`wit_bindgen::generate!({ world: "client", path: "wit", generate_all });` and
`cargo build --locked --release --target wasm32-wasip2`. Put the
[stock WIT](wit/runtime/runtime.wit) under the guest's `wit/deps/runtime/`.
Define *your* world: export `loopkit:runtime/application@0.1.0`, import your
service and only the runtime ports you use. The provider exports that exact
versioned service interface, including any resources; its world can import
another service. Generated bindings implement the canonical ABI. A provider owns
its resource table. Drop borrowed references before the owning handle. Test a
real destructor, not just matching numeric indices.

`loop compose app.loop.toml --output linked.wasm` verifies and links without
launching. The output path must be vacant. Use `wasm-tools component wit` on each
input to enumerate **all** imports, including compiler-emitted WASI. Use a flat
UTF-8 TOML bundle like this (replace placeholders, add every actual binding):

```toml
version = 1
root = "client"
# Omit [program] when there is no GPU import.
[program]
file = "program.json"
sha256 = "<64 lowercase hex digits over the original bytes>"

[[component]]
id = "client"
file = "app.wasm"
sha256 = "<app digest>"
[component.bindings]
"sample:materials/ink@1.0.0" = "ink"
"loopkit:runtime/gpu@0.1.0" = "$host"

[[component]]
id = "ink"
file = "ink.wasm"
sha256 = "<provider digest>"
[component.bindings]
"loopkit:runtime/lookup@0.1.0" = "$host"
```

Append a `"wasi:â€¦@0.2.9" = "$host"` line per actual incidental import in
**each** component's table. The stock runner supplies traps, not WASI access.
No top-level function imports, disconnected nodes, extra edges, cycles or version
negotiation. Max 32 nodes, 256 bindings, 32 MiB per Component, 64 MiB combined,
8 MiB program and 256 KiB profile. Use simple ASCII filenames. Share a node ID
only to share one instance within that launch. `composition::compose` also links
other roots; only the selected root's exports survive. A different root world
or a new outer service needs an embedder with its own typed bindings. The
import-free `--wit-input` checker is a different profile.

Review the files, shader work and intended delegation, not just the receipt.
For example, run `loop run app.loop.toml --headless --offline --approve-plan HEX
--gpu-for client --lookup ink:strength=12 --frames 2 --rgba result.rgba`.
Use the approved profile SHA, **not** the linked Component SHA. Omit unused
grants. `--expect-host` additionally pins `hostPlans[0].planId` for headless or
`hostPlans[1].planId` for desktop, including the executable digest. A tool update
requires fresh review. No profile can supply a grant. An authorized provider
can delegate through its own API, so review the whole closure.

Enable the `loop-gpu` feature for [offscreen graphics](src/runtime/graphics/README.md)
through `loop_host::runtime::graphics` or use `profile::Linked::load` plus
`runtime::Instance::launch(&linked, approved_sha, grants)`. Use `instance.input()`
to get the next sequence and dimensions, populate keys/pointer/checkpoint, then
`instance.frame(&input)` for the returned bytes. A guest can stage one ordered
batch via `gpu.submit`. Only a successful frame can commit it. Check readback
with `capture()` or bounded `request_summary`/`poll_summary` on the same instance.
`cancellation().revoke()` retires this instance, not siblings. On failure drop it;
restore a separately verified checkpoint in a fresh instance. No GPU preemption,
rollback of already committed work or transparent retry. With `presentation`,
`presentation::run` owns one Windows event loop on the UI thread. It takes the
same pins and grants. The standalone host needs neither CLI nor daemon at runtime.

### Replay ordered input at 120 Hz

With `loop-gpu`, a trusted Rust embedder can pass a finite vector of
[`runtime::ticks::Event`](src/runtime/ticks.rs) to `Replay::new(end, next, events)`.
Use simulation microseconds from zero. Tick indices start at zero and end before
`end`. Each event belongs to `floor(us × 120 / 1,000,000)`. Supply at most
100,000 ticks and 100,000 events, in time order, with at most 256 per tick.
Equal timestamps retain source order. Action IDs and signed raw counts are
application data. Recorded focus and capture changes grant no device access.

Pass consecutive wall intervals to `advance`. Split intervals at pause boundaries.
Each completed tick calls your simulation once with all its edges. After eight
steps the clock drops excess whole periods and reports their count. The trace
slows down during a stall. It never skips an edge. Pausing freezes the fractional
phase as well. Use `alpha` only when drawing between the previous and current states.
Save the next tick, seed, held controls and application state together with the
trace identity. Restart at that boundary with zero fractional time. The
[example consumer](src/runtime/ticks/tests.rs) clears holds and capture on blur
and ignores look until recapture. Existing guest snapshots and CLI key schedules
keep their original behavior.

Run `cargo test --locked -p loop-host --all-features --lib runtime::ticks -- --nocapture`
for the scripted cadence, stall and restart comparison. For a real Windows Vulkan
window, build the [volume example](../../examples/composed-volume/README.md)
at 320 × 180. Review the profile and its pinned assets before supplying the path
and SHA-256 in `LOOP_VOLUME_PROFILE` and `LOOP_VOLUME_SHA256`. Then run
`cargo test --locked -p loop-host --all-features --lib volume_tick_window -- --ignored --nocapture`.
Optionally set `LOOP_VOLUME_CAPTURE` to a new file for the final packed RGBA8 output.

The probe minimizes, restores and resizes its own window. It checks denied
recapture without activation. For positive capture follow the attended steps
below. The linked volume renders a rate-limited orbit toward the interpolated
target. Hashes cover the seeded simulation, excluding the renderer. Jitter
measures absolute interval error at queue present return. Scripted latency
runs from trace time adjusted for previously dropped periods to that return.
Both include the deliberate 250 ms stall. Neither measures physical input
or scanout. Immediate mode runs only where the surface advertises it.

### Relative pointer input

Import `loopkit:runtime/pointer@0.1.0` in the guest world and bind that exact
name to `"$host"` on the importing component. The [WIT](wit/runtime/runtime.wit)
keeps the original application frame and runner intact. Use a
[reviewed desktop profile](../../docs/public/cli.md#allow-pointer-capture-on-windows)
or set `Grants.pointer` to the exact importer in a trusted Windows presenter.
Omit it to deny capture. A different importer fails admission. Embedders using
a Rust struct literal should add `pointer: None` or use `..Grants::default()`.

Read `sample()` once per frame. Repeated reads return the same snapshot.
`focused` is the current state and `focus-changed` records any transition
since the last frame, including a loss and return between frames. While free,
use button masks for menus. Only call `request()` on an `activation` intended
for capture. A true result queues the request until the frame succeeds.
Wait for `granted` before applying motion or edits. A denied OS grab leaves
the cursor visible. A new press can retry. Headless frames report denied.

- Motion accumulates raw device counts while captured. Keep sensitivity
  independent of DPI and output size. Wheel lines and physical pixel deltas
  have separate totals. Edges are bit sets, so repeated taps can coalesce.
- The frame pointer maps physical client coordinates into the fixed output,
  independently of logical desktop units and monitor origin. With this import,
  free mouse presses appear only in the masks. The activation and its matching
  release never carry into captured edits.
- Call `release()` when opening a menu. Release overrides a request. Escape,
  blur, device removal, replacement and shutdown clear accumulated input and
  release the grab. Shutdown includes traps, revocation, GPU loss and close.
  Only a new focused press can start another capture.

Remove external clipping and cursor repositioning before enabling this port.
Keep absolute UI input and stop deriving turns from cursor position differences.

#### Check capture on Windows

Run `cargo test --locked -p loop-host --all-features --lib linked_turns_replay`
on Windows. This test feeds simulated events to the presenter’s input adapter
and compares the linked guest’s response with a second instance on every tick.
It uses a fake cursor and no GPU. A desktop check still needs a person.

1. Run the [pointer probe](../../examples/pointer-probe/README.md) or a linked
   application that shows capture status, unwrapped yaw, button state and an
   edit count. Record the CLI version, profile digest, sensitivity,
   display origins and scales. Use a disposable save. Disable any launcher
   that clips or wraps the cursor. Check denial without the pointer grant,
   then review and run the [desktop profile](../../docs/public/cli.md#allow-pointer-capture-on-windows).
2. Click to capture. Turn 720° twice clockwise, then twice counterclockwise.
   Check each turn separately for jumps or stops at screen edges. Repeat
   after resizing and moving to a higher-DPI display with a negative origin.
   Check menu hit targets and wheel direction on both displays.
3. Open the menu with Tab, switch away and back, and press Escape in separate
   trials while holding a button. Release it while free. Check that the cursor
   is visible, motion stops and no button stays down. Returning must leave
   capture off. Click to reacquire and verify that neither press nor release
   edits anything. Confirm a subsequent deliberate edit works exactly once.
4. Close while captured and verify the cursor moves freely. Record any
   untested transitions separately, including revocation, traps and device loss.

### Controller input

Import `loopkit:runtime/controllers@0.1.0` and bind it to `"$host"` on the
component that reads the devices. For [named Windows profiles](../../docs/public/cli.md#allow-controller-input-on-windows),
review `--controllers-for` independently of pointer capture. Embedders set
`Grants.controllers` to the exact importer or use `..Grants::default()` to deny.
A mismatched grant fails admission. Old frame and runner signatures still work.

Read `sample()` once per frame. Repeated reads return the same snapshot.
Without consent, focus, or a working provider, and in scripted or headless
frames, expect `granted = false` and empty lists. Retire bindings on denial.
Blur, replacement and shutdown drop the Windows subscription. Revoking the
named approval stops playback. No device serial or player assignment crosses
the port.

- Keep bindings downstream, keyed by session ID. Connection reports current
  state. A button already held produces neither a press nor a matching release.
  On disconnect cancel held actions and forget the ID. Reconnect gets a fresh
  ID. Apply remaps to future presses only.
- Use `devices` for continuous state. Sticks point right and up with a radial
  dead zone of 0.15. Triggers start at 0.05. Both rescale to full range.
  These values are independent of raw mouse counts and logical UI coordinates.
  Button bits 0–17 are Menu, View, A, B, X, Y, D-pad up/down/left/right,
  left/right shoulder, left/right stick click and paddles 1–4.
- Windows samples the latest reading per presented frame. Taps between polls
  can be missed. At most eight devices and 64 events fit. On overflow discard
  pending actions and rebuild from current state without synthesizing presses.
  A lost removal history retires all identities.

### Live updates

For [live WGSL edits](../../docs/public/cli.md#edit-shaders-while-the-window-stays-open-windows),
`presentation::Options::development` requires a trusted, absolute program path,
a continuing authorization check and an event sink. Keep both callbacks fast:
they run on the UI thread. One worker validates source changes against existing
layouts. The presenter rechecks the file and authorization before switching and
retains one inverse revision. On exit it stops and joins the worker before
releasing the device. Do not authorize untrusted shader authors.

## Existing semantic document host

For the semantic document profile, a trusted Rust host issues a `DocumentLease`
with `document_runtime::DocumentGrant` and selects the renderer and reviewed
catalog through a dedicated `document_runtime::SurfacePort`. Instantiate verified
bytes with `DocumentRuntime::instantiate` and `Profile::Semantic`, then await
`DocumentProgram::run`. To stop a pending entry, cancel the lease's host-owned
`Cancellation`, close the surface to wake event reads, await the entry and drop the
program. The grant remains the host's to revoke or replace; passing a surface or
matching a UI key does not grant document access. See the repository's semantic
document conformance runner for this public composition path. The Windows CLI kit
owns its own grant and does not expose live grant changes through its static config.

For bounded delegation, call `DocumentGrant::bind` with the owner's principal,
an epoch, rights, a monotonic deadline and a depth from 0 to 32. Keep the
returned `DocumentBranch` in trusted host code. Its `delegate` method can name
a new principal. Each child retains the document and epoch, takes a subset of
the rights, expires no later and has strictly less depth. Writes require read
access because the result can include a snapshot.

Call `branch.issue` with the child's principal and epoch and pass only the
lease to the runtime. Clones share the same checks. `branch.revoke()` wakes
pending calls and invalidates descendants while siblings remain usable.
Changing root rights invalidates every existing branch. Revocation serializes
with storage transactions and leaves earlier commits intact. Drop all lease
copies after joining work. The original `DocumentGrant::issue` path remains
available for direct host issuance without delegation or expiry.

[Documentation and examples](https://github.com/isaac10334/loop)

Licensed under MIT OR Apache-2.0.

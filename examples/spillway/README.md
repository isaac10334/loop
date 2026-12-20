# Spillway

Dig through a barrier, advance the water and watch a second view catch up. The owner, not either camera, decides which edits commit. All three seats share 232 units of earth (including spoil) and 168 units of water. Each cell is a resident page. Blue indicates moisture; the renderer does not simulate water.

This is a **local developer trial**. Use a private directory outside the checkout and a CLI built from the same source as this example. Use only reviewed code and test data. It runs on loopback, not a public server. Keep the database, journals, tickets and links private. Never paste a link into a report or share a multi-seat file with a player.

## Start a basin

From the repository root, run `bun install --frozen-lockfile` and `bun run build`. In PowerShell, set `$trial` to an **existing private directory**, and `$cli` to an absolute path to your CLI. Run the commands below in `examples/spillway` in separate terminals with those variables set. Pick fresh file names: the launcher does not overwrite invitations.

```powershell
bun owner.ts "$trial/world.sqlite" "$trial/seats.json" 0
```

The owner prints only its endpoint, world ID and generation. It stays in the foreground for up to one hour. Issue a single-seat link and open it privately within two minutes, in a browser profile with sync off:

```powershell
bun invite.ts "$trial/seats.json" quay "$trial/editor.txt"
bun invite.ts "$trial/seats.json" watch "$trial/observer.txt"
```

Open each link in a separate tab. The invitation is in a one-use fragment; the page removes it before joining. The owner gives each seat a private 15-minute session. Type `renew quay` into the **owner terminal** to replace a seat. Use the numbered file it creates (for example, `seats.json.1`) in place of `seats.json`. `revoke quay` disconnects it without replacement. The same commands work for `watch` and `bank`. File modes are not a Windows ACL: use a directory accessible only to your account.

Try **Dig tile 27**, then **Run water** several times. Focus the field and press arrow keys to select, Enter to apply, or use a pointer and release over a tile. The observer can change local controls and compare a private edit but cannot send it. With WebGPU unavailable or lost the browser switches to a top-down 2D map. It has different picking and no orbit or material controls.

## Attach the native player

Use a Windows machine with Vulkan, Rust and the `wasm32-wasip2` target. The generated starter dependencies must be cached before offline execution. Prepare the project **before** issuing a fresh bank ticket.

```powershell
bun prepare.ts $cli "$trial/native"
# Review the generated manifest, WIT, guest source and build tools before approval.
Push-Location "$trial/native/world"
try {
  & $cli run . --headless --offline --approve-tools --scope trial --trace empty.json --json
  if ($LASTEXITCODE) { throw 'Offline build or approval failed' }
} finally { Pop-Location }
# Type `renew bank` in the owner terminal now. Use the serial it prints.
$serial = 1 # replace if another renewal happened first
bun run-native.ts "$trial/seats.json.$serial" $cli "$trial/native/world" bank
```

Click the native viewport or press Enter to capture input. Escape releases it. W/S selects the previous/next slot. A/D orbits; arrows up/down zoom. E digs, R fills and Space advances water. Close the window to exit. The supervisor, not the guest, owns the seat and checks the payload and mesh digests at presentation. It polls every 100 ms and may skip intermediate renders. It allows one outstanding intent; wait for the next snapshot before editing again. The JSON records report CPU presentation work, not scanout. For a repeatable drill start from a new world, replace `bank` with `test`, leave tile 27 untouched in the browser and wait for the native dig before advancing water seven times. The supervisor exits at revision 8 or after 90 seconds. The optional last argument requests a first-frame screenshot.

## Compare, reconnect and recover

- **Private edit:** preview a dig, toggle live/preview, then change the same tile in another editor. The first view cannot send the stale preview. Rebase to compare the new outcome, or discard. A rebase does not grant permission or turn a refusal into a commit.
- **Local appearance:** select Natural, Survey or Clay. Only a reviewed mesh specialization changes; the sky, page generation and simulation stay put. The optional table picker accepts the two finite `surface` rotations, not shader source.
- **Uncertain edit:** keep its recovery code (`world:seat:id:base:requestDigest`). Never send a replacement just because a response is missing. Reopen with a fresh same-seat link. On a different origin or tab, supply the code as the final argument to `invite.ts`. The view stays read-only until the owner confirms the same request, seat, world and resulting revision. If the operation never arrived there is no positive receipt; investigate before deciding whether to issue a new edit. The browser stores recovery metadata in session storage, not credentials.
- **Restart:** run `bun owner.ts "$trial/world.sqlite" inspect`. Supply the reported generation and world to `bun owner.ts "$trial/world.sqlite" "$trial/next.json" <generation> <world>`. A compare-and-swap fences the previous owner even if its endpoint still responds. Obtain fresh links. A missing or unreadable database is not a fresh world; do not pass generation zero. Keep the whole SQLite database and journals together. There is no protection against rolling back the storage volume, no replicated backup and no cross-host failover.

### Coordinated rule changes

Use a reviewed `flow` table exported by a compatible workbench. Preview against the current head without switching owners:

```powershell
bun owner.ts "$trial/world.sqlite" preview "$trial/flow.json" > "$trial/preview.json"
```

Inspect the component label, all 33 entries, checkpoint and both eight-step forecasts. `firstDifference` is zero-based, or −1 for no observed change. The original rule allows a drop of at least one unit. The second requires two. Both use the same old-head neighbor order and clamp differences to 32. A table is data, not proof of who built it. Verify its source and build receipt separately. No downloaded component runs on the owner.

To switch, append the exact preview file path to the restart command. A changed head or changed forecast requires another review. Joining with incompatible rules fails before consuming the invitation. To roll back, preview `original` instead of a file and restart with that preview. This restores the previous **rule**, not earlier terrain. Cold replay uses the rule active for each logged edit. The owner bounds the log to 4,096 edits and 64 transitions. At capacity retain the database for inspection and start a separate trial; there is no automatic truncation.

Optional interaction controls are trusted application code with full page privileges. Leave `SPILLWAY_INSPECTOR` and `SPILLWAY_INSPECTOR_SHA256` unset for the baseline. To attach a separately reviewed, self-contained browser bundle, set them to its path and independently checked lowercase SHA-256 before starting the owner. The owner refuses unpinned or oversized bundles. An untrusted bundle is unsafe even if hashed. Control bindings can only propose edits through the same seat and revision checks.

## Check the bounds

For an automated installed check after the offline build, run `bun verify.ts $cli "$trial/native/world" "$trial/drill"`. Use a fresh directory name and leave the keyboard alone during the native window. It starts a separate loopback owner, injects E into the native guest, checks a 64-byte edit, rejects observer and stale writes, drops a reply after a real commit, and verifies the recovered receipt from a replacement owner. The other clients here use the HTTP protocol without a browser. Compare the manual three-seat test above for browser rendering and real keyboard input.

```powershell
bun ../../node_modules/typescript/bin/tsc -p tsconfig.json
bun test .
bun placement.ts $trial
```

The last command uses three fresh SQLite files. It runs the HTTP owner on a dedicated worker thread, on the same event loop as the players and on a dedicated thread with a requested 20 ms delay on each leg. It drops one acknowledgement in each run and checks all 32 resulting digests. No player receives a server capability. The peer case shares the process trust boundary. This is not a trust model for untrusted hosts. `tickUs` measures state validation and simulation, not SQLite commit. Confirmation includes delivery and persistence. `readMs` times a separate observer request. Neither is a display measurement. This is a controlled impairment, not a regional deployment.

Open **Build timeline** to correct and undo one outlier in 100,000 synthetic events. The file picker also accepts up to eight seconds of local CLI `frames.jsonl`. It does not upload the data. A long measured stage can suggest an experiment; it does not by itself explain missed deadlines.

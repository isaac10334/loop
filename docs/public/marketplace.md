# Publish and fork a release

A fork can have **the same bytes and a different release ID**. Try it with a
small Component in a private test project. You'll be able to verify both copies
and see exactly which release the fork came from.

If you just want to try a different screen on the [optical press](https://isaac10334.github.io/loop/playground/?example=press),
stay with the built-in examples. They run locally. Editing a source sketch in
Playground doesn't compile Wasm or publish anything.

## Try a theme or gear without an account

[Preview Orchid](https://isaac10334.github.io/loop/marketplace/?appearance=orchid)
or choose **Appearance** on a Loop Cloud desk that includes the panel. Select a
theme or a pair of gears. The sample changes immediately. Press Escape to leave
without installing. **Inspect pinned recipe** shows the settings and their
SHA-256 digest. The host draws the gears and chooses the colors from bundled
presets. A match checks the recipe, not who wrote it.

1. Expand **Fork a local copy**, name it and choose **Save fork**. Your copy
   keeps the same recipe and records its parent. It stays in this browser.
2. Choose **Install** for the copy. Install a gear too. On the site, open
   [Gears](https://isaac10334.github.io/loop/playground/?example=gears#gears)
   and use the arrow keys to turn the new wheels.
3. Open **Customize appearance** and choose **Revert theme**. The gears stay
   installed. **Revert gear** steps back through gear changes independently.
   **Change history** lists forks, installs and reversions, newest first.

The site and desk keep separate, editable browser records. They don't sync to
an account. Blocked storage prevents saving. If the record is damaged, review
the reset prompt before discarding that host's history and local copies.

### Tune a control

Preview [Resin](https://isaac10334.github.io/loop/marketplace/?appearance=resin)
and drag **Gear angle**. Choose **Crisp**, **Soft** or **Off** to save the
spring feel separately. System reduced motion keeps the finish still.

With any theme, choose **Configure interaction here** below the handle.
The panel explains which rule wins. Change the distance before a drag starts,
the width of the grab area or the step between values. Try the practice copy.
Hold Shift for single units or press Escape to cancel a drag.

**Apply locally** saves the rule for that control in this browser. **Undo**
steps back through up to ten changes. **Reset** clears its history and restores
the defaults. [Source desk](https://isaac10334.github.io/loop/playground/?example=author)
has its own **Text zoom** control. Zoom leaves the draft text unchanged.

## Try the public Loop Cloud alpha

Open [Marketplace](https://isaac10334.github.io/loop/marketplace/), expand
**Provider kits**, then select **Browse Loop Cloud alpha**. No account or token
is needed. Select `kit-workshop` 1.0.0 or 1.1.0 to check the manifest and files
before downloading. The site pins both manifests independently of the Registry.
A download does not install or run the kit.

The [palette workshop](https://github.com/isaac10334/loop/tree/455fe940d2eb7060fa8050a4045bbbfc7b32582e/examples/kit-workshop)
targets Windows x64. Version 1.1.0 changes the Rust and web palettes and keeps
the same Wasm provider. Review the native and JavaScript code before running it.
The public Registry serves only selected downloads. It does not accept uploads,
create private projects or run builds. If a request returns HTTP 429, wait
before trying again. An operator can withdraw a listing, not recall a download.

To check a Component, expand **Curated anonymous releases**, enter
`https://registry.loopkit.duckdns.org:8443` and select **Connect / refresh**.
Choose `spillway-flow` 1.0.0 to compare its source and WebAssembly hashes with
an independent pin. **Save offline snapshot** keeps a copy. Opening that file
checks the saved bytes, not whether the release is still available.

With the [Windows CLI](installation.md), use an explicit origin and a new
output directory. No account, execution or installation of the provider is needed.

```powershell
$registry = 'https://registry.loopkit.duckdns.org:8443'
loop cloud kits --url $registry
loop cloud featured --url $registry --release-id 9afcdbdc0f0b0d3f34f006aaf37e05b1 --out spillway-flow
```

For this [source revision](https://github.com/isaac10334/loop/blob/91a29111e6354e076eddf042f840f562e44fbe6b/examples/workbench/spillway/flow-v1.wat),
`source.txt` has SHA-256 `198dc123fbf7e3c05ea7f349c7d35a9b0145c956ca97360010e47815021eed62` and
`component.wasm` has SHA-256 `3ecef4e906c2f7c50d2589a32ee4912ea9abc920ffd10eee22663470ebcfc5a2`.
Matching hashes verify these files, not the publisher’s identity.

## Connect to a registry

The [Marketplace](https://isaac10334.github.io/loop/marketplace/) can browse a
self-hosted Loop registry. You need a trusted registry origin and, for this
exercise, an existing private project and a temporary organization token with
`read` and `write` scopes. Leave the token blank for public reads. A `read`
token can see the organization's projects; selecting a project doesn't narrow
its authority.

If you're running the registry yourself, the [Windows CLI](installation.md)
can start a local instance. Use an unused data directory, default local storage
and a loopback bind. Stop if this port is already in use:

```powershell
loop cloud serve --bind 127.0.0.1:8787 --data-dir ./loop-cloud-data
```

This starts a server, not an account. On a fresh local server without an
administrator secret, anyone who can reach the loopback endpoint can create an
organization. Use that mode only on an isolated test machine. For a private
pilot, set `LOOP_CLOUD_ADMIN_TOKEN` before startup. See the
[operator guide](../../crates/loop-cloud/README.md#quick-start) for setup.

On an isolated test server, use a trusted HTTP client to send JSON requests to
that origin. Keep the responses private; each includes a secret `token`.

| Request | JSON body | Result |
| --- | --- | --- |
| `POST /api/v1/orgs` | `{"slug":"workshop","display_name":"Workshop"}` | A new organization, a private `default` project and an organization admin token. With open signup disabled, only the operator can supply the required `X-Loop-Admin-Token` header. |
| `POST /api/v1/tokens` | `{"label":"marketplace-test","scopes":["read","write"]}` | Authenticate with the organization admin bearer token. Save the new scoped token and its `token_id` for revocation. |

Use only the scoped token in Marketplace. Never enter either admin secret there.

1. Choose **Self-hosted registry**. Enter the origin, for example
   `http://127.0.0.1:8787`. Use HTTPS away from loopback. Omit paths such as
   `/dashboard` and `/api/v1`, credentials, queries and fragments.
2. Check the page and destination before entering a scoped token. Choose
   **Connect to registry**. An empty registry is a valid result. If you can't
   connect, check that the server is running and that your browser permits the
   connection. Don't work around a refusal by pasting credentials into a URL.
3. For an existing release, inspect the organization, project, visibility,
   version, WIT world and requested capabilities. Record the **registry origin,
   release ID and SHA-256 digest** together. Neither a name nor a digest alone
   identifies the release you reviewed.

## Publish a test Component

Use a non-secret, import-free Component you trust. For a reproducible example,
save the [echo source](https://github.com/isaac10334/loop/blob/v0.2.0/crates/loop-cloud/tests/echo.wat)
as `echo.wat` in a new directory. If you have `wasm-tools`, run:

```powershell
wasm-tools parse echo.wat -o echo.wasm
Get-FileHash .\echo.wasm -Algorithm SHA256
```

The fixture exports `invoke-v1` and returns its input bytes. It doesn't use
storage. We'll declare one request in the release metadata to exercise the
registry's refusal path.

1. Reopen **Connection and publishing**. Under **Write destination**, enter
   the organization and private project slugs (`workshop` and `default` in
   this example). Open **Publish a Wasm release**. Publishing writes a
   persistent record; don't use a production project for this exercise.
2. Enter a new name such as `test-echo`, version `0.1.0`, WIT world `invoke-v1`
   and requested capability `demo:store/read`. Select `echo.wasm`. The browser
   accepts files up to 1 MiB.
3. Review the destination, then choose **Publish to registry**. Compare the
   returned digest with the local SHA-256, ignoring letter case. Fetch and
   verify the bytes from the selected release. A match verifies bytes, not
   authorship, compatibility or permission to run them.

## Read the preview outcome

Choose **Run Sandboxed Preview** without approving the request. Expect `denied`
and zero fuel used. Now approve only `demo:store/read` and run the preview again.
Expect `executed`: the echo returns the Marketplace input `{}`. Approvals reset
after each preview. They satisfy the metadata check; they don't connect a store,
pass credentials to the guest or grant access to real documents.

Read the host's outcome, not just the HTTP status or the guest's message:

| Outcome | Meaning |
| --- | --- |
| `denied` | A requested capability wasn't approved. No guest code ran. |
| `executed` | The import-free `invoke-v1` call completed. Fuel measures guest work, not compilation time. |
| `inspection_only` | The registry checked the Wasm header and requests. It didn't establish ABI compatibility or run the guest. |
| `failed` | Execution didn't complete successfully. Inspect the failure before retrying. |

If the page can't show the complete request list, don't approve a partial view.
Ask the publisher for a reviewable release. A receipt hash alone doesn't attest
to the selected release or its grants.

## Fork and verify lineage

With the original selected, check the write destination again and choose
**Fork to registry**. A private release requires a private destination. Look
for a new release ID, the original digest and a parent reference to the exact
release you selected. Review requests again for the fork. If you see the same
bytes at a different origin, treat it as a separate trust decision.

Disconnect when finished. Have the administrator revoke the temporary token
with `DELETE /api/v1/tokens/{token_id}` using its saved ID. Disconnecting the
browser doesn't invalidate it on the server. Reconnecting or
restarting the registry with the same data directory should leave both records
available to authorized readers. Playground rollback can't undo a publish or
fork. If a response is lost, check the destination before submitting again.

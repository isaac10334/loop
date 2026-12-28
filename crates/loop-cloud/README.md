# `loop-cloud`

Managed and self-hostable **Loop Cloud v1** platform:

- **Single-writer registry**: SQLite and local CAS by default, or PostgreSQL and signed S3-compatible object storage together. Both verify SHA-256. See the [managed storage proof and recovery guide](../../deploy/README.md). No managed build workers, webhooks or replicas.
- **Tenant Isolation**: org/project accounts, SHA-256-hashed scoped API tokens, strict per-tenant authorization *even for known digests*, and HMAC-SHA256-verified GitHub App webhook ingress.
- **Meta-Graph Truth Ledger & Export/Import**: appends JSON truth events on publish/fork and supports full portable `export` / `import` bundles between independent Loop Cloud instances.
- **Local artifact jobs**: the [SQLite worker](#retry-an-artifact-job) checks submitted bytes and publishes a release. It does not compile source or execute the artifact. Sandbox preview is a separate request.
- **Embedded Loop UI Web Dashboard**: served at `/` and `/dashboard`, built with `@loop-kit/host`, `@loop-kit/ui`, and `@loop-kit/host-browser`.

## Quick Start

```bash
loop cloud serve --bind 127.0.0.1:8787 --data-dir ./loop-cloud-data
```

On a literal loopback bind with no administrator secret, `POST /api/v1/orgs` allows local bootstrap. For a private pilot set a nonempty `LOOP_CLOUD_ADMIN_TOKEN` before starting the server. Only the operator should supply `X-Loop-Admin-Token` to create an organization. Give each client its own scoped bearer token instead. A non-loopback bind disables anonymous signup even without a secret. Terminate TLS before exposing HTTP outside the machine.

## Try a release in the Marketplace

Open the locally built site with `bun run site`. In the Marketplace, enter the registry origin and a temporary `read` token. Use `read` plus `write` to publish a small test Component or fork a release into your project. Do not enter an operator secret. The browser accepts HTTPS or HTTP loopback, keeps the token in memory and refuses redirects. Trust both the page and the registry before connecting.

Live entries start with no grants. Review each request before previewing. Refresh, disconnect and reconnect clear approvals. `executed` means the import-free `invoke-v1` export completed. `inspection_only` checks only the Wasm header and the grant list, not ABI compatibility or validity. `denied` and `failed` never indicate success, even on HTTP 200. Fuel counts guest instructions, not compilation time. Preview grants do not provision service providers. Use **Fetch and verify bytes** to check the artifact digest independently. Playground rollback is local and never deletes registry records.

For the isolated browser check, build the CLI and site (`bun run docs:build`). Set `LOOP_TEST_BINARY` to the absolute CLI path, `PLAYWRIGHT_MODULE` to a Playwright ESM module URL and `CHROME_PATH` to Chrome. With `wasm-tools` on PATH, run `node site/workbench/browser-check.mjs` from the repository root. It starts its own loopback services, publishes a synthetic echo Component, restarts the registry and checks the original and its fork. Only malformed-response and oversized-catalog controls intercept network replies. Pages contain up to 30 releases. Review actions are unavailable for more than 64 grants, duplicate or whitespace-containing grant IDs, blank or control-containing labels, labels over 256 characters, or a complete review that cannot fit in a 64 KiB frame. Leaving the page disconnects the client. A preview output hash alone does not attest to the release or its grants.

## Read a curated release without a token

Open **Curated anonymous releases** in the Marketplace and enter the operator's origin. Or run `loop cloud featured --url http://127.0.0.1:8787`. To save one entry, repeat with `--release-id ID --out NEW_DIRECTORY`. Use a trusted parent directory. `receipt.json` is written last, after `source.txt` and `component.wasm`. If a write fails, use a fresh directory. No login, execution or installation into your workspace occurs.

The two clients compare the selected release metadata and verify both hashes. This checks consistency with that origin, not authorship or reproducibility. An operator can withdraw a selection without removing a public release or recalling downloaded bytes. Refresh to check availability. A failed refresh is not an offline catalog. There is no default public endpoint. For a separate reader without the management API, see the [read-only Registry process](../../deploy/README.md#read-only-registry-process).

For a separate managed publisher and reader, [stage a reviewed public selection](../../deploy/README.md#stage-a-reviewed-public-selection). Use independently cleared inputs, never a private release or its credentials.

## Distribute a reviewed kit on loopback

Use a private test directory with a new catalog containing `{"schema":1,"entries":[],"kits":[]}`. Set `LOOP_CLOUD_FEATURED_FILE` to its absolute path and `LOOP_CLOUD_ADMIN_TOKEN` to a temporary operator secret. Start `loop cloud serve --bind 127.0.0.1:8787 --data-dir NEW_DIRECTORY` with local storage. Never expose this management listener to the internet.

1. [Pack the kit](../../docs/public/cli.md#distribute-a-component-without-an-installer). An operator sends the raw package (at most 2 MiB over HTTP) to `POST /api/v1/kits/{packageSha256}` with `X-Loop-Admin-Token`. The server verifies the contents, stores and reads back the exact bytes, then returns an entry. Upload alone does not publish it.
2. Review the entry, all files, rights and origin before replacing the catalog atomically with the entry in `kits` (at most 16). This is an operator publication, not a tenant release. The catalog and package objects need separate backup; organization export excludes them.
3. Open **Provider kits** in the Marketplace, enter the registry origin and optionally paste a manifest SHA-256 from an independent source. Select a version to check its package, manifest and file hashes. Or run `loop cloud kits --url http://127.0.0.1:8787` to list selected entries.
4. To download with the CLI, add `--manifest-sha256 HEX --out NEW_FILE` or use `--package-sha256 HEX` instead of the manifest pin. You can supply both. Exactly one listing must match all supplied pins before the CLI requests the package. It checks the downloaded bytes against that entry before writing. Keep the independently trusted manifest pin for unpacking. These reads use no credentials and do not run package scripts or activate a kit.

`GET /api/v1/featured-kits` lists operator metadata, not a storage health check. `GET /api/v1/featured-kits/{packageSha256}` rechecks the object and selection. Remove the entry to withdraw future reads; this does not erase the object or recall copies. No publisher signature is implied.

## Recover a compilation

On an [opted-in local registry](../../deploy/README.md#local-compiler-rehearsal), use the workbench's Cloud panel to edit the example, submit and inspect the timeline. Return to the same project after closing the tab. Select the existing job rather than submitting a new one. **Open** verifies the digest, starts an import-free browser Worker and calls it with `AB`. Revoke stops the preview, not the durable job. Use Cancel to stop an unfinished job. The embedded dashboard can inspect and cancel jobs but never runs the result.

`POST /api/v1/compilations` takes `{project,key,source}`. A retry must keep the original key and input. Both `read` and `build` are needed for the complete flow. `GET /api/v1/compilations?project=default` lists jobs. Append `/{id}?after=N` to the collection path for events after sequence N, `/{id}/output` for committed bytes or `/{id}/cancel` for cancellation (POST). Output is not a registry release. The original credential must remain authorized for completion. Polling and collection reconcile expired jobs; no independent timer or failover service is implied.

## Retry an artifact job

On SQLite, `POST /api/v1/builds` accepts a tenant's `org_slug`, `project_slug`, `idempotency_key`, `source_name`, `wit_world` and optional `wasm_base64`. Use a `build` grant, plus `write` to publish supplied bytes. A metadata-only job stays queued without a worker. Cancel it with `POST /api/v1/builds/{id}/cancel`; use a new key to supply bytes. The local worker checks the Wasm header, size, digest and stored bytes, **not** the declared interface or build provenance.

If the connection drops, read `GET /api/v1/builds/{id}` or repeat the identical request. Keep the original input available: recovery runs on resubmission, not startup or a background timer. A retry during a live lease returns the running job. Wait 30 seconds after the last renewal before retrying abandoned work. Changing the project, source, world, capability list, effective limits or bytes under the same key returns 409. Check `job.status`, not just HTTP success or `idempotent_hit`.

Only the current attempt can publish. A worker renews after writing the blob and must still hold its lease after readback. Release, truth event and success commit together. Losing the lease, cancellation or grant revocation before commit can leave unreferenced bytes, not a published result. A different authorized client can retry the same input after expiry. For a permanent stop, cancel the job. Use a reliable system clock and local filesystem. Do not share SQLite across machines.

To reproduce [worker recovery](https://github.com/isaac10334/loop/issues/67), run `cargo test --locked -p loop-cloud` and `python deploy/test-build-leases.py path/to/loop` from the repository root with Python 3.11+ and a built CLI. The script starts two loopback services on one disposable store, interrupts verification with a corrupt blob, repairs it and waits for real expiry. It never changes the database or clock directly. This test does not enable managed builds or replicas.

For the rollback check, the script stops both services and copies the whole data directory. A restore with corrupt bytes must reject the download even though the job still reports success. The intact copy must return the original private bytes and release, deny another tenant, and omit a build submitted after the snapshot. This checks local rollback with the same binary, not a schema downgrade or managed recovery.

## Catalog identity and recovery

`digest` identifies artifact bytes. Each publish or fork creates a separate `release_id`. Pin the `release_id` query parameter on `GET /api/v1/components/{digest}`, `POST /api/v1/components/{digest}/fork` and `POST /api/v1/preview` to select the reviewed record. Digest-only reads prefer the caller's first release, then the first public one. Forks require a pin when several releases are visible (`loop cloud fork <digest> --release-id <id> --org <slug>`). When publishing changed bytes, name the parent with both `forked_from_digest` and `forked_from_release_id`. Private forks stay private. A read grant spans the organization's projects; there are no per-project tokens.

### Pin a private release

1. Use the [workspace planner](../loop-core/src/meta_graph.rs) to select a Git snapshot and its contracts. Keep the full revision, source and WIT hashes, view digest and license decision with the reviewed build. Send only metadata the destination may see: `wit_source` and `provenance` are visible with the release. A Git reference grants neither source access nor redistribution rights.
2. On `POST /api/v1/components`, send `expected_project_id` and `expected_visibility: "private"` alongside the slugs and `expected_sha256` of the Component. Supply the same destination checks on `/fork` for the **target** project. A mismatch returns 409 before writing. Older clients that omit the checks still select by slug.
3. Lock the registry origin, `org_id`, `project_id`, `release_id` and `digest`. Check the returned IDs and hash the downloaded bytes. Never substitute a matching name, version or slug. A fork has its own release ID even if every label and byte matches. Moving a lock to another registry requires independent approval of the restore. The metadata store owns releases and edges; the blob store owns bytes. An OCI tag or manifest digest cannot substitute for the raw Component hash.

New truth events record the authenticated publisher's `publisher_token_id` (null for direct database writes), separately from caller-supplied `provenance`. `metadata_sha256` covers WIT text, requested capabilities, visibility, size and those claims. Restore checks them against the event. Older events lack this evidence. Neither an imported token ID nor a claim about a Git origin proves authorship, WIT conformance or a reproducible build. Check the source registry and retain the reviewed event hash separately: anyone able to rewrite the whole bundle can recompute checksums.

Revoking a token denies future authenticated requests with it. It does not withdraw the release, remove public access, delete shared bytes or recall offline copies. Recheck access online; offline use requires a separately permitted cache and a matching pin. Treat a missing or mismatched pin as unavailable. No release deletion or remote cache purge is implied. The [local round-trip test](tests/cloud_integration.rs) exercises a private echo Component and its fork.

### Conflict and withdrawal rules

The [project desk and paired CLI](../../docs/reference/identity-and-distribution.md#publish-and-fork-privately) use `create_only: true` and `require_component: true` on publish and fork. The first checks the exact project ID, name and version inside the release transaction. A collision returns 409, even after withdrawal. Clients that omit it can still append same-label releases. The second validates a binary Component with `wasmparser`; it does not check the claimed WIT world, authenticate provenance or grant imports. Older servers ignore these switches: check `private_releases: true` and the token's `scopes` in `GET /api/v1/orgs` before using the managed desk.

`POST /api/v1/components/{digest}/withdraw?release_id={id}` takes `expected_project_id` in JSON. Only the owning organization's `read` + `withdraw` token (or admin) can withdraw a private release. The `component.withdrawn` event removes that release from ordinary reads and new forks. Existing descendants and other releases with identical bytes remain usable; digest reads require at least one visible release. Export retains the full records, bytes and events. Withdrawal cannot recall earlier downloads.

Stop older processes **before** upgrading. A first withdrawal or import containing one advances the store marker to SQLite 4 or PostgreSQL 3 in the same transaction. Earlier binaries must not read that store. For rollback restore the matching pre-upgrade pair and binary in isolation, then reconcile later writes and withdrawals before admitting clients. Do not reset the marker. Run `python deploy/test-private-releases.py path/to/loop` from the repository root for the disposable SQLite conflict and restore checks.

### Export and restore

`POST /api/v1/export` requires the organization's `export` scope. Keep the resulting snapshot private. It includes project metadata, releases, truth events and bytes, not credentials, build jobs or audit logs. Verify the snapshot's origin separately: a checksum detects corruption, not authorship.

To restore, send `{"bundle": <snapshot>, "issue_admin_token": true}` to `POST /api/v1/import` with the **destination** operator header. Store the new organization's `token` from the response securely. The source token and tenant export grants cannot authorize a restore. Omitting `issue_admin_token` restores data only, without client access to private records. Use an unused organization and project namespace. Restore checks ownership, visibility and content before committing; a failed storage operation can leave unreferenced blobs. Event order and hashes survive, but sequence numbers can change on a nonempty instance. HTTP request limits still apply.

With `loop cloud import`, specify the destination `--url`, its `--admin-token` and `--token-out` pointing to a **new file in a private directory**. The CLI writes and syncs a fresh secret before submitting its SHA-256 in `issue_admin_token: {"sha256":"…"}`. The server stores only the hash. If the reply is lost, keep the file private and try the token against the destination before retrying. A file alone does not prove the restore committed. The older server-generated token option cannot recover a lost response. Saved CLI credentials apply only to their saved registry URL; redirects are refused. Use `--data-only` instead of `--token-out` only if no private client access is needed.

Back up SQLite and the blob directory together before upgrading. The first start migrates existing records; it cannot recover releases overwritten by an older server. Stop the service and restore both backups before rolling back the binary. See the [deployment guide](../../deploy/README.md) for local storage.

## Inspect a release in the embedded dashboard

Open `/dashboard` on the trusted registry. Enter the organization, project (blank for all projects) and a temporary read token. Choose **Connect / Refresh**, then select a row by click or Enter. The release ID identifies the row even when several releases have the same bytes. **Inspect Lineage** follows one pinned parent at a time. A legacy digest alone does not identify a parent. If the parent is in another project, clear the project filter first.

**Review requests** selects approvals for one **Sandbox Preview**. They do not attach credentials or host services. Changing the connection, page or selection, refreshing, or requesting a preview clears approvals. Check the host outcome, not the HTTP status or guest text: denial, failure and header inspection are not execution. Each page lists up to eight releases. The dashboard also blocks preview if it cannot display the complete request, including more than 16 capabilities, whitespace in a capability or a capability longer than 128 characters.

Bearer tokens stay in memory. The dashboard drops its old saved configuration. After local bootstrap, reveal and save the new admin token securely before leaving. A reload disconnects the session. Job listings require a read token whose organization matches the filter. Selecting a project narrows the display, not the token's authority. Export always covers the authorized organization, not just the selected project.

To rebuild from the repository root, run `bun run build`, then `bun crates/loop-cloud/dashboard/build.ts` before building `loop-cli`. The executable embeds the generated HTML. Use the Marketplace browser prerequisites above and run `node crates/loop-cloud/dashboard/browser-check.mjs` against that binary. The test creates two disposable loopback registries, restores the exact downloaded bytes on the second one without exposing its operator secret to Chrome, and records masked screenshots in a new `DASHBOARD_EVIDENCE` directory. It intercepts responses only to check a swapped preview identity and legacy lineage. To roll back the dashboard, revert the source and generated HTML together and rebuild. No storage migration is involved.

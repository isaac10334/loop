# `loop-cloud`

Managed and self-hostable **Loop Cloud v1** platform:

- **Single-writer registry**: SQLite and local CAS by default, or PostgreSQL and signed S3-compatible object storage together. Both verify SHA-256. See the [managed storage proof and recovery guide](../../deploy/README.md). No managed build workers, webhooks or replicas.
- **Tenant Isolation**: org/project accounts, SHA-256-hashed scoped API tokens, strict per-tenant authorization *even for known digests*, and HMAC-SHA256-verified GitHub App webhook ingress.
- **Meta-Graph Truth Ledger & Export/Import**: appends `loop-core::meta_graph::TruthEvent` records on publish/fork and supports full portable `export` / `import` bundles between independent Loop Cloud instances.
- **Bounded Cloud Build & Sandbox Preview Executor**: durable idempotent job ledger with lease generation, cancellation, and crash recovery, plus sandboxed Wasm Component preview via `loop-host` with fuel/memory/byte budgets and zero ambient credentials.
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

## Catalog identity and recovery

`digest` identifies artifact bytes. Each publish or fork creates a separate `release_id`. Pin the `release_id` query parameter on `GET /api/v1/components/{digest}`, `POST /api/v1/components/{digest}/fork` and `POST /api/v1/preview` to select the reviewed record. Digest-only reads prefer the caller's first release, then the first public one. Forks require a pin when several releases are visible (`loop cloud fork <digest> --release-id <id> --org <slug>`). When publishing changed bytes, name the parent with both `forked_from_digest` and `forked_from_release_id`. Private forks stay private. A read grant spans the organization's projects; there are no per-project tokens.

`POST /api/v1/export` requires the organization's `export` scope. Keep the resulting snapshot private. It includes project metadata, releases, truth events and bytes, not credentials, build jobs or audit logs. Verify the snapshot's origin separately: a checksum detects corruption, not authorship.

To restore, send `{"bundle": <snapshot>, "issue_admin_token": true}` to `POST /api/v1/import` with the **destination** operator header. Store the new organization's `token` from the response securely. The source token and tenant export grants cannot authorize a restore. Omitting `issue_admin_token` restores data only, without client access to private records. Use an unused organization and project namespace. Restore checks ownership, visibility and content before committing; a failed storage operation can leave unreferenced blobs. Event order and hashes survive, but sequence numbers can change on a nonempty instance. HTTP request limits still apply.

With `loop cloud import`, specify the destination `--url`, its `--admin-token` and `--token-out` pointing to a **new file in a private directory**. The CLI writes and syncs a fresh secret before submitting its SHA-256 in `issue_admin_token: {"sha256":"…"}`. The server stores only the hash. If the reply is lost, keep the file private and try the token against the destination before retrying. A file alone does not prove the restore committed. The older server-generated token option cannot recover a lost response. Saved CLI credentials apply only to their saved registry URL; redirects are refused. Use `--data-only` instead of `--token-out` only if no private client access is needed.

Back up SQLite and the blob directory together before upgrading. The first start migrates existing records; it cannot recover releases overwritten by an older server. Stop the service and restore both backups before rolling back the binary. See the [deployment guide](../../deploy/README.md) for local storage.

## Inspect a release in the embedded dashboard

Open `/dashboard` on the trusted registry. Enter the organization, project (blank for all projects) and a temporary read token. Choose **Connect / Refresh**, then select a row by click or Enter. The release ID identifies the row even when several releases have the same bytes. **Inspect Lineage** follows one pinned parent at a time. A legacy digest alone does not identify a parent. If the parent is in another project, clear the project filter first.

**Review requests** selects approvals for one **Sandbox Preview**. They do not attach credentials or host services. Changing the connection, page or selection, refreshing, or requesting a preview clears approvals. Check the host outcome, not the HTTP status or guest text: denial, failure and header inspection are not execution. Each page lists up to eight releases. The dashboard also blocks preview if it cannot display the complete request, including more than 16 capabilities, whitespace in a capability or a capability longer than 128 characters.

Bearer tokens stay in memory. The dashboard drops its old saved configuration. After local bootstrap, reveal and save the new admin token securely before leaving. A reload disconnects the session. Job listings require a read token whose organization matches the filter. Selecting a project narrows the display, not the token's authority. Export always covers the authorized organization, not just the selected project.

To rebuild from the repository root, run `bun run build`, then `bun crates/loop-cloud/dashboard/build.ts` before building `loop-cli`. The executable embeds the generated HTML. Use the Marketplace browser prerequisites above and run `node crates/loop-cloud/dashboard/browser-check.mjs` against that binary. The test creates two disposable loopback registries, restores the exact downloaded bytes on the second one without exposing its operator secret to Chrome, and records masked screenshots in a new `DASHBOARD_EVIDENCE` directory. It intercepts responses only to check a swapped preview identity and legacy lineage. To roll back the dashboard, revert the source and generated HTML together and rebuild. No storage migration is involved.

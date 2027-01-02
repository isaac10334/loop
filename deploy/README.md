# Run and recover a Loop registry

Run **one API process**. Choose either SQLite with a local content-addressed store (CAS), or PostgreSQL with private S3-compatible storage. Do not mix them. A startup error is preferable to a new, empty registry: never remove the remote settings as a recovery step.

## Single machine

Set a private `LOOP_CLOUD_ADMIN_TOKEN` in the process environment. Use the same secret again after restart. The HTTP listener defaults to loopback; terminate TLS before accepting remote connections.

```sh
loop cloud serve --bind 127.0.0.1:8787 --data-dir ./registry \
  --db-url sqlite://./registry/cloud.sqlite --blob-store local://./registry/blobs
curl -fsS http://127.0.0.1:8787/healthz
```

Omitting both URLs uses the same layout under `--data-dir`. The Compose example publishes only to `127.0.0.1:8787` and persists the directory in the project's `loop-cloud-data` volume:

```sh
docker compose -f deploy/docker-compose.yml up -d --build
```

Stop the writer before copying the **entire** data directory or volume, including SQLite sidecars and blobs. Restore into an empty directory or volume with the same ownership. Check a known private release and its bytes before reopening access. The [Fly example](fly.toml) also uses local state and needs one machine and its original volume; it is not a managed deployment.

Before upgrading SQLite, stop **all** older processes. Schema v3 fences unfinished legacy jobs as failed with unknown outcomes; inspect the catalog before deciding whether to use a new key. Restore the matching backup to roll back. See [retry an artifact job](../crates/loop-cloud/README.md#retry-an-artifact-job) for the recovery procedure and the two-process [worker safety proof](https://github.com/isaac10334/loop/issues/67). The test does not qualify production replicas.

## Remote registry

Use a dedicated database with schema creation rights in `public`, a direct PostgreSQL connection (not transaction pooling), and an existing private bucket. Grant list on the selected prefix and get/put on its objects. Use an independent secret manager to inject the database URL, operator token and **both** S3 keys. Do not put secrets on command lines, in source, in build logs or in browser settings.

| Process setting | Required value |
| --- | --- |
| `LOOP_CLOUD_DB_URL` | `postgresql://USER:PASSWORD@HOST:5432/DATABASE` with URL-encoded credentials |
| `LOOP_CLOUD_BLOB_STORE` | `s3://bucket/optional-prefix` (no endpoint query) |
| `LOOP_CLOUD_S3_ENDPOINT` | HTTPS origin for path-style S3 requests, no path or credentials |
| `LOOP_CLOUD_S3_REGION` | Signing region, e.g. `us-east-1` |
| `LOOP_CLOUD_S3_ACCESS_KEY_ID`, `LOOP_CLOUD_S3_SECRET_ACCESS_KEY` | Dedicated access key pair; no ambient profile lookup |
| `LOOP_CLOUD_ADMIN_TOKEN` | Destination-specific secret for `X-Loop-Admin-Token`, not a tenant bearer token |

Outside literal loopback, both connections require TLS and trusted certificates. After injection, run `loop cloud serve`. The old `--profile managed` example could advertise remote storage while writing locally; it has been removed. The [Terraform example](terraform/main.tf) is only a bucket and partial environment template. Its state contains the database URL. Neither a provider deployment nor a production failover has been qualified.

The process holds a PostgreSQL session lock and migrates the schema transactionally. The database records the S3 origin, bucket and prefix. Populated databases without this binding are refused; migrate their data via verified export/import, not a guessed bucket. Starting against a different namespace fails. Losing the database session requires a restart, not a transparent reconnect. Managed build and webhook operations are disabled. A second API instance is not a standby.

`GET /healthz` must return HTTP 200 with `storage.db=postgres` and `storage.blobs=s3-cas`. It checks SQL connectivity and signed object listing, not write rights or every digest. A publication uploads and reads back the object before committing its release and truth event together. Failure can leave an unreferenced object. After an ambiguous timeout, check the catalog before retrying: a second publication means a new release. Do not remove shared objects by release ID.

### Supervised invited desk

Use this single-host profile for a closed WorkOS Staging pilot. It needs a dedicated DNS name, a trusted certificate and a systemd host with `LoadCredential` and `systemd-socket-proxyd`. The optional IPv4 socket accepts **TLS traffic only for the desk**. Never aim it at a Registry listener. Leave it disabled until the checks below pass. Do not share this host with untrusted workloads.

Build from the same reviewed revision with locked dependencies and the SDK already built. Use a new, private output directory and no service secrets in the build environment:

```sh
cargo build --release --locked -p loop-cloud --bin loop-cloud-serve
bun build --no-env-file tooling/cloud-auth.ts --target=bun --outfile "$out/cloud-auth.js"
bun build --no-env-file tooling/cloud-auth/browser.ts --target=browser --outfile "$out/browser.js"
cp tooling/cloud-auth/browser.css tooling/cloud-auth/retry.css target/release/loop-cloud-serve "$out/"
```

1. Verify the artifact digests. Install these five files and the reviewed Linux `bun` executable under `/opt/loop-desk`, root-owned and read-only to services. Check that Bun supports `--no-env-file`. Install the [units](desk/) in `/etc/systemd/system` (0644), run `systemd-analyze verify /etc/systemd/system/loop-desk*` and reload systemd. No unit provisions storage or obtains certificates.
2. Use a root-only `/etc/loop-desk` directory, files mode 0600. Put only the seven settings in [Remote registry](#remote-registry) in `writer.env` using systemd environment file syntax. Start `loop-desk-writer.service` on `127.0.0.1:8788` against a **fresh** database and private bucket. Do not reuse a reader port or an existing writer's lock, secrets or namespace. Require managed health. For migration, freeze writes and follow [portable recovery](#portable-registry-recovery) before switching clients. Verify a complete authenticated inventory and independent restore before admitting new writes.
3. Supply `chain.pem`, `key.pem` and [desk.json](../docs/reference/identity-and-distribution.md#supervise-a-single-invited-desk). Start `loop-desk.service`. Run `python3 /opt/loop-desk/ready.py desk.example.org` after copying [ready.py](desk/ready.py) there. This checks both local listeners, including the chain and hostname on port 8791. It cannot prove public reachability, sign-in, tenant access or write rights.
4. With explicit approval, enable the two services for boot and enable and start `loop-desk-edge.socket`. Allow only the dedicated HTTPS port 443 in addition to existing administration. Test the exact external URL without a tunnel, confirm management routes are absent, and complete the [invited account and private release checks](../docs/reference/identity-and-distribution.md#supervise-a-single-invited-desk). On certificate renewal replace the protected pair, restart the desk to reload credentials and repeat readiness. A desk restart signs out all clients. A lost PostgreSQL lock needs a writer restart after database recovery; `Restart=on-failure` alone cannot detect an unhealthy process.

For rollback, disable and stop the edge socket **and** stop its service to drain existing connections. Stop the desk before the writer. Preserve the closed SQLite state, binding, matching binaries, PostgreSQL and object versions together. Restore the prior verified set in isolation and reconcile later writes, membership removals and withdrawals before reopening. Never roll an old writer onto a newer schema. Remove the callback when retiring an origin, before relinquishing DNS. Do not discard new data on rollback.

#### Rehearse the desk and writer together

Use a disposable Linux host. Build from a bootstrapped checkout with the CLI worker assets present. Put PostgreSQL 16 server and client tools, SeaweedFS 4.07 (`weed`), Bun, OpenSSL, Python 3.11+ and curl with SigV4 on an absolute trusted PATH. Use an empty private output directory outside the checkout.

```sh
out=$(mktemp -d)
cargo build --locked -p loop-cloud --bin loop-cloud-serve -p loop-cli --bin loop
bun build --no-env-file deploy/desk/recover.ts --target=bun --outfile "$out/recover.js"
bun build --no-env-file tooling/cloud-auth/browser.ts --target=browser --outfile "$out/browser.js"
cp tooling/cloud-auth/browser.css tooling/cloud-auth/retry.css "$out/"
```

Run as an ordinary user in a **new network namespace with only loopback up**. For example, on Linux with unprivileged user namespaces and subordinate IDs available, use an isolated non-root mapping or have the administrator create the namespace and drop privileges before running the test.

```sh
python3 -B deploy/test-desk-recovery.py "$out/recover.js" "$PWD/target/debug"
```

The [drill](test-desk-recovery.py) uses local trust authentication for disposable PostgreSQL inside that namespace. It generates temporary keys, starts one managed writer and runs the [desk](desk/recover.ts) with synthetic identities. It checks anonymous signup denial, an uninvited callback, a removed editor, owner access, unfinished upload bytes, TLS readiness, CLI and desk pins, lineage, event history, foreign tenant denial and the complete single-object prefix. The synthetic login runs in process. The TLS listener refuses login. Test real provider policy and public ingress separately under approval.

1. Close the desk, writer and stores. Copy SQLite, TLS files, PostgreSQL and object data together. Remove the original and recover in an empty directory with the original namespace and separately held binding and grants.
2. Migrate the tenant via portable import to new stores and a new prefix. Rebind the copied desk with a new scoped token. Reject the old credentials. Withdraw the fork, then stop and retain the candidate.
3. Restore the frozen pair again. Reject the candidate grant. Reapply the withdrawal before allowing access. Compare its target and effect while preserving both audit histories. The replacement action has a different actor token and its own event record.

The test removes its temporary stores under `/dev/shm` on exit. After interruption, confirm the namespace processes have stopped before removing only this run's private files and build output. This same-version exercise keeps secrets in memory across phases. It does not test key escrow, encrypted transport of backups, a binary downgrade or recovery from an actual region loss.

#### Recover a paired build through the private writer

Use only the reviewed public [answer job](../examples/paired-build/profile.ts).
With Bun and wasm-tools 1.263.0 already installed, choose a new file in a
private temporary directory. The first approval runs one in-process pairing
and exports its result. No listener or remote peer is involved.

```sh
bun --no-env-file deploy/desk/paired.ts --approve-local-answer "$out/answer.wasm"
```

The peer verifies the 39-byte module and calls `answer` for 42. The producer
wraps the same journal bytes as `example:paired/calculator@1.0.0`, validates
the Component and extracts the module to compare it with the original.
Transfer only the 268-byte Component. Its SHA-256 must be
`bdd1b01f276add8b8c7b04f5143e8dbc3fd60f89068f8cfd3cf1d9a25e1a57ae`.
A matching file alone cannot prove that a fresh job ran.

For the second approval use the disposable Linux prerequisites above with
`unshare`, `ip` and a verified `loop-cloud-serve` in `$bin`. Run as a regular
user with an absolute trusted PATH. The outer namespace brings up only its
own loopback. The inner mapping runs the drill as the original non-root UID.

```sh
env -i PATH="$PATH" HOME=/nonexistent unshare -Urn sh -ec '
  ip link set lo up
  exec unshare --map-user="$1" --map-group="$2" python3 -B deploy/test-desk-recovery.py \
    --approve-paired "$3" "$4"
' sh "$(id -u)" "$(id -g)" "$out/answer.wasm" "$bin"
```

The writer creates a private release and fork in fresh PostgreSQL and S3
stores. It checks both pins, lineage, exact bytes and foreign denial after
cold restore, portable import and rollback. Each store rejects the other
store's owner grant. Keep the two success messages as the receipt and remove
the temporary Component after review. This path skips desk login, CLI,
adapter and withdrawal checks. Run the full drill above for those claims.

#### Cost and exit plan for a US host

Design candidate checked 2026-12-30, with no order or deployment. Use one Linux B3-8 in [Vint Hill, Virginia](https://us.ovhcloud.com/public-cloud/regions-availability/) with the units above. Treat this as [one availability zone](https://us.ovhcloud.com/public-cloud/object-storage/classes/). [Standard support](https://us.ovhcloud.com/support-levels/standard/) covers infrastructure incidents. The operator owns application recovery.

| Illustrative hourly items at [OVHcloud US rates](https://us.ovhcloud.com/public-cloud/prices/) | USD before tax |
| --- | ---: |
| B3-8, 50 GB local NVMe and one public IPv4 | 0.0605 + 50 × 0.0001721 + 0.00319 |
| Essential DB1-4 at base capacity and 100 GiB Standard object storage | 0.088 + 100 × 0.00001111 |
| Total at 730 hours | **117.83/month** |

Require a separate approved ceiling including off-host backup, restore overlap, DNS, tax and growth. Set spend alerts and a teardown deadline. Before ordering, reconfirm region stock, quota, rates and [activation charges](https://us.ovhcloud.com/public-cloud/faq/). Require evidence for direct PostgreSQL sessions, schema rights, TLS, path-style signed S3 and conditional creation before trusting provider storage. Keep [durability](https://github.com/isaac10334/loop/issues/66) and [replicas](https://github.com/isaac10334/loop/issues/67) gated.

[Instance snapshots](https://docs.us.ovhcloud.com/en/public-cloud/compute/save-an-instance) exclude remote stores. [Database backups](https://docs.us.ovhcloud.com/en/public-cloud/databases/postgresql-capabilities-limitations) cannot restore the desk or bucket. Keep an independently protected off-region set and test the complete restore before rotation. On retirement, drain as above, verify the final recovery set, remove callbacks, revoke grants and keys, then release DNS. With deletion approval, delete only inventoried resources including instances, database, object versions, disks, snapshots and reserved IPs. Preserve required recovery copies. [Stopping an instance still incurs charges](https://docs.us.ovhcloud.com/en/public-cloud/compute/suspend-or-pause-an-instance). Check current usage and the next invoice.

### Local compiler rehearsal

Use disposable storage only. This is a single registry writer on Windows, not a deployment profile. Keep the CLI, PostgreSQL and S3 on `127.0.0.1`. Give the operator exclusive use of the database and prefix, including permission to delete abandoned attempt objects. Never point the rehearsal at shared stores. The normal managed `/builds` and webhook restrictions still apply.

To test restart and recovery, inject the storage settings above (use explicit ports, `http://127.0.0.1:PORT` for S3 and no database query except optional `?sslmode=disable`). Use trusted absolute paths. [Tool pins](../tooling/cloud-compiler/pins.ts) identify Wasmtime 33.0.0 Windows x64, the parser from jco 1.15.2 and the driver assembled with wasm-tools 1.263.0.

```powershell
wasm-tools parse tooling/cloud-compiler/driver.wat -o $driver
python deploy/test-compiler-workers.py --disposable --cli $cli --bun $bun --wasmtime $wasmtime --parser $parser --driver $driver
```

This starts two WAT workers, kills one after upload, waits for a second generation, checks stale completion and collection, then reopens the registry. It leaves the stores intact. Dispose of the entire test pair afterward. Tested with PostgreSQL and SeaweedFS, not MinIO or a hosted bucket.

For an interactive session, separately inject `LOOP_CLOUD_REHEARSAL_WORKERS` into `loop cloud serve`: a JSON object mapping one or two distinct worker names to independent random 64-character lowercase hex secrets. Give each `bun --no-env-file tooling/cloud-compiler/worker.ts` only its own `LOOP_COMPILER_WORKER`, `LOOP_COMPILER_TOKEN`, `LOOP_COMPILER_URL` (loopback origin) and absolute `LOOP_WAT_WASMTIME`, `LOOP_WAT_PARSER`, `LOOP_WAT_DRIVER`. Do not inherit storage or tenant credentials. Supply `{origin,token,project}` as JSON on stdin to `bun --no-env-file tooling/workbench/serve.ts SESSION 0 --compiler-stdin`. Use a short-lived read/build token. Keep its printed session URL private.

A trusted desktop can replace the second WAT worker. Set `LOOP_CLOUD_LAYOUT_WORKER` to that worker's name on the server and `paired:true` in the workbench input. Run `paired.ts` instead of `worker.ts` with an exclusive prewarmed `LOOP_LAYOUT_ROOT` and pinned `WORKBENCH_ASC`. Only the four [reviewed source and output pairs](../crates/loop-cloud/assets/layout-recipes.json) are admitted. These are native builds of trusted fixtures, **not** a sandbox for arbitrary Rust or TypeScript. After interrupted native work, confirm all compiler descendants have stopped before reusing the root. Approval, rollback and revocation remain local to the selected layout slot.

Database time governs a nine-second renewable lease, a 45-second attempt and a ten-minute job. At most three attempts and four reserved or spent output units per organization; these laboratory limits are not billing. A committed output keeps its private attempt object. Use the operator collector, not manual prefix deletion. To turn off the routes, stop the workers and restart without the opt-in settings. This does not erase data.

### Local curated reads

Independently set `LOOP_CLOUD_FEATURED_FILE` to an absolute operator-owned JSON file on the same loopback storage profile. Start with `{"schema":1,"entries":[]}`. Select at most 16 public releases. Each entry contains `release_id`, `digest`, UTF-8 `source` (up to 64 KiB), `source_sha256`, `target`, `license` and a 40-digit lowercase hex `revision`. The last four fields must also match the release's `provenance`. Use source cleared for public distribution. Source and artifact hashes are lowercase SHA-256. The operator file is limited to 2 MiB; components to 192 KiB. Replace the file atomically to withdraw a selection. The [anonymous clients](../crates/loop-cloud/README.md#read-a-curated-release-without-a-token) use fresh reads only. Omit the setting to disable the route.

### Stage a reviewed public selection

Use [promotion](promote-registry.py) on the **dedicated, unpublished writer host**. This path handles one new Component and zero to sixteen reviewed kits. It does not copy a private release, change visibility, provision storage, activate a menu or switch traffic. The authenticated project publisher and the operator who can deposit kit objects are separate credentials. Neither belongs on the reader.

1. On a fresh managed store, create a public project and issue a `read,write` token in its organization. Independently check the writer process, port, database and bucket. The loopback HTTP connection does not authenticate the server. Keep the writer isolated from untrusted local processes.
2. Review the exact public source, license, target, interface, imports, build and artifact, and every kit file. Use a Component that requires no grants. The publisher asks the writer to validate the Component, not to prove its interface, rights or build. In a private directory put only the approved packages and Component bytes under their lowercase SHA-256 names.
3. Prepare a UTF-8 JSON plan with `schema: 1`, `project_id` (the destination ID), `kits` (the [reader rows](#read-only-registry-process)) and `provider`. The provider object has exactly `org_slug`, `project_slug`, `name`, `version`, `wit_world`, `digest`, `source`, `source_sha256`, `revision`, `target` and `license`. Use the [selection limits](#local-curated-reads). Record the SHA-256 of the plan separately at review time. Do not derive it from a downloaded listing.

```sh
python3 -IB deploy/promote-registry.py plan.json "$REVIEWED_PLAN_SHA256" files
python3 -IB deploy/promote-registry.py plan.json "$REVIEWED_PLAN_SHA256" files \
  --writer-port "$WRITER_PORT" --out new-candidate < "$CREDENTIALS_FILE"
```

The first command checks local inputs without credentials or requests. For the second, supply a protected JSON stream with `publisher` (tenant token). Include `operator` (admin token) only when `kits` is nonempty. The command checks the public destination, uploads the pinned kits, creates the release once and checks its receipt and stored bytes. **This writes public data** even before the reader starts. Errors can leave objects, an empty output directory or a committed release. Keep traffic off, reconcile the exact project, event and stored bytes before retrying, and never change a version just to clear a conflict.

Compare the new `menu.json` and local `receipt.json` with the plan and the writer's release and truth event. Check the destination, new release ID, event sequence, labels and hashes. Keep the receipt private; it is not a signature. Keep its reviewed digest and a copy off the reader. Stop the writer and follow the [reader checks](#read-only-registry-process). From outside the host, use the installed [CLI](../crates/loop-cloud/README.md#read-a-curated-release-without-a-token) and a clean browser. With Bun, Chrome and `playwright-core` already available to Node:

```sh
node scripts/test-registry-browser.cjs "$SITE_ORIGIN" "$REGISTRY_ORIGIN" reviewed-menu.json "$REVIEWED_MENU_SHA256"
```

The probe serves a blank test page at the site origin inside a fresh Chrome context and runs the actual site readers twice. It checks anonymous cross-origin responses, source and byte pins, not the deployed UI. Separately verify withdrawal with uncached HTTP and browser refresh. A browser may hide a denied response when CORS is absent. Test the previous origin and its independently retained artifacts before switching. Do not restore withdrawn selections or present saved downloads as live availability.

### Read-only Registry process

Use `cargo build --locked --release -p loop-cloud --bin loop-registry-read` for the curated reader. It needs neither Bun nor the desktop CLI. The Compose image runs **`loop-cloud-serve`**, the private management service. Never forward a public origin to that image or to `loop cloud serve`.

1. With the private writer, prepare the public releases and [operator selection](#local-curated-reads). Stop the writer. The reader takes the same exclusive PostgreSQL session lock, checks the existing schema marker and bucket namespace, and opens transactions read-only. It never initializes storage. Allow downtime for a restart or catalog publication.
2. Inject the [remote storage settings](#remote-registry) with **separate read credentials**. Use a [restricted PostgreSQL login](#rehearse-reader-permissions) and grant list and get only on a dedicated public-release bucket. Do not pass an operator token, webhook secret, worker settings, `LOOP_CLOUD_BIND` or `LOOP_CLOUD_FEATURED_FILE`.
3. Set `LOOP_REGISTRY_MENU` to the absolute operator file, `LOOP_REGISTRY_BIND` to `127.0.0.1:8788`, and optionally `LOOP_REGISTRY_ORIGIN` to one exact HTTPS origin without a trailing slash. Omit it to reject requests containing `Origin`. CORS is not access control. The service admits anonymous GETs without cookies or authorization headers.
4. Start `loop-registry-read`. Check both catalogs and their selected downloads against the reviewed menu. Require private and withdrawn IDs, `/healthz`, `/dashboard` and writes to fail. Invalid selection data can leave the process running but unable to answer; do not promote on a listening socket alone.

For kits, add a `kits` array beside `entries`. Select at most 16 distinct packages. Retain the reviewed `packageSha256`, `manifestSha256`, `sizeBytes` (1 byte to 2 MiB), `name`, `version`, `target` and `contract` for each. Keep `entries: []` for a kit-only selection. Omitting `kits` means `kits: []`, never permission to serve unreviewed packages.

With BuildKit, build just the reader from the repository root:

```sh
docker build --target registry-reader -f deploy/Dockerfile -t loop-registry-read .
```

The [reader target](Dockerfile) copies only the reader executable into a nonroot runtime. Mount the menu read-only, readable by UID 65532. Supply the settings above at runtime. The proxy must share the reader's network namespace; publishing a container port does not expose its loopback listener. The default target is still the private service.

Before switching traffic, run the [probe](probe-registry.py) with Python 3.11+ from the same network namespace. Use an independently retained, reviewed menu, **not** the file the service is watching. The reader image does not include Python.

```sh
python3 -I -B deploy/probe-registry.py --port 8788 --menu /review/expected.json \
  --menu-sha256 "$REVIEWED_MENU_SHA256"
```

Record the menu SHA-256 at review time and keep it with the release decision, separate from the deployed files. Set `REVIEWED_MENU_SHA256` to those 64 lowercase hex digits. Do not compute it from the current menu during the check. The optional pin covers the exact bytes, including line endings. A mismatch stops the probe before any request. Without the flag, the probe trusts the supplied file.

Require exit 0. The probe requires at least one Component or kit and checks **both** listings, even if one is empty. It checks Component source and artifact hashes, kit order and metadata, package length and hash, the embedded manifest hash, `no-store` and denial of unrelated GETs. It does not verify publisher identity, execute kits or test writes, TLS, a real withdrawn ID or policy isolation. A reader without the kit endpoint fails this probe. For rollback, restore the previous reader, its compatible menu and its matching probe, then repeat verification against the prior pins before restoring traffic.

Terminate TLS at a trusted local proxy. Forward only these GET paths, without query strings:

- `/api/v1/featured` and `/api/v1/featured/{release_id}` (32 lowercase hex digits)
- `/api/v1/featured-kits` and `/api/v1/featured-kits/{packageSha256}` (64 lowercase hex digits)

Limit per-client requests and connection lifetimes. Disable retries and caching. The HTTP/1 listener permits four connections and spaces accepts by 50 ms. The socket and sequential remote storage waits share one 12-second deadline. It bounds waiting, not server-side cancellation. No live origin is implied.

#### Monitor a public kit through the proxy

A healthy local reader does not prove that users can reach it. From a separate host, check a kit approved for public distribution. Use the package SHA-256 from the release review, not a hash fetched from the Registry. Supply only operator-controlled HTTPS origins (lowercase DNS names, no trailing slash, path or credentials). Keep the private menu on the operator host.

```sh
python3 -I -B deploy/probe-registry.py --https-origin "$REGISTRY_ORIGIN" \
  --package-sha256 "$REVIEWED_PACKAGE_SHA256" --site-origin "$MARKETPLACE_ORIGIN"
```

The probe verifies TLS using Python's default trust store. It checks the listing and exact package bytes with two anonymous GETs, without redirects. Both responses must specify `no-store` and allow the exact site origin without credentials. Omit `--site-origin` to check reads without an Origin header. This check does not execute the kit, verify publisher identity or replace the full local probe.

Set an overall timeout in the monitor to cover DNS and both requests. Alert on timeout or nonzero exit. Compare the result with the local probe to distinguish a delivery failure from a reader or storage failure. When withdrawing the monitored kit, switch to another approved pin and separately confirm that the withdrawn URL returns 404.

#### Rehearse reader permissions

Use a **new, disposable PostgreSQL 16 cluster** dedicated to the Registry. The [reader setup](registry-reader.sql) is not an upgrade script. It creates a cluster role, revokes database creation-of-schemas and temporary-table privileges from `PUBLIC` in the selected database, revokes `CREATE` on the `public` schema and enables row security on three tables. Other non-owner roles may lose access. Keep the writer as the table owner. Do not use a shared database or a pool that changes roles.

After writer bootstrap and shutdown, confirm the cluster identity and database independently. In an administrative `psql` session from the repository root, substitute the **expected** database name below. Do not derive it from the connection.

```sql
\set ON_ERROR_STOP on
SET loop.reader_database = 'registry_trial';
\i deploy/registry-reader.sql
```

The transaction refuses a different database name, unknown schema version, existing policies on the affected tables and unexpected inherited access to registry tables. A name check cannot distinguish two servers. The new `loop_reader` role has no login. Arrange authentication separately through the operator's secret manager before enabling login. Restrict database connections to the intended database and host. Do not grant membership in other roles.

At startup the [PostgreSQL guard](../crates/loop-cloud/src/db/pg/reader.sql) checks a direct, restricted login, active row security on `components`, `projects` and `orgs`, and permissions in the `public` schema. It rejects privileged roles, memberships, unexpected readable columns and write privileges on registry tables. It does not audit policy predicates, routines, other schemas or bucket credentials. Recheck these independently and restart after permission changes.

Test with synthetic releases, including a private release sharing public bytes. Connect as the reader, not the owner. `SELECT release_id FROM public.components` must omit the private release. Access to `public.api_tokens`, `public.audit_events`, `public.truth_events`, project descriptions and writes must fail with insufficient privilege (`42501`). The service sets its own search path to `public`; views in a separate schema won't replace these tables. Probe the real HTTP routes as described above.

**The menu is not a storage boundary.** The database role can see the selected columns of all public releases, not just listed ones. Object-store credentials can read every allowed object without asking PostgreSQL. Keep private bytes out of the reader's bucket. Verify signed list and get, and require put, delete and access to another bucket to fail. Stop the service, revoke both credentials and dispose of the isolated test stores after the rehearsal. Never disable row security to work around a failed probe.

### Portable registry recovery

1. Stop new writes. For each tenant, export with its `export` grant. Protect the bundle: it includes private metadata, event history **and bytes**, not tokens, jobs or audit records. A checksum alone does not establish origin. Verify the source and keep a separate manifest of known release IDs and digests.
2. Start an empty database and empty bucket/prefix with a new operator token. Use the [destination-authorized import](../crates/loop-cloud/README.md#catalog-identity-and-recovery). Save each new tenant token securely. The old credentials must fail. Event order and hashes survive; sequence numbers can change.
3. Restart from another empty local directory. List private releases, compare pinned metadata, download and hash the bytes, verify the expected fork parents and deny a foreign token. Only then switch clients. To roll back, stop the replacement and return to the untouched original pair. Do not point an earlier binary with local fallback at remote URLs.

Managed mode admits eight concurrent requests per router and allows ten seconds to receive a POST body. Project and release lists have a 1,000-record and 8 MiB limit. Narrow catalog queries by organization, project or name. Use a size-checked export for a larger project inventory. Results are rejected, never silently truncated. Portable transfers are limited to 64 unique objects and the 2 MiB JSON import envelope. Remote transfers stop starting new objects after 30 seconds. S3 must support conditional create: a duplicate is verified, not overwritten. For full-instance backups, retain a consistent PostgreSQL backup **and the matching object versions** under a write freeze. Restoring SQL alone does not recover bytes. Test provider-specific recovery separately; it must preserve the recorded namespace. Do not use the portable path for bundles beyond the request limit.

For a cold restore, keep the matching binaries and an authenticated receipt for the encrypted archive outside the source host. Capture the archive digest over an authenticated channel and protect the receipt separately. Verify it **before** decrypting or extracting. Restore into an isolated network with only loopback; the copy may contain working credentials. Never connect it to the original bucket or writer.

Use [verify_restore](registry_inventory.py) with the authenticated tenant export, a fresh export from the restored pair and its complete tenant listing. [Withdrawn private releases](../crates/loop-cloud/README.md#conflict-and-withdrawal-rules) must remain in both exports but not the listing. Use the matching writer: older binaries refuse the new store marker. It compares release IDs and metadata (including fork parents), exact event records and the distinct objects referenced by releases. It does not authenticate the input, enumerate unreferenced bucket keys or allow event renumbering. For portable imports that renumber events, compare ordered hashes and payloads instead. Separately list the physical object keys, hash downloads, check foreign access and damage a disposable copy to confirm rejection. Only rotate after a successful restore. On failure, notify the operator and retain the last verified pair.

### Reproduce the cold-start and restore checks

Use a local Linux Docker engine with amd64 support, Python 3.11+ and a `curl` build with SigV4. From a bootstrapped checkout:

```sh
cargo build --locked -p loop-cli --all-features --bin loop
python deploy/test-managed.py target/debug/loop
```

On Windows pass the path to `loop.exe`. The [test](test-managed.py) creates disposable PostgreSQL 16 and SeaweedFS S3 containers on random loopback ports. It uses synthetic credentials, real signed requests, independent SQL and object reads, an empty-directory restart, tenant denial, corruption, outages and a fresh pair of stores. It does not use an existing bucket, cloud account or a hosted service. Containers have random `loop.proof` labels for identifying an interrupted run.

To qualify MinIO separately, supply the full `sha256:…` image ID of a trusted, locally loaded MinIO server as a second argument. The image must accept `server /data` and support conditional writes. The default SeaweedFS run is not a MinIO pass.

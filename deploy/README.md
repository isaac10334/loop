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

### Portable registry recovery

1. Stop new writes. For each tenant, export with its `export` grant. Protect the bundle: it includes private metadata, event history **and bytes**, not tokens, jobs or audit records. A checksum alone does not establish origin. Verify the source and keep a separate manifest of known release IDs and digests.
2. Start an empty database and empty bucket/prefix with a new operator token. Use the [destination-authorized import](../crates/loop-cloud/README.md#catalog-identity-and-recovery). Save each new tenant token securely. The old credentials must fail. Event order and hashes survive; sequence numbers can change.
3. Restart from another empty local directory. List private releases, compare pinned metadata, download and hash the bytes, verify the expected fork parents and deny a foreign token. Only then switch clients. To roll back, stop the replacement and return to the untouched original pair. Do not point an earlier binary with local fallback at remote URLs.

Managed mode admits eight concurrent requests per router and allows ten seconds to receive a POST body. Project and release lists have a 1,000-record and 8 MiB limit. Narrow catalog queries by organization, project or name. Use a size-checked export for a larger project inventory. Results are rejected, never silently truncated. Portable transfers are limited to 64 unique objects and the 2 MiB JSON import envelope. Remote transfers stop starting new objects after 30 seconds. S3 must support conditional create: a duplicate is verified, not overwritten. For full-instance backups, retain a consistent PostgreSQL backup **and the matching object versions** under a write freeze. Restoring SQL alone does not recover bytes. Test provider-specific recovery separately; it must preserve the recorded namespace. Do not use the portable path for bundles beyond the request limit.

### Reproduce the cold-start and restore checks

Use a local Linux Docker engine with amd64 support, Python 3.11+ and a `curl` build with SigV4. From a bootstrapped checkout:

```sh
cargo build --locked -p loop-cli --all-features --bin loop
python deploy/test-managed.py target/debug/loop
```

On Windows pass the path to `loop.exe`. The [test](test-managed.py) creates disposable PostgreSQL 16 and SeaweedFS S3 containers on random loopback ports. It uses synthetic credentials, real signed requests, independent SQL and object reads, an empty-directory restart, tenant denial, corruption, outages and a fresh pair of stores. It does not use an existing bucket, cloud account or a hosted service. Containers have random `loop.proof` labels for identifying an interrupted run.

To qualify MinIO separately, supply the full `sha256:…` image ID of a trusted, locally loaded MinIO server as a second argument. The image must accept `server /data` and support conditional writes. The default SeaweedFS run is not a MinIO pass.

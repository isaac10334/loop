# Loop Cloud Deployment Guide

Self-host Loop Cloud in under 60 seconds using the single `loop` binary, Docker Compose, Fly.io, or Terraform.

## 1. Quickstart Options

### Single Binary (`loop cloud serve`)

Run directly on Linux/macOS/Windows with zero external dependencies (SQLite + local CAS):

```bash
export LOOP_CLOUD_ADMIN_TOKEN="$(openssl rand -hex 32)"
loop cloud serve
```

Verify health:

```bash
curl -fsS http://127.0.0.1:8787/healthz
```

### Docker Compose (Default: SQLite + Local CAS)

Starts `loop-cloud` on port `8787` with persistent volume `loop-cloud-data:/var/lib/loop-cloud`:

```bash
LOOP_CLOUD_ADMIN_TOKEN="$(openssl rand -hex 32)" \
  docker compose -f deploy/docker-compose.yml up -d --build
```

### Docker Compose (Managed Profile: Postgres + MinIO S3)

Enable `postgres:16-alpine` and `minio/minio` with `--profile managed`:

```bash
LOOP_CLOUD_ADMIN_TOKEN="$(openssl rand -hex 32)" \
LOOP_CLOUD_DB_URL="postgres://loop:loop@postgres:5432/loop_cloud" \
LOOP_CLOUD_BLOB_STORE="s3://loop-cloud?endpoint=http://minio:9000" \
  docker compose -f deploy/docker-compose.yml --profile managed up -d --build
```

### Fly.io (Single-Binary + Persistent Volume)

From the repository root:

```bash
fly launch --no-deploy --copy-config --config deploy/fly.toml
fly volumes create loop_cloud_data --size 10 --region ord
fly secrets set LOOP_CLOUD_ADMIN_TOKEN="$(openssl rand -hex 32)"
fly deploy -c deploy/fly.toml
```

### Terraform (S3 CAS + Container Env)

From `deploy/terraform/`:

```bash
terraform init
terraform apply \
  -var="s3_bucket=my-org-loop-cloud-blobs" \
  -var="db_url=postgres://loop:secret@db.example.com:5432/loop_cloud"
```

Inspect the generated `LOOP_CLOUD_BLOB_STORE` and container environment map:

```bash
terraform output -raw loop_cloud_blob_store
terraform output -json container_env
```

## 2. Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `LOOP_CLOUD_BIND` | `0.0.0.0:8787` | HTTP listen address (`host:port`). |
| `LOOP_CLOUD_DATA_DIR` | `/var/lib/loop-cloud` | Base directory for local state and CAS blobs. |
| `LOOP_CLOUD_DB_URL` | `sqlite:///var/lib/loop-cloud/cloud.sqlite` | Database URL (`sqlite:///...` or `postgres://...`). |
| `LOOP_CLOUD_BLOB_STORE` | `local:///var/lib/loop-cloud/blobs` | CAS blob store URL (`local:///...` or `s3://...`). |
| `LOOP_CLOUD_ADMIN_TOKEN` | _(unset)_ | Instance secret for `X-Loop-Admin-Token`. Setting it disables anonymous signup. Never send it as a tenant bearer token. |
| `LOOP_CLOUD_GITHUB_WEBHOOK_SECRET` | _(unset)_ | HMAC secret for verifying incoming GitHub webhooks. |

## 3. Backup, Export, and Import

### SQLite + Local CAS (Single-Binary / Default Compose)

Create a consistent SQLite snapshot and archive the CAS blobs:

```bash
sqlite3 /var/lib/loop-cloud/cloud.sqlite ".backup /tmp/cloud.sqlite.bak"
tar -czf loop-cloud-backup.tar.gz -C /tmp cloud.sqlite.bak -C /var/lib/loop-cloud blobs
```

For Docker Compose (`loop-cloud-data` volume), export and import via a temporary Alpine container:

```bash
# Export volume to ./loop-cloud-backup.tar.gz
docker run --rm -v loop-cloud-data:/data -v "$PWD":/backup alpine \
  tar -czf /backup/loop-cloud-backup.tar.gz -C /data .

# Import ./loop-cloud-backup.tar.gz into a stopped volume
docker compose -f deploy/docker-compose.yml stop loop-cloud
docker run --rm -v loop-cloud-data:/data -v "$PWD":/backup alpine \
  tar -xzf /backup/loop-cloud-backup.tar.gz -C /data
docker compose -f deploy/docker-compose.yml start loop-cloud
```

### Managed Postgres + S3

```bash
# Export Postgres database
pg_dump "$LOOP_CLOUD_DB_URL" --format=custom --file=loop-cloud.dump

# Import Postgres database
pg_restore --clean --if-exists --dbname="$LOOP_CLOUD_DB_URL" loop-cloud.dump
```

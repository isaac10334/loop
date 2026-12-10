# `loop-cloud`

Managed and self-hostable **Loop Cloud v1** platform:

- **Pluggable Metadata DB**: zero-config embedded **SQLite** (single-binary self-hosting) plus reversible **PostgreSQL** schema migrations (`migrations/postgres/`) behind the `MetadataStore` boundary.
- **Pluggable CAS Blob Store**: content-addressed **local filesystem CAS** plus **S3-compatible** adapter (`BlobStore` trait) with server-side SHA-256 verification.
- **Tenant Isolation**: org/project accounts, SHA-256-hashed scoped API tokens, strict per-tenant authorization *even for known digests*, and HMAC-SHA256-verified GitHub App webhook ingress.
- **Meta-Graph Truth Ledger & Export/Import**: appends `loop-core::meta_graph::TruthEvent` records on publish/fork and supports full portable `export` / `import` bundles between independent Loop Cloud instances.
- **Bounded Cloud Build & Sandbox Preview Executor**: durable idempotent job ledger with lease generation, cancellation, and crash recovery, plus sandboxed Wasm Component preview via `loop-host` with fuel/memory/byte budgets and zero ambient credentials.
- **Embedded Loop UI Web Dashboard**: served at `/` and `/dashboard`, built with `@loop-kit/host`, `@loop-kit/ui`, and `@loop-kit/host-browser`.

## Quick Start

```bash
loop cloud serve --bind 127.0.0.1:8787 --data-dir ./loop-cloud-data
```

See [deploy/README.md](../../deploy/README.md) for Docker Compose, Fly.io, and Terraform deployment.

# syntax=docker/dockerfile:1.7

# Multi-stage build for Loop Cloud (`loop cloud serve`).
# Uses rust:1.98-bookworm to match workspace rust-version = "1.98" and rust-toolchain.toml.
FROM rust:1.98-bookworm AS builder

WORKDIR /src

# Copy workspace manifests first to leverage Docker layer caching for dependencies.
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates/loop-captp/Cargo.toml crates/loop-captp/Cargo.toml
COPY crates/loop-cli/Cargo.toml crates/loop-cli/Cargo.toml
COPY crates/loop-core/Cargo.toml crates/loop-core/Cargo.toml
COPY crates/loop-host/Cargo.toml crates/loop-host/Cargo.toml

# Copy workspace sources and build the `loop` binary (`crates/loop-cli` with `loop-cloud` embedded).
COPY crates/ crates/

RUN cargo build --release --locked -p loop-cli --bin loop

# Minimal runtime image.
FROM debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

# Create unprivileged `loop` user and default data directory.
RUN groupadd --system loop \
    && useradd --system --gid loop --home-dir /var/lib/loop-cloud --shell /usr/sbin/nologin loop \
    && mkdir -p /var/lib/loop-cloud/blobs \
    && chown -R loop:loop /var/lib/loop-cloud

COPY --from=builder /src/target/release/loop /usr/local/bin/loop

ENV LOOP_CLOUD_BIND=0.0.0.0:8787 \
    LOOP_CLOUD_DATA_DIR=/var/lib/loop-cloud \
    LOOP_CLOUD_DB_URL=sqlite:///var/lib/loop-cloud/cloud.sqlite \
    LOOP_CLOUD_BLOB_STORE=local:///var/lib/loop-cloud/blobs

USER loop
WORKDIR /var/lib/loop-cloud

VOLUME ["/var/lib/loop-cloud"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["curl", "-fsS", "http://127.0.0.1:8787/healthz"]

ENTRYPOINT ["/usr/local/bin/loop", "cloud", "serve"]

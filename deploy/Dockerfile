# syntax=docker/dockerfile:1.7

# Private service image. Never route public requests to this management API.
# Uses rust:1.98-bookworm to match workspace rust-version = "1.98" and rust-toolchain.toml.
FROM rust:1.98-bookworm AS builder

WORKDIR /src

# The service uses neither CLI host kits nor their generated JavaScript worker.
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates/ crates/
RUN cargo build --release --locked -p loop-cloud --bin loop-cloud-serve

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

COPY --from=builder /src/target/release/loop-cloud-serve /usr/local/bin/loop-cloud-serve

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

ENTRYPOINT ["/usr/local/bin/loop-cloud-serve"]

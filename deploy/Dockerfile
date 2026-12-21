# syntax=docker/dockerfile:1.7

# Share sources, not binaries: BuildKit skips the unselected service build.
FROM rust:1.98-bookworm AS source
WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates/ crates/

FROM source AS reader-builder
RUN cargo build --release --locked -p loop-cloud --bin loop-registry-read

# Opt in with --target registry-reader. The trusted proxy shares its loopback.
FROM gcr.io/distroless/cc-debian12:nonroot AS registry-reader
COPY --from=reader-builder /src/target/release/loop-registry-read /usr/local/bin/loop-registry-read
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/loop-registry-read"]

FROM source AS builder
RUN cargo build --release --locked -p loop-cloud --bin loop-cloud-serve

# Keep private management last (default). Never route public requests here.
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

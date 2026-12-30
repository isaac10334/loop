#!/usr/bin/env bash
set -euo pipefail
LOOP_RUST_SYSROOT=$(rustc --print sysroot)
LOOP_RUST_TARGET=$(rustc -vV | sed -n 's/^host: //p')
LOOP_RUST_VERSION=$(rustc --version | cut -d' ' -f2)
export LOOP_RUST_SYSROOT LOOP_RUST_TARGET LOOP_RUST_VERSION
export LOOP_ROLE="$GITHUB_JOB"
cargo test --locked -p loop-host --lib rust_metadata::tests::actions:: \
  -- --include-ignored --nocapture | tee "$RUNNER_TEMP/probe.log"
grep -F 'test result: ok. 2 passed;' "$RUNNER_TEMP/probe.log"

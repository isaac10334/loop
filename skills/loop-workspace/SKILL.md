---
name: loop-workspace
description: Discover Loop tasks and review a pinned plan before running a trusted workspace check.
---

# Run a workspace task

1. Check `loop --version` and `loop task list --root . --json`. Pick the exact task ID. Never interpret an ID as a shell command.
2. Use `loop task plan inspect --root . --json`. Check the canonical root, provider, requested operations, cost and `unavailable`. A plan grants nothing. Run the read-only binding with `loop task run inspect --root . --expect <digest> --json`.
3. For a Rust TOML app preview, plan `loop task plan dev --json -- --once --offline`. Review the build scripts as same-user code. With authorization, use `loop task run dev --expect <digest> -- --once --offline`. On 0.2.0 use `run` with `--offline --headless` instead. Do not enable config trust to fix missing tools.
4. On `E_TASK_STALE`, compare the changed files and plan again. Do not retry without the digest. A preview is not a complete record of arbitrary host reads. Report the exact command, digest, first failed check and smallest proposed fix.

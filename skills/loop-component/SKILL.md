---
name: loop-component
description: Create, build and check a local Loop Component against its declared WIT world.
---

# Check a Component

Inspect `loop create --help` and `loop build --help` on the selected binary. In a new directory, with permission to create files, run `loop create sample --template component --language rust --yes`. Read the generated manifest, WIT, source and lock before executing build scripts. Keep the package version and imported and exported interface identities intact.

For a prepared Rust cache, run `loop build sample --offline` then `loop run sample --offline --headless`. Record the actual output. A valid Wasm header, interface listing or approval is not a successful invocation. To debug a custom world inspect `loop run --help` for `--wit-input` and check the project profile before supplying a typed call. Do not substitute the app runner for an unsupported world or add imports to make a denial disappear.

## Review and repair a local run

Use the same binary and project throughout. For import-free bytes, run `loop ez app.wasm --mode native --inspect --json`. Check `supported` and the plan. Repeat with the same input and mode, replacing `--inspect` with `--expect DIGEST`. TUI mode requires a semantic frame. After `E_EZ_FRAME` the guest already returned. Review native mode before retrying. Grants cannot add imports to invoke-v1.

For a linked application, run `loop compose app.loop.toml`. Compare pinned files, importer and host bindings with the approved scope. A lookup needs an exact operator-supplied `--lookup NODE:KEY=VALUE`. Never invent a missing grant. For a task named preview, use `loop task plan preview --json -- --headless --approve-plan SHA` with the reviewed profile sha256 and any authorized lookup appended. Check binary, root, arguments and availability. Change `plan preview` to `run preview --expect DIGEST` using the task digest and keeping all options. On drift stop and compare the files before a new review.

To reuse local consent, review `loop profile preview NAME app.loop.toml --headless` with the same bindings. Only with permission repeat as `profile approve` with `--approve APPROVAL` from that preview. Use `loop run --named NAME` without overrides. `loop profile revoke NAME` blocks future replay. Config trust is separate.

Require exit zero, `status: invoked`, `invoked: true` and the expected output or frame response. Inspection, approval and revocation never run the guest. On nonzero exit read diagnostics and repair. A null invoked value means execution could not be established.

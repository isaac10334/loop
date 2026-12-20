---
name: loop-component
description: Create, build and check a local Loop Component against its declared WIT world.
---

# Check a Component

Inspect `loop create --help` and `loop build --help` on the selected binary. In a new directory, with permission to create files, run `loop create sample --template component --language rust --yes`. Read the generated manifest, WIT, source and lock before executing build scripts. Keep the package version and imported and exported interface identities intact.

For a prepared Rust cache, run `loop build sample --offline` then `loop run sample --offline --headless`. Record the actual output. A valid Wasm header, interface listing or approval is not a successful invocation. To debug a custom world inspect `loop run --help` for `--wit-input` and check the project profile before supplying a typed call. Do not substitute the app runner for an unsupported world or add imports to make a denial disappear.

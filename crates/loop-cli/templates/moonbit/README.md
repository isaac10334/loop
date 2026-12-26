# MoonBit Component

Edit the MoonBit file in `component/src`. Loop generates bindings for the
synchronous, import-free world in `component/wit/contract.wit`. It does not
run Moonrepo.

Review `prepare.ps1` and `pins.json` before downloading native tools. On Windows
x64 with PowerShell 7.2+ and tar.exe, prepare a private SDK once. For a cache
prepared elsewhere, set the variable to its absolute path and skip preparation.

```powershell
./prepare.ps1
$env:LOOP_MOONBIT_TOOLS = (Resolve-Path target/tools).Path
loop inspect . --json
loop build . --offline --check-cases
loop oracle target/component.wasm --project . --cases cases.json --json
```

The checked build replaces the output only after the staged guest passes
`cases.json`. The standalone oracle only reads existing bytes. To rebuild and
try one call without the case gate:

```powershell
loop run . --headless --offline --wit-input call.json --json
```

The cache contains trusted native tools and a compiled standard library. Never
use an untrusted cache. On a missing file or pin mismatch, prepare a fresh
cache with `./prepare.ps1 -Cache <new-directory>` and select it explicitly.
Builds check the compiler and generator pins embedded in the CLI, never install
tools, and do not search PATH. Offline is not process isolation. The guest
itself has no imports, filesystem, network or WASI grants.

# Run a Rust application headlessly

Run the same **Save count** action twice, first with a read-only note and then
with write access. You'll see the denial in the application's output without
opening a window. You can then package the same guest with a Windows desktop host.

This is the `loop.toml` desktop starter. For a fixed-step game or a long-running
TypeScript service, use the [quickstart](quickstart.md) instead. Those projects
have different hosts and different meanings of *headless*.

## Prerequisites

Use Windows 11 x64, the [Windows CLI](installation.md), Rust 1.98.0 with the
`wasm32-wasip2` target, MSVC C++ Build Tools and the Windows SDK. The visible
Tao/Wry window also needs WebView2. These commands use PowerShell. You don't need
Bun or a Loop checkout.

Cargo can fetch dependencies on the first run. Review projects before building:
Cargo build scripts run with your user permissions, outside the guest's import
restrictions.

## Create a desktop starter with the installed CLI

Start outside any workspace with `LOOP_HOST_SOURCE`
unset. The CLI includes the template. Choose an unused directory name; `create`
refuses to overwrite a project.

```powershell
loop create hello --template desktop --language rust --yes
Get-Content .\hello\loop.toml
```

Check for `host = "generated"` and `notes = "read-only"`. With CLI v0.3.0,
`host_version` selects the exact `loop-host` 0.3.0 crate when you package the
application. Review `hello/component` before the first build.

### Create a fresh starter from the selected checkout

**Only for host development.** If you created `hello`, skip to
[Run actions and inspect denial](#run-actions-and-inspect-denial). To compile
the desktop host from source instead, use a separate project. From your Loop
checkout after a debug build:

```powershell
$checkout = (Get-Location).Path
$loop = Join-Path $checkout 'target/debug/loop.exe'
$demo = Join-Path $env:TEMP ('loop-native-' + [guid]::NewGuid() + '\hello')
& $loop create $demo --template desktop --language rust --host-source $checkout --yes
```

`--host-source` overrides `LOOP_HOST_SOURCE` for host compilation. Neither
changes the runtime already compiled into the CLI for `run --headless`.
Keep checkout-specific paths out of distributed projects. In the commands below,
use `& $loop` in place of `loop` and `$demo` for the project path. The project
is still named `hello`, so run the packaged check with
`& "$demo\dist\hello\hello.exe" --headless`.

## Run actions and inspect denial

From the parent of `hello`:

```powershell
loop run hello --headless --actions refresh,increment,delayed-increment,read-note,write-note
```

The CLI builds the guest and prints one JSON view per action. Check `count` and
`status` rather than judging the write by the process exit code:

- The count starts at zero, reaches one, then reaches two after the timer.
- `read-note` returns `A small note, scoped to this application.`
- `write-note` reports a denied write. The guest handled the access error and
  returned a view. The read-only policy is working.

Now grant writes to this note for one invocation:

```powershell
loop run hello --headless --actions write-note,read-note --writable
```

Expect `Note saved.` followed by `Saved count: 0`. Why zero? Each invocation
starts a fresh guest and in-memory note. `--writable` changes neither the
manifest nor filesystem permissions. Run the first command again to see the
same denial.

For a repeat run without dependency downloads, add `--offline` to `loop run hello`
after preparing the project's Cargo lockfile, target and cache. Missing inputs
fail the build. Omit `--offline` for a prebuilt `.wasm` file: that route has
no source build and expects a supported application world. For a custom
import-free world, see [the WIT CLI example](cli.md#call-your-own-wit-world-without-host-access).

## Build a desktop directory separately

The desktop build compiles a native host too, so it can take substantially
longer than the guest-only run:

```powershell
loop build hello
.\hello\dist\hello\hello.exe --headless
```

Look for `PASS: relocated bundle guest count=2`. The executable runs its own
count check; it doesn't accept the CLI action list. Keep `hello.exe`,
`component.wasm` and `README.txt` together when moving the directory. Preserve
the previous directory before rebuilding; `build` refuses an existing bundle.

To see the desktop UI, run the executable without `--headless`, or use
`loop run hello`. Test the buttons and window close behavior there. A headless
check tells you nothing about WebView2 input or window cleanup.

## New native kit

`loop create … --kit native` selects a separate, private TypeScript package,
`@loop-kit/host-native`. It needs a reviewed artifact, not a public npm install.
The Windows adapter combines Wasmtime, Tao/Wry and an optional trusted Bun
application through a checked semantic UI bridge. Running the Rust desktop
starter doesn't test that bridge or the async document profile.

Compare the [native kit contract](../../packages/host-native/README.md),
[platform support](support.md) and [compatibility limits](compatibility.md).
For a TypeScript application you can install from public packages, use the
[browser starter](quickstart.md#run-the-installed-browser-starter).

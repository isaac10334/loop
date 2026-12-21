# Run a linked application in your own Rust host

[This executable](src/main.rs) uses `loop-host` directly. Build it with Rust 1.98
from this directory. The [manifest](Cargo.toml) points at the source SDK, with
its own workspace and lock. The Windows build needs a Vulkan driver at runtime.

```powershell
cargo build --locked
$hostExe = '.\target\debug\composed-host.exe'
# Build the warm, normal filter first, following its README.
$app = '..\composed-filter\out\filter.loop.toml'
& $hostExe plan $app
```

`plan` checks the pins and links the Components without running them. Inspect
the selected Components, GPU program and grants independently. Do **not** pipe
the plan digest into a launch. Supply the lowercase profile SHA-256 approved by
your operator and a separate operator-controlled JSON file. No policy is loaded
automatically. The [filter](../composed-filter/README.md) needs
`{"gpu":"app","lookup":{"importer":"palette","entries":{"exposure":17}}}`;
the [volume](../composed-volume/README.md) needs only `{"gpu":"app"}`.

```powershell
$approved = Read-Host 'Independently approved profile SHA-256'
$policy = Read-Host 'Path to your trusted policy JSON'
& $hostExe headless $app $approved $policy
& $hostExe window $app $approved $policy
```

`headless` runs two frames with empty input, captures tightly packed RGBA8 and
reports its digest. `window` runs until closed. `scripted` requests a real
resize and injects one synthetic key and pointer sample. It stops after 180 FIFO
presents, including 30 warmup frames, at a target of 120 Hz. Timings measure host
calls, not scanout. Run the [PowerShell 7 smoke check](smoke.ps1) with a trusted
reference image on the same adapter, or the filter's independent CPU reference:

```powershell
$expected = (Get-FileHash ..\composed-filter\out\warm-normal.rgba -Algorithm SHA256).Hash
.\smoke.ps1 -Binary $hostExe -ProfilePath $app -ApprovedSha256 $approved `
  -Policy $policy -ExpectedRgbaSha256 $expected -Scripted
```

To relocate, copy the executable and each profile with just its pinned sibling
files. Keep policy and approvals outside the application bundle. Run the copied
executable with the new paths. It needs neither the Loop CLI, Cargo, a project
workspace nor a daemon. The executable and policy are trusted host code and data;
this example does not sign or install them.

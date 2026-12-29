#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Cli,
    [Parameter(Mandatory)][string]$Project,
    [Parameter(Mandatory)][string]$Output
)
$ErrorActionPreference = 'Stop'
if (![IO.Path]::IsPathFullyQualified($Cli)) { throw 'Supply an absolute private loop.exe path' }
$Cli = (Get-Item -LiteralPath $Cli).FullName
$Project = (Get-Item -LiteralPath $Project).FullName
if ([IO.Path]::GetFileName($Cli) -ine 'loop.exe' -or !(Test-Path -LiteralPath "$Project\loop.config.ts" -PathType Leaf)) { throw 'Expected loop.exe and prepared starter' }
$Output = (New-Item -ItemType Directory -Path $Output).FullName
$tag = 'w' + [guid]::NewGuid().ToString('N').Substring(0,10)
$instances = "$Project\.loop\instances\desktop"
$processes = [Collections.Generic.List[Diagnostics.Process]]::new()
$runs = [Collections.Generic.List[object]]::new()
$result = [ordered]@{passed=$false; tag=$tag; epochs=@{}; observations=@(); joined=@(); cleanupErrors=@(); markers=@{}}
$common = '. --config loop.config.ts --target desktop --trust-local-config --json'

function Start-CommandLog($Label, $Arguments) {
    $p = Start-Process -FilePath $Cli -WorkingDirectory $Project -WindowStyle Hidden -PassThru -ArgumentList $Arguments -RedirectStandardOutput "$Output\$Label.out" -RedirectStandardError "$Output\$Label.err"
    $processes.Add($p)
    return $p
}
function Wait-CommandLog($Process, $Label) {
    if (!$Process.WaitForExit(45000)) { throw "$Label timed out" }
    $Process.WaitForExit()
    if ($Process.ExitCode -ne 0) { throw "$Label exited $($Process.ExitCode), see $Label.out and $Label.err" }
}
function Start-Instance($Label, $Id, $Profile) {
    $run = @{label=$Label; id=$Id; profile=$Profile; dir="$instances\$Id"; epoch=$null; backend=$null; joined=$false}
    $arguments = if ($Profile) { "run $common --instance $Id --profile $Profile" } else { "restart $Id --root . --target desktop --trust-local-config --json" }
    $run.owner = Start-CommandLog $Label $arguments
    $runs.Add($run)
    return $run
}
function Find-ProviderMarker($Run) {
    # Launches start serially. Associate exactly one new marker with the new owner.
    $new = @(Get-ChildItem -LiteralPath "$Project\.loop" -Filter 'provider-*.log' -File |
        Where-Object { $_.Name -notin $result.markers.Values })
    if ($new.Count -ne 1) { throw "$($Run.label) expected one new provider marker" }
    $Run.marker = $new[0].FullName
    $result.markers[$Run.label] = $new[0].Name
}
function Assert-Disposed($Run) {
    $log = Get-Content -LiteralPath $Run.marker -Raw
    $record = Get-Item -LiteralPath "$($Run.dir)\$($Run.epoch)\launch.json"
    if ($log -cne "active`ndisposing`ndisposed`n" -or (Get-Item -LiteralPath $Run.marker).LastWriteTimeUtc -gt $record.LastWriteTimeUtc) {
        throw "$($Run.label) expected exactly one completed provider disposal before terminal publication"
    }
}
function Read-Record($Run) {
    $record = Get-Content -LiteralPath "$($Run.dir)\$($Run.epoch)\launch.json" -Raw | ConvertFrom-Json
    if ($record.targetId -cne 'desktop' -or $record.instanceId -cne $Run.id -or $record.epoch -cne $Run.epoch -or $record.planId -cne $result.planId) { throw "$($Run.label) launch identity mismatch" }
    return $record
}
function Assert-Active($Run) {
    $record = Read-Record $Run
    $active = Get-Content -LiteralPath "$($Run.dir)\active.lock" -Raw
    if ((Get-Content -LiteralPath $Run.marker -Raw) -cne "active`n") { throw "$($Run.label) lost its provider" }
    if ($Run.owner.HasExited -or $Run.backend.HasExited -or $record.state -cne 'active' -or $active -cne $Run.epoch) { throw "$($Run.label) lost its live epoch" }
    if ($Run.profile) {
        $lease = Get-Content -LiteralPath "$Project\.loop\profiles\$($Run.profile).lock" -Raw | ConvertFrom-Json
        if ($lease.instance -cne $Run.id -or $lease.epoch -cne $Run.epoch) { throw "$($Run.label) lost its lease" }
    }
}
function Wait-Backend($Run) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.Elapsed.TotalSeconds -lt 45) {
        Start-Sleep -Milliseconds 150
        if ($Run.owner.HasExited) { throw "$($Run.label) owner exited during startup ($($Run.owner.ExitCode)), see $($Run.label).out and .err" }
        $epoch = Get-Content -LiteralPath "$($Run.dir)\active.lock" -Raw -ErrorAction SilentlyContinue
        if (!$epoch) { continue }
        if ($epoch -cnotmatch '^[a-z0-9][a-z0-9-]{0,127}$' -or ($Run.epoch -and $Run.epoch -cne $epoch)) { throw 'Invalid or replaced epoch' }
        $Run.epoch = $epoch
        $result.epochs[$Run.label] = $epoch
        if (!(Test-Path -LiteralPath "$($Run.dir)\$epoch\launch.json")) { continue }
        $record = Read-Record $Run
        if ($record.state -eq 'starting') { continue }
        if ($record.state -cne 'active') { throw "$($Run.label) startup $($record.state) $($record.failure)" }
        $matchesFound = @(Get-CimInstance Win32_Process -Filter "Name='loop.exe'" | Where-Object {
            $_.ExecutablePath -ieq $Cli -and $_.CommandLine -cmatch '(?:^|\s)"?native-surface"?(?=\s|$)' -and
            $_.CommandLine -cmatch ('\s"?--instance-id"?\s+"?' + [regex]::Escape($Run.id) + '"?(?=\s|$)') -and
            $_.CommandLine -cmatch ('\s"?--epoch"?\s+"?' + [regex]::Escape($epoch) + '"?(?=\s|$)')
        })
        if ($matchesFound.Count -ne 1) { throw "$($Run.label) expected one matching backend, got $($matchesFound.Count)" }
        $backend = Get-Process -Id $matchesFound[0].ProcessId
        if ($backend.Path -ine $Cli -or $backend.StartTime -lt $Run.owner.StartTime -or [Math]::Abs(($backend.StartTime - $matchesFound[0].CreationDate).TotalMilliseconds) -gt 1) { throw 'Backend identity changed' }
        $Run.backend = $backend
        Find-ProviderMarker $Run
        Assert-Active $Run
        return
    }
    throw "$($Run.label) timed out awaiting active launch"
}
function Confirm-Greeting($Run, [int]$Number, [switch]$InvokeNext) {
    Assert-Active $Run
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.Elapsed.TotalSeconds -lt 20) {
        Start-Sleep -Milliseconds 150
        $Run.backend.Refresh()
        if ($Run.backend.HasExited) { throw "$($Run.label) backend exited" }
        if ($Run.backend.MainWindowTitle -cne "Loop native · $($Run.id)") { continue }
        $hwnd = $Run.backend.MainWindowHandle
        if ($hwnd -eq [IntPtr]::Zero) { continue }
        try {
            $root = [Windows.Automation.AutomationElement]::FromHandle($hwnd)
            if ($root.Current.ProcessId -ne $Run.backend.Id) { throw 'Window owner changed' }
            $items = $root.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)
            $greetings = @($items | ForEach-Object { $_.Current.Name } | Where-Object { $_ -cmatch '^Hello from Loop: [0-9]+$' } | Select-Object -Unique)
            $buttons = @($items | Where-Object { $_.Current.Name -ceq 'Next greeting' -and $_.Current.ControlType -eq [Windows.Automation.ControlType]::Button })
            if ($greetings.Count -ne 1 -or $greetings[0] -cne "Hello from Loop: $Number" -or $buttons.Count -ne 1) { continue }
        } catch [Windows.Automation.ElementNotAvailableException] { continue }
        Assert-Active $Run
        $result.observations += "$($Run.label)=$Number"
        if ($InvokeNext) { $buttons[0].GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke() }
        return
    }
    throw "$($Run.label) UI timeout expecting $Number, saw $greetings with $($buttons.Count) button(s)"
}
function Stop-Instance($Run) {
    $label = 'stop-' + $Run.label
    $stop = Start-CommandLog $label "stop $($Run.id) --root . --target desktop --json"
    Wait-CommandLog $stop $label
    Wait-CommandLog $Run.owner $Run.label
    if (!$Run.backend.WaitForExit(10000)) { throw "$label backend did not exit" }
    Assert-Disposed $Run
    if ((Read-Record $Run).state -cne 'stopped' -or (Test-Path -LiteralPath "$($Run.dir)\active.lock") -or ($Run.profile -and (Test-Path -LiteralPath "$Project\.loop\profiles\$($Run.profile).lock"))) { throw "$label incomplete shutdown" }
    $Run.joined = $true
    $result.joined += $Run.label
}
try {
    Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
    $plan = Get-Content -LiteralPath "$Project\..\native-plan.json" -Raw | ConvertFrom-Json
    $result.planId = $plan.planId
    $provider = "$Project\src\status-provider.ts"
    $valid = [IO.File]::ReadAllText($provider)
    $invalid = $valid.Replace("serviceId: 'main'", "serviceId: 'other'")
    if ($valid -ceq $invalid) { throw 'Expected the main provider in the generated starter' }
    try {
        [IO.File]::WriteAllText($provider, $invalid)
        $bad = Start-Instance mismatch "$tag-mismatch" "$tag-invalid"
        if (!$bad.owner.WaitForExit(45000)) { throw 'Mismatched provider did not terminate' }
        $bad.owner.WaitForExit()
        $failure = (Get-Content -LiteralPath "$Output\mismatch.out","$Output\mismatch.err" -Raw) -join "`n"
        if ($bad.owner.ExitCode -eq 0 -or $failure -cnotmatch '\bE_REGISTRATION_RECEIPT\b' -or
            (Test-Path -LiteralPath "$($bad.dir)\active.lock") -or (Test-Path -LiteralPath "$Project\.loop\profiles\$($bad.profile).lock")) {
            throw 'Expected E_REGISTRATION_RECEIPT with no remaining reservation'
        }
        $epochs = @(Get-ChildItem -LiteralPath $bad.dir -Directory)
        if ($epochs.Count -ne 1) { throw 'Expected one failed provider launch' }
        $bad.epoch = $epochs[0].Name
        $failed = Get-Content -LiteralPath "$($bad.dir)\$($bad.epoch)\launch.json" -Raw | ConvertFrom-Json
        if ($failed.state -cne 'failed' -or $failed.planId -ceq $plan.planId -or $failed.epoch -cne $bad.epoch -or $failed.instanceId -cne $bad.id -or $failed.failure -cne 'status/provider') { throw 'Expected distinct failed plan' }
        Find-ProviderMarker $bad
        Assert-Disposed $bad
        $result.mismatch = 'E_REGISTRATION_RECEIPT'
    } finally {
        [IO.File]::WriteAllText($provider, $valid)
    }
    $a = Start-Instance A "$tag-a" "$tag-pa"
    Wait-Backend $a
    $b = Start-Instance B "$tag-b" "$tag-pb"
    Wait-Backend $b
    if ($a.epoch -ceq $b.epoch -or $a.backend.Id -eq $b.backend.Id) { throw 'Expected independent native instances' }
    Confirm-Greeting $a 1
    Confirm-Greeting $b 1
    Confirm-Greeting $a 1 -InvokeNext
    Confirm-Greeting $a 2
    Confirm-Greeting $b 1
    $c = Start-Instance contender "$tag-c" $a.profile
    if (!$c.owner.WaitForExit(30000)) { throw 'Profile contender timed out' }
    $c.owner.WaitForExit()
    $denial = (Get-Content -LiteralPath "$Output\contender.out","$Output\contender.err" -Raw) -join "`n"
    if ($c.owner.ExitCode -eq 0 -or $denial -cnotmatch '\bE_PROFILE_BUSY\b' -or (Test-Path -LiteralPath "$($c.dir)\active.lock")) { throw 'Expected E_PROFILE_BUSY and released contender reservation' }
    $result.denial = 'E_PROFILE_BUSY'
    Assert-Active $a
    Assert-Active $b
    Stop-Instance $a
    Confirm-Greeting $b 1 -InvokeNext
    Confirm-Greeting $b 2
    $restart = Start-Instance A2 $a.id $null
    Wait-Backend $restart
    if ($restart.epoch -ceq $a.epoch) { throw 'Restart reused A epoch' }
    Confirm-Greeting $restart 1
    Confirm-Greeting $b 2
    Stop-Instance $restart
    Stop-Instance $b
    if (@(Get-CimInstance Win32_Process -Filter "Name='loop.exe'" | Where-Object { $_.ExecutablePath -ieq $Cli }).Count) {
        throw 'Relocated process still running after joins'
    }
    $result.passed = $true
} catch {
    $result.failure = "Line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message)"
} finally {
    foreach ($run in $runs) {
        if ($run.joined -or $run.owner.HasExited) { continue }
        try {
            $active = Get-Content -LiteralPath "$($run.dir)\active.lock" -Raw -ErrorAction SilentlyContinue
            if ($active -and (!$run.epoch -or $active -ceq $run.epoch)) {
                $label = 'cleanup-' + $run.label
                $cleanup = Start-CommandLog $label "stop $($run.id) --root . --target desktop --json"
                Wait-CommandLog $cleanup $label
                Wait-CommandLog $run.owner $run.label
            }
        } catch { $result.cleanupErrors += $_.Exception.Message }
    }
    foreach ($p in @($processes.ToArray()) + @($runs | ForEach-Object { if ($_.backend) { $_.backend } })) {
        try {
            if (!$p.HasExited) {
                $result.cleanupErrors += "Forced owned process tree shutdown $($p.Id)"
                $p.Kill($true)
                if (!$p.WaitForExit(10000)) { throw "Process $($p.Id) did not join" }
            }
        } catch { $result.cleanupErrors += $_.Exception.Message }
        finally { $p.Dispose() }
    }
    if ($result.cleanupErrors.Count) { $result.passed = $false }
    $json = $result | ConvertTo-Json -Depth 4 -Compress
    Set-Content -LiteralPath "$Output\result.json" -Value $json -Encoding utf8NoBOM
    $json
}
if (!$result.passed) { exit 1 }

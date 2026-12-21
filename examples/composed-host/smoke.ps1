# PowerShell 7. Supply both digests independently; never approve the plan here.
param(
    [Parameter(Mandatory)] [string] $Binary,
    [Parameter(Mandatory)] [string] $ProfilePath,
    [Parameter(Mandatory)] [string] $ApprovedSha256,
    [Parameter(Mandatory)] [string] $Policy,
    [Parameter(Mandatory)] [string] $ExpectedRgbaSha256,
    [switch] $Scripted
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Invoke-HostMode([string] $Mode) {
    $params = @($Mode, $ProfilePath)
    if ($Mode -ne 'plan') { $params += @($ApprovedSha256, $Policy) }
    $output = & $Binary @params
    if ($LASTEXITCODE -ne 0) { throw "$Mode failed: $LASTEXITCODE" }
    $result = $output | ConvertFrom-Json
    if ($result.sha256 -cne $ApprovedSha256) { throw "$Mode profile mismatch" }
    return $result
}

$plan = Invoke-HostMode plan
if ($plan.executed -ne $false) { throw 'Expected inspection without execution' }
$headless = Invoke-HostMode headless
if ($headless.componentSha256 -cne $plan.componentSha256 -or
    $headless.report.rgbaSha256 -ne $ExpectedRgbaSha256) {
    throw 'Linked bytes or RGBA digest differ from expected output'
}
$result = @{ headless = $headless }
if ($Scripted) {
    $window = Invoke-HostMode scripted
    $report = $window.report
    if ($window.componentSha256 -cne $plan.componentSha256 -or $report.exit -ne 'frame-limit' -or
        $report.presented -ne 180 -or $report.warmupFrames -ne 30 -or $report.resizes -lt 1 -or
        $report.scriptedInputs -ne 1 -or $report.intervalUs.count -ne 150) {
        throw 'Unexpected scripted presentation result'
    }
    $result.window = $window
}
$result | ConvertTo-Json -Depth 12

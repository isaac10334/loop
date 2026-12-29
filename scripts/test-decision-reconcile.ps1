# Run each decision in a fresh CLI process from a dirty Git checkout.
[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$Binary)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$exe = (Resolve-Path -LiteralPath $Binary).Path
if ($env:GIT_DIR -or $env:GIT_WORK_TREE -or $env:GIT_INDEX_FILE -or $env:GIT_COMMON_DIR) {
    throw 'Run this smoke outside a redirected Git environment.'
}
$stage = Join-Path ([IO.Path]::GetTempPath()) ("loop-reconcile-" + [Guid]::NewGuid().ToString('N'))
$repo = Join-Path $stage 'repo'
$store = Join-Path $stage 'decisions.db'

function Invoke-FixtureGit {
    $result = & git -c "core.hooksPath=$stage/no-hooks" -c core.autocrlf=false @args
    if ($LASTEXITCODE) { throw "Git fixture command failed: $args" }
    $result
}

function Get-GitState {
    Invoke-FixtureGit symbolic-ref HEAD
    Invoke-FixtureGit show-ref --head
    (Get-FileHash -LiteralPath .git/index).Hash
    Invoke-FixtureGit ls-files --others
    foreach ($name in 'left','right') { (Get-FileHash -LiteralPath "provider-$name.wat").Hash }
}

function Invoke-Decision {
    $response = & $exe workspace decisions --store $store @args
    if ($LASTEXITCODE) { throw "Decision failed: $args" }
    $response | ConvertFrom-Json
}

New-Item -ItemType Directory -Path $repo | Out-Null
Push-Location $repo
try {
    Invoke-FixtureGit init --quiet
    $digest = 'sha256:' + ('a' * 64)
    $snapshot = @{ authority = 'local'; policy = $digest; byte_limit = 1024; objects = @{} }
    foreach ($name in 'left','right') {
        Set-Content -LiteralPath "provider-$name.wat" -Value '(module)' -Encoding ascii -NoNewline
        $snapshot.objects[$name] = @{ source = '(module)'; contract = $digest; requires = @{} }
    }
    Invoke-FixtureGit add provider-left.wat provider-right.wat
    Invoke-FixtureGit -c user.name=Fixture -c user.email=fixture@example.invalid commit --quiet --no-gpg-sign -m base
    Set-Content -LiteralPath provider-left.wat -Value '(module) ;; staged' -Encoding ascii
    Invoke-FixtureGit add provider-left.wat
    Set-Content -LiteralPath provider-right.wat -Value '(module) ;; unstaged' -Encoding ascii
    $before = (Get-GitState) -join "`n"

    $initial = $snapshot | ConvertTo-Json -Depth 6 -Compress | & $exe workspace decisions --store $store init
    if ($LASTEXITCODE) { throw 'Decision store initialization failed.' }
    $head = ($initial | ConvertFrom-Json).generation
    $edits = @{ left = '(module (func))'; right = '(module (memory 1))' }
    foreach ($name in 'left','right') {
        $view = Join-Path $stage $name
        $desk = Invoke-Decision materialize --object $name --dest $view
        if ($desk.generation -cne $head) { throw 'Views must share the initial generation.' }
        Set-Content -LiteralPath "$view/provider-$name.wat" -Value $edits[$name] -Encoding ascii -NoNewline
    }
    foreach ($name in 'left','right') {
        $view = Join-Path $stage $name
        $evidence = 'sha256:' + (Get-FileHash -LiteralPath "$view/provider-$name.wat").Hash.ToLowerInvariant()
        $checked = Invoke-Decision review-view --view $view --evidence $evidence
        if ($checked.base -cne $head) { throw 'Review did not bind the current head.' }
        $request = @('accept', '--review', $checked.review, '--request', $name)
        Invoke-Decision @request | Out-Null
        # Discard the reply and reconcile by request ID after process restart.
        $receipt = Invoke-Decision receipt --request $name
        $retry = Invoke-Decision @request
        if ($receipt.status -ne 'accepted' -or $receipt.review -cne $checked.review -or
            ($receipt | ConvertTo-Json -Compress) -cne ($retry | ConvertTo-Json -Compress)) {
            throw 'Retry did not reproduce the original decision.'
        }
        $head = $receipt.generation
    }
    $current = Invoke-Decision show
    if ($current.head -cne $head -or $current.snapshot.objects.left.source -cne $edits.left -or
        $current.snapshot.objects.right.source -cne $edits.right) { throw 'Accepted edits did not survive restart.' }
    if (((Get-GitState) -join "`n") -cne $before) { throw 'Git refs, index or worktree changed.' }
    Write-Host 'PASS: concurrent provider edits, receipt replay across restarts, unchanged Git refs, index and files.'
} finally {
    Pop-Location
    if ((Resolve-Path -LiteralPath $stage).Path -eq $stage) {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}

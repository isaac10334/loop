#Requires -Version 7.3
[CmdletBinding()]
param([switch]$Apply, [ValidateSet('both','npm','crates')][string]$Registry = 'both')
$ErrorActionPreference = 'Stop'
$packages = 'capabilities','host','ui','host-browser','component-polyengine'
$workflows = [ordered]@{'loop-core'='publish-core.yml'; 'loop-host'='publish-host.yml'}
$crates = @($workflows.Keys)
$repo = 'isaac10334/loop'
Write-Host "GitHub Actions: $repo (main). This configures trust only; it never publishes."
Write-Host "npm-publish.yml / npm / direct publish: $packages"
foreach ($name in $crates) { Write-Host "$($workflows[$name]) / crates: $name" }
if (!$Apply) { Write-Host 'Preview only. Run with -Apply in an interactive PowerShell terminal.'; return }

function Connect-Crates {
    $url = 'https://crates.io/settings/tokens/new'
    Write-Host "Create a short-lived token with ONLY Trusted Publishing permission for $crates at $url"
    if ((Read-Host 'Open token page? [y/N]') -eq 'y') { Start-Process $url }
    $token = Read-Host 'Temporary crates.io token (hidden; Enter skips)' -AsSecureString
    try {
        if (!$token.Length) { return }
        $api = 'https://crates.io/api/v1/trusted_publishing/github_configs'
        $request = @{ Authentication='Bearer'; Token=$token; MaximumRedirection=0; UserAgent='loop-publisher-setup (https://github.com/isaac10334/loop)'; TimeoutSec=30 }
        foreach ($name in $crates) {
            $expected = @{crate=$name;repository_owner='isaac10334';repository_name='loop';workflow_filename=$workflows[$name];environment='crates'}
            $result = Invoke-RestMethod @request -Uri "${api}?crate=$name"
            if ($null -eq $result.github_configs -or $result.meta.next_page) { throw 'Unexpected publisher list; inspect on crates.io.' }
            if ($result.github_configs.Count -eq 0) {
                $body = @{github_config=$expected} | ConvertTo-Json -Compress
                $null = Invoke-RestMethod @request -Uri $api -Method Post -ContentType 'application/json' -Body $body
                $result = Invoke-RestMethod @request -Uri "${api}?crate=$name"
            }
            $matched = $false
            foreach ($config in $result.github_configs) {
                $different = @($expected.Keys | Where-Object { $config.$_ -cne $expected[$_] })
                if (!$different.Count) { $matched = $true }
            }
            if (!$matched) { Write-Warning "Review existing trust at https://crates.io/crates/$name/settings (not replaced)"; continue }
            Write-Host "$name verified ($($result.github_configs.Count) GitHub publisher(s))."
        }
    } finally { $token.Dispose(); Write-Host 'Revoke the temporary token now at https://crates.io/settings/tokens' }
}

function Connect-Npm {
    Write-Host 'Use npm browser login and 2FA. No npm token is needed in this prompt.'
    if ((Read-Host 'Set up npm now? [y/N]') -ne 'y') { return }
    $temp = New-TemporaryFile
    $prior = $env:NPM_CONFIG_USERCONFIG
    Push-Location $temp.DirectoryName
    try {
        $env:NPM_CONFIG_USERCONFIG = $temp.FullName
        $registryUrl = '--registry=https://registry.npmjs.org/'
        # Pin a CLI supporting explicit direct-publish permission before signing in.
        # npm exec can strip userconfig from its child. Resolve the pinned CLI
        # before login; never nest npm exec around authenticated commands.
        $bins = @(npm exec --yes --ignore-scripts --package=npm@11.16.0 $registryUrl -- where.exe npm.cmd)
        if ($LASTEXITCODE -or !$bins.Count) { throw 'Cannot locate npm 11.16.0.' }
        $cli = Join-Path (Split-Path (Split-Path $bins[0])) 'npm/bin/npm-cli.js'
        $prefix = @($cli, "--userconfig=$($temp.FullName)", $registryUrl)
        if ((node @prefix --version) -ne '11.16.0' -or $LASTEXITCODE) { throw 'Cannot load npm 11.16.0.' }
        if ((node @prefix config get userconfig) -ne $temp.FullName -or $LASTEXITCODE) { throw 'Unexpected npm config.' }
        node -e 'process.exit(process.stdin.isTTY && process.stdout.isTTY ? 0 : 1)'
        if ($LASTEXITCODE) { throw 'Run directly in an interactive terminal without output redirection for npm 2FA.' }
        node @prefix login --auth-type=web
        if ($LASTEXITCODE) { throw 'npm login failed.' }
        node @prefix whoami
        if ($LASTEXITCODE) { throw 'npm login could not be verified. No publisher changes attempted.' }
        foreach ($base in $packages) {
            $name = "@loop-kit/$base"
            $settings = "https://www.npmjs.com/package/$name/access"
            # npm requires both stdin and stdout to be TTYs for browser OTP.
            # Do not assign, pipe, or redirect any trust command.
            Write-Host "`n$name — expect GitHub $repo, npm-publish.yml, environment npm, permissions: publish"
            node $cli trust list $name $registryUrl "--userconfig=$($temp.FullName)"
            if ($LASTEXITCODE) { Write-Warning "Cannot read trust; no change attempted: $settings"; continue }
            if ((Read-Host 'ONLY if no configuration was found, type add. Otherwise press Enter to keep it') -cne 'add') { continue }
            node $cli trust github $name --repo $repo --file npm-publish.yml --env npm --allow-publish --yes $registryUrl "--userconfig=$($temp.FullName)"
            if ($LASTEXITCODE) { Write-Warning "Cannot add trust: $settings"; continue }
            Write-Host "Review the returned configuration above for $name."
        }
    } finally {
        try { if ((Test-Path -LiteralPath $temp.FullName) -and (Get-Item -LiteralPath $temp.FullName).Length) { node @prefix logout } }
        finally {
            $env:NPM_CONFIG_USERCONFIG = $prior
            Pop-Location
            if ((Test-Path -LiteralPath $temp.FullName) -and (Resolve-Path -LiteralPath $temp.FullName).Path -ceq $temp.FullName) { Remove-Item -LiteralPath $temp.FullName }
        }
    }
}
if ((Read-Host "Type $repo to add missing publishers, or Enter to cancel") -cne $repo) { return }
if ($Registry -ne 'npm') { try { Connect-Crates } catch { Write-Warning "Crates setup stopped (HTTP $($_.Exception.Response.StatusCode)). Check token scopes and ownership or use each crate's Settings page." } }
if ($Registry -ne 'crates') { Connect-Npm }
Write-Host 'Review verified entries and any warnings above. GitHub environment approvals remain separate.'

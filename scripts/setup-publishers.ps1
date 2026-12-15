#Requires -Version 7.3
[CmdletBinding()]
param([switch]$Apply, [ValidateSet('both','npm','crates')][string]$Registry = 'both')
$ErrorActionPreference = 'Stop'
$packages = 'capabilities','host','ui','host-browser','component-polyengine'
$crates = 'loop-core','loop-captp','loop-host'
$repo = 'isaac10334/loop'
Write-Host "GitHub Actions: $repo (main). This configures trust only; it never publishes."
Write-Host "npm-publish.yml / npm / direct publish: $packages"
Write-Host "publish-host.yml / crates: $crates"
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
            $expected = @{crate=$name;repository_owner='isaac10334';repository_name='loop';workflow_filename='publish-host.yml';environment='crates'}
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
        $prefix = @('exec','--yes','--ignore-scripts','--package=npm@11.16.0',$registryUrl,'--','npm')
        if ((npm @prefix --version) -ne '11.16.0' -or $LASTEXITCODE) { throw 'Cannot load npm 11.16.0.' }
        npm login --auth-type=web $registryUrl
        if ($LASTEXITCODE) { throw 'npm login failed.' }
        foreach ($base in $packages) {
            $name = "@loop-kit/$base"
            $settings = "https://www.npmjs.com/package/$name/access"
            $current = npm @prefix trust list $name $registryUrl
            if ($LASTEXITCODE) { throw "Cannot read trust: $settings" }
            $current | Out-Host
            if (($current -join "`n") -match 'No trust configurations found') {
                npm @prefix trust github $name --repo $repo --file npm-publish.yml --env npm --allow-publish --yes $registryUrl
                if ($LASTEXITCODE) { throw "Could not add trust: $settings" }
            }
            $json = npm @prefix trust list $name --json $registryUrl
            if ($LASTEXITCODE) { throw "Cannot verify trust: $settings" }
            try { $config = $json -join "`n" | ConvertFrom-Json } catch { Write-Warning "Inspect multiple or unknown bindings: $settings"; continue }
            if ($config.type -ceq 'github' -and $config.repository -ceq $repo -and $config.file -ceq 'npm-publish.yml' -and $config.environment -ceq 'npm' -and $config.permissions -ccontains 'createPackage') {
                Write-Host "$name verified."
            } else { Write-Warning "Check direct publish permission and workflow at $settings. Existing bindings were not replaced." }
        }
    } finally {
        try { if ($temp.Length -or (Get-Item -LiteralPath $temp.FullName).Length) { npm logout $registryUrl } }
        finally {
            $env:NPM_CONFIG_USERCONFIG = $prior
            Pop-Location
            if ((Resolve-Path -LiteralPath $temp.FullName).Path -ceq $temp.FullName) { Remove-Item -LiteralPath $temp.FullName }
        }
    }
}
if ((Read-Host "Type $repo to add missing publishers, or Enter to cancel") -cne $repo) { return }
if ($Registry -ne 'npm') { try { Connect-Crates } catch { Write-Warning "Crates setup stopped (HTTP $($_.Exception.Response.StatusCode)). Check token scopes and ownership or use each crate's Settings page." } }
if ($Registry -ne 'crates') { Connect-Npm }
Write-Host 'Review verified entries and any warnings above. GitHub environment approvals remain separate.'

# PowerShell 7. Never pass a key on the command line or save the input to disk.
#Requires -Version 7
param([string]$GitHubConfig, [string]$RegistryConfig, [string]$HttpsConfig)
$ErrorActionPreference = 'Stop'
Write-Host 'WorkOS Staging only. Allow one or two existing members to sign in to the local desk.'
Write-Host 'Use the same environment. Entries are masked. Desk data persists in your home directory.'
$settings = @{}
try {
    $settings.clientId = (Read-Host 'Staging application client ID (client_...)' -MaskInput).Trim()
    $settings.organizationId = (Read-Host 'Test organization ID (org_...)' -MaskInput).Trim()
    $settings.subject = (Read-Host 'Member user ID (user_..., not email)' -MaskInput).Trim()
    $settings.secondSubject = (Read-Host 'Optional second member user ID (same organization, Enter to skip)' -MaskInput).Trim()
    $settings.apiKey = (Read-Host 'Staging API key (sk_...)' -MaskInput).Trim()
    if ($PSBoundParameters.ContainsKey('HttpsConfig')) {
        $settings.https = Get-Content -LiteralPath $HttpsConfig -Raw | ConvertFrom-Json
        if (!$settings.https.origin -or !$settings.https.certFile -or !$settings.https.keyFile) { throw 'Incomplete HTTPS configuration.' }
    }
    if ($RegistryConfig) {
        if (Get-ChildItem Env: | Where-Object { $_.Name -match '^(HTTPS?_PROXY|ALL_PROXY|BUN_VERBOSE_FETCH)$' -and $_.Value }) {
            throw 'Use a dedicated shell without proxy or verbose fetch settings.'
        }
        $settings.registry = Get-Content -LiteralPath $RegistryConfig -Raw | ConvertFrom-Json
    }
    if ($GitHubConfig) { $settings.github = Get-Content -LiteralPath $GitHubConfig -Raw | ConvertFrom-Json }
    $settings | ConvertTo-Json -Depth 5 -Compress | & bun --no-install --no-env-file (Join-Path $PSScriptRoot '../cloud-auth.ts')
    if ($LASTEXITCODE) { throw 'Sign-in server stopped.' }
} finally {
    $settings.Clear()
}

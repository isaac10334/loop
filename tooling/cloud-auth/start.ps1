# PowerShell 7. Never pass a key on the command line or save the input to disk.
#Requires -Version 7
$ErrorActionPreference = 'Stop'
Write-Host 'WorkOS Staging only. Invite exactly one existing member to the local sandbox.'
Write-Host 'Copy the IDs from the same environment. All four entries are masked.'
$settings = @{}
try {
    $settings.clientId = (Read-Host 'Staging application client ID (client_...)' -MaskInput).Trim()
    $settings.organizationId = (Read-Host 'Test organization ID (org_...)' -MaskInput).Trim()
    $settings.subject = (Read-Host 'Member user ID (user_..., not email)' -MaskInput).Trim()
    $settings.apiKey = (Read-Host 'Staging API key (sk_...)' -MaskInput).Trim()
    $settings | ConvertTo-Json -Compress | & bun --no-install --no-env-file (Join-Path $PSScriptRoot '../cloud-auth.ts')
    if ($LASTEXITCODE) { throw 'Sign-in server stopped.' }
} finally {
    $settings.Clear()
}

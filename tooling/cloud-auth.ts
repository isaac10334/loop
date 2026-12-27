import { createHash } from 'node:crypto';
import { serve } from './cloud-auth/serve';
import { createWorkOS } from './cloud-auth/workos';

// One explicit invitation for a staging rehearsal. No CLI secrets, ambient key or browser enrollment.
async function main() {
  const { clientId, apiKey, organizationId, subject } = await Bun.stdin.json();
  if (!/^client_[A-Za-z0-9]+$/.test(clientId) || !/^org_[A-Za-z0-9]+$/.test(organizationId) ||
      !/^user_[A-Za-z0-9]+$/.test(subject) || !/^sk_(?!live_)\S+$/.test(apiKey)) {
    throw new Error('Invalid staging input');
  }
  const metadata = await fetch(`https://api.workos.com/user_management/${clientId}/.well-known/openid-configuration`, {
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (!metadata.ok) throw new Error('Discovery failed');
  const { issuer } = await metadata.json() as { issuer: string };
  if (typeof issuer !== 'string' || !issuer.startsWith('https://')) throw new Error('Unknown issuer');
  const provider = createWorkOS({ clientId, apiKey, issuer, organizationId });
  const principal = 'member-' + createHash('sha256').update(JSON.stringify([issuer, subject])).digest('hex').slice(0, 32);
  await serve(provider, { principal, tenant: 'sandbox', issuer, subject, organizationId });
  console.log('Open http://localhost:8791 in a private Chrome or Edge window. Ctrl+C to stop.');
}

if (import.meta.main) {
  main().catch(() => {
    console.error('Cannot start. Check staging inputs, WorkOS discovery, SDK build and local port 8791.');
    process.exitCode = 1;
  });
}

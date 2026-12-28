import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { serve } from './cloud-auth/serve';
import { createGitHub } from './cloud-auth/github';
import { createWorkOS } from './cloud-auth/workos';

// Explicit staging invitations. No CLI secrets, ambient key or browser enrollment.
async function main() {
  const { clientId, apiKey, organizationId, subject, secondSubject, github, registry, https } = await Bun.stdin.json();
  const subjects: string[] = secondSubject ? [subject, secondSubject] : [subject];
  if (!/^client_[A-Za-z0-9]+$/.test(clientId) || !/^org_[A-Za-z0-9]+$/.test(organizationId) ||
      subjects.some(id => !/^user_[A-Za-z0-9]+$/.test(id)) || subject === secondSubject || !/^sk_(?!live_)\S+$/.test(apiKey)) {
    throw new Error('Invalid staging input');
  }
  const metadata = await fetch(`https://api.workos.com/user_management/${clientId}/.well-known/openid-configuration`, {
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (!metadata.ok) throw new Error('Discovery failed');
  const { issuer } = await metadata.json() as { issuer: string };
  if (typeof issuer !== 'string' || !issuer.startsWith('https://')) throw new Error('Unknown issuer');
  const provider = createWorkOS({ clientId, apiKey, issuer, organizationId });
  const invitations = subjects.map(subject => ({
    principal: 'member-' + createHash('sha256').update(JSON.stringify([issuer, subject])).digest('hex').slice(0, 32),
    tenant: 'sandbox', issuer, subject, organizationId,
  }));
  const directory = join(homedir(), '.loop', 'staging');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const environment = createHash('sha256').update(JSON.stringify([clientId, issuer, organizationId])).digest('hex');
  await serve(provider, invitations, 8791, join(directory, `${environment}.sqlite`), github ? {
    binding: github.binding, webhookSecret: github.webhookSecret, importRevision: createGitHub({
      appId: github.appId, privateKey: github.privateKey,
    }),
  } : undefined, registry, https);
  console.log(`Open ${https?.origin ?? 'http://localhost:8791'} in a private Chrome or Edge window. Ctrl+C to stop.`);
}

if (import.meta.main) {
  main().catch(() => {
    console.error('Cannot start. Check staging inputs, WorkOS discovery, SDK build and local port 8791.');
    process.exitCode = 1;
  });
}

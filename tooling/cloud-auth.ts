import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { listener, serve } from './cloud-auth/serve';
import { createGitHub, validRepository } from './cloud-auth/github';
import { createWorkOS } from './cloud-auth/workos';

// Construct the fixed read adapter here. Never forward credential fields to the desk binding.
function githubSettings(input: unknown) {
  if (input === undefined) return;
  if (!input || typeof input !== 'object') throw Error('Invalid GitHub settings');
  const { appId, binding, privateKey, webhookSecret } = input as Record<string, unknown>;
  if (Object.keys(input).length !== 4 || typeof appId !== 'string' || typeof privateKey !== 'string' ||
      typeof webhookSecret !== 'string' || !binding || typeof binding !== 'object') throw Error('Invalid GitHub settings');
  const { tenant, orgId, projectId, repo, installationId, repositoryId } = binding as Record<string, unknown>;
  if (Object.keys(binding).length !== 6 || tenant !== 'sandbox' || typeof orgId !== 'string' || typeof projectId !== 'string' ||
      typeof repo !== 'string' || typeof installationId !== 'number' || typeof repositoryId !== 'number' ||
      !validRepository({ repo, installationId, repositoryId })) throw Error('Invalid GitHub binding');
  return { appId, webhookSecret, binding: { tenant, orgId, projectId, repo, installationId, repositoryId },
    importRevision: createGitHub({ appId, privateKey }) };
}

// Only systemd chooses credential and state directories. No path or bind overrides in desk.json.
export function supervisedSettings(input: Record<string, unknown>, credentials: string, state: string) {
  const { origin, registry, bootstrap, github } = input;
  if (![credentials, state].every(path => isAbsolute(path) && !path.includes(':')) ||
      Object.keys(input).some(k => !['clientId', 'apiKey', 'organizationId', 'subject', 'secondSubject', 'origin', 'registry', 'bootstrap', 'github'].includes(k)) ||
      typeof origin !== 'string' || (bootstrap !== undefined && bootstrap !== true) ||
      (github !== undefined && bootstrap) ||
      (registry !== undefined && (bootstrap || !registry || typeof registry !== 'object' ||
        !('origin' in registry) || registry.origin !== 'http://127.0.0.1:8788' || !('tenant' in registry) || registry.tenant !== 'sandbox'))) {
    throw Error('Invalid supervised settings');
  }
  const https = { origin, certFile: join(credentials, 'chain.pem'), keyFile: join(credentials, 'key.pem') };
  listener(8791, https, true);
  return { directory: state, https, github: githubSettings(github) };
}

// Explicit staging invitations. No CLI secrets, ambient key or browser enrollment.
async function main() {
  const args = Bun.argv.slice(2);
  const supervised = args.length === 1 && args[0] === '--supervised';
  if (args.length && !supervised) throw Error('Unexpected arguments');
  const credentials = process.env.CREDENTIALS_DIRECTORY ?? '';
  if (supervised && !isAbsolute(credentials)) throw Error('Missing credentials');
  const input = await (supervised ? Bun.file(join(credentials, 'desk.json')) : Bun.stdin).json();
  const { clientId, apiKey, organizationId, subject, secondSubject, registry } = input;
  const { directory, https, github } = supervised ? supervisedSettings(input, credentials, process.env.STATE_DIRECTORY ?? '') :
    { directory: join(homedir(), '.loop', 'staging'), https: input.https, github: githubSettings(input.github) };
  const subjects: string[] = secondSubject == null || secondSubject === '' ? [subject] : [subject, secondSubject];
  if (typeof clientId !== 'string' || !/^client_[A-Za-z0-9]+$/.test(clientId) ||
      typeof organizationId !== 'string' || !/^org_[A-Za-z0-9]+$/.test(organizationId) ||
      subjects.some(id => typeof id !== 'string' || !/^user_[A-Za-z0-9]+$/.test(id)) || subject === secondSubject ||
      typeof apiKey !== 'string' || !/^sk_(?!live_)\S+$/.test(apiKey)) throw Error('Invalid staging input');
  const metadata = await fetch(`https://api.workos.com/user_management/${clientId}/.well-known/openid-configuration`, {
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (!metadata.ok) throw Error('Discovery failed');
  const { issuer } = await metadata.json() as { issuer: string };
  if (typeof issuer !== 'string' || !issuer.startsWith('https://')) throw Error('Unknown issuer');
  const provider = createWorkOS({ clientId, apiKey, issuer, organizationId });
  const invitations = subjects.map(subject => ({
    principal: 'member-' + createHash('sha256').update(JSON.stringify([issuer, subject])).digest('hex').slice(0, 32),
    tenant: 'sandbox', issuer, subject, organizationId,
  }));
  if (!supervised) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const environment = createHash('sha256').update(JSON.stringify([clientId, issuer, organizationId])).digest('hex');
  const database = join(directory, `${environment}.sqlite`);
  const service = supervised ? { environment, bootstrap: input.bootstrap === true } : undefined;
  const desk = await serve(provider, invitations, 8791, database, github, registry, https, service);
  if (supervised) {
    process.once('SIGTERM', () => { void desk.stop(); });
  } else {
    console.log(`Open ${https?.origin ?? 'http://localhost:8791'} in a private Chrome or Edge window. Ctrl+C to stop.`);
  }
}

if (import.meta.main) {
  main().catch(() => {
    console.error('Cannot start. Check staging inputs, desk state, WorkOS discovery, assets, TLS and local port 8791.');
    process.exitCode = 1;
  });
}

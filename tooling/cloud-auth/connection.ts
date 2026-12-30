import { readJson } from './github';

export type Scope = Readonly<{
  issuer: string;
  subject: string;
  installation: number;
  repository: string;
  revision: string;
  recipient: 'https://api.github.com';
  operation: 'check-commit';
}>;

type Verified = Pick<Scope, 'issuer' | 'subject' | 'installation' | 'repository'> & {
  token: string;
  expiresAt: number;
};

type Host = {
  // Trusted exchange verifies the provider, session and selected repository read grant.
  verify(code: string, signal: AbortSignal): Promise<Verified>;
  // Synchronous, live project membership and explicit approval for this exact scope.
  permits(scope: Scope): boolean;
  // Trusted final hop. Never accept transport or provider hooks from the guest.
  send(url: string, init: RequestInit): Promise<Response>;
};

/** One host-owned connection attempt. Hand only the returned operation to the adapter.
 * Drop the attempt on session change. Disconnect also invalidates outstanding replies. */
export function beginConnection(binding: Scope, host: Host) {
  const { issuer, subject, installation, repository, revision, recipient, operation } = binding;
  const scope = Object.freeze({ issuer, subject, installation, repository, revision, recipient, operation });
  if (typeof issuer !== 'string' || !issuer || typeof subject !== 'string' || !subject || !Number.isSafeInteger(installation) || installation < 1 ||
      typeof repository !== 'string' || !/^[a-z\d-]{1,39}\/[a-z\d_.-]{1,100}$/i.test(repository) ||
      /\/\.{1,2}$/.test(repository) || typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision) ||
      recipient !== 'https://api.github.com' || operation !== 'check-commit') {
    throw new Error('Invalid connection scope');
  }

  const state = crypto.randomUUID();
  const deadline = Date.now() + 300_000;
  const lifetime = new AbortController();
  let pending = true;
  let token: string | undefined;
  let expiry = 0;

  function disconnect() {
    pending = false;
    token = undefined;
    lifetime.abort();
  }

  async function callback(returnedState: string, code: string) {
    if (!pending || returnedState !== state || Date.now() >= deadline || typeof code !== 'string' || !code) return false;
    pending = false;
    try {
      const verified = await host.verify(code, lifetime.signal);
      expiry = Math.min(deadline, verified.expiresAt);
      if (verified.issuer !== issuer || verified.subject !== subject || verified.installation !== installation ||
          verified.repository !== repository || typeof verified.token !== 'string' || !/^[!-~]+$/.test(verified.token) ||
          !(Date.now() < expiry) || lifetime.signal.aborted) return false;
      token = verified.token;
      return true;
    } catch {
      return false;
    }
  }

  function allowed() {
    if (!token || Date.now() >= expiry) return false;
    return host.permits(scope) === true && !lifetime.signal.aborted && Date.now() < expiry;
  }

  async function check(...args: unknown[]) {
    try {
      if (args.length || !allowed()) return false;
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
      const response = await host.send(recipient + '/repos/' + repository + '/git/commits/' + revision, {
        method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
      });
      if (response.redirected || response.status !== 200 || signal.aborted) {
        await response.body?.cancel();
        return false;
      }
      const commit = await readJson(response, 64 * 1024);
      return Object.hasOwn(commit, 'sha') && commit.sha === revision && !signal.aborted && allowed();
    } catch {
      return false;
    }
  }

  function grant() {
    try {
      return allowed() ? check : undefined;
    } catch {
      return undefined;
    }
  }

  return { state: () => state, callback, grant, disconnect };
}

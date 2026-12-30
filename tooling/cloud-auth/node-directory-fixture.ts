import { createIssuer } from './issuer-fixture';
import type { NodeDirectory } from './node-directory';
import { createAuth } from './server';
import { createWorkOS } from './workos';

function readCookie(response: Response, name: string) {
  const pair = response.headers.getSetCookie().find(value => value.startsWith(`${name}=`))?.split(';')[0];
  if (!pair || pair === `${name}=`) throw Error('Missing fixture cookie');
  return pair;
}

/** Loopback only. Install the returned cookie with Path=/; Secure; HttpOnly; SameSite=Strict. */
export async function disposableDirectory(origin: string, lookup: NodeDirectory['lookup']) {
  const fixture = await createIssuer();
  try {
    const { issuer, subject, organizationId } = fixture;
    const account = { issuer, subject, organizationId, tenant: 'team', principal: 'alice' };
    const auth = createAuth({ origin, provider: createWorkOS(fixture), invitations: [account], directory: { account, lookup } });
    const start = await auth.fetch(new Request(origin + '/auth/start', {
      method: 'POST', headers: { Origin: origin, 'X-Loop-Action': 'start' },
    }));
    const { url } = await start.json() as { url: string };
    if (new URL(url).origin !== fixture.apiOrigin) throw Error('Expected local issuer');
    const redirect = await fetch(url, { redirect: 'manual' });
    const callback = await auth.fetch(new Request(redirect.headers.get('location')!, {
      headers: { cookie: readCookie(start, '__Host-loop-flow') },
    }));
    const cookie = readCookie(callback, '__Host-loop-session');
    const revoke = () => auth.removeInvitation(account.tenant, account.principal);
    return { fetch: auth.fetch, cookie, revoke, close() { revoke(); return fixture.close(); } };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

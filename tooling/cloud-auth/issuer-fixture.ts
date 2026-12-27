import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';

interface IssuerOptions {
  claims?: JWTPayload;
  wrongSigningKey?: boolean;
  responseOrganizationId?: string;
  impersonator?: boolean;
  exchangeMethod?: string;
  sessionMethod?: string;
  sessionStatus?: 'active' | 'revoked';
}

/** Disposable WorkOS wire fixture. The SDK and JWT verifier both use real loopback HTTP. */
export async function createIssuer(options: IssuerOptions = {}) {
  const clientId = 'client_fixture', subject = 'user_fixture', organizationId = 'org_fixture';
  const apiKey = `sk_test_${crypto.randomUUID()}`;
  const alg = 'RS256', kid = 'fixture';
  const keys = await generateKeyPair(alg);
  const jwk = { ...await exportJWK(keys.publicKey), alg, kid, use: 'sig' };
  const signer = options.wrongSigningKey ? (await generateKeyPair(alg)).privateKey : keys.privateKey;
  const codes = new Map<string, string>();
  const sessions = new Map<string, { created_at: string; expires_at: string; status: 'active' | 'revoked' }>();
  const calls = { authenticate: 0, jwks: 0, list: 0, revoke: 0 };
  const invalid = () => Response.json({ error: 'invalid_grant', error_description: 'Invalid fixture grant' }, { status: 400 });

  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request): Promise<Response> {
      const { pathname, searchParams: query } = new URL(request.url);
      const route = `${request.method} ${pathname}`;
      if (route === 'GET /user_management/authorize') {
        const state = query.get('state'), challenge = query.get('code_challenge');
        const uri = query.get('redirect_uri');
        if (!state || !challenge || !/^[\w-]{43}$/.test(challenge) || query.get('code_challenge_method') !== 'S256' ||
            query.get('response_type') !== 'code' || query.get('client_id') !== clientId ||
            query.get('organization_id') !== organizationId || query.get('provider') !== 'authkit' ||
            !uri || !URL.canParse(uri)) return invalid();
        const redirect = new URL(uri);
        if (!['http:', 'https:'].includes(redirect.protocol) || redirect.username || redirect.password ||
            !(redirect.origin === 'https://loop.test' || ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname)) ||
            redirect.pathname !== '/auth/callback' || redirect.search || redirect.hash) return invalid();
        const code = crypto.randomUUID();
        codes.set(code, challenge);
        redirect.searchParams.set('state', state);
        redirect.searchParams.set('code', code);
        return Response.redirect(redirect, 302);
      }
      if (route === `GET /sso/jwks/${clientId}`) {
        calls.jwks++;
        return Response.json({ keys: [jwk] });
      }
      if (request.headers.get('Authorization') !== `Bearer ${apiKey}`) return new Response(null, { status: 401 });
      if (route === 'POST /user_management/authenticate') {
        calls.authenticate++;
        const body = await request.json() as Record<string, unknown>;
        const { code, code_verifier: verifier } = body;
        if (body.grant_type !== 'authorization_code' || body.client_id !== clientId || body.client_secret !== apiKey ||
            typeof code !== 'string' || typeof verifier !== 'string' || !/^[\w.~-]{43,128}$/.test(verifier)) return invalid();
        const challenge = codes.get(code);
        codes.delete(code);
        if (!challenge || new Bun.CryptoHasher('sha256').update(verifier).digest('base64url') !== challenge) return invalid();

        const now = Math.floor(Date.now() / 1000), exp = now + 600;
        const created_at = new Date(now * 1000).toISOString(), sid = `session_${crypto.randomUUID()}`;
        sessions.set(sid, { created_at, expires_at: new Date(exp * 1000).toISOString(), status: options.sessionStatus ?? 'active' });
        const access_token = await new SignJWT({
          iss: issuer, client_id: clientId, sub: subject, org_id: organizationId, sid, auth_time: now, iat: now, exp, ...options.claims,
        }).setProtectedHeader({ alg, kid }).sign(signer);
        return Response.json({
          access_token, refresh_token: 'fixture-refresh', authentication_method: options.exchangeMethod ?? 'Password',
          user: { object: 'user', id: subject, email: 'fixture@example.test', email_verified: true, created_at, updated_at: created_at },
          organization_id: options.responseOrganizationId ?? organizationId,
          impersonator: options.impersonator ? { email: 'operator@example.test' } : undefined,
        });
      }
      if (route === `GET /user_management/users/${subject}/sessions`) {
        calls.list++;
        const data = Array.from(sessions, ([id, session]) => ({
          object: 'session', id, user_id: subject, organization_id: organizationId, auth_method: options.sessionMethod ?? 'password',
          ...session, updated_at: session.created_at,
        }));
        return Response.json({ object: 'list', data, list_metadata: { before: null, after: null } });
      }
      if (route === 'POST /user_management/sessions/revoke') {
        calls.revoke++;
        const { session_id } = await request.json() as { session_id: string };
        const session = sessions.get(session_id);
        if (!session) return invalid();
        session.status = 'revoked';
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
  });
  const apiOrigin = server.url.origin, issuer = `${apiOrigin}/user_management/${clientId}`;
  const close = () => server.stop(true);
  return { apiOrigin, clientId, apiKey, issuer, subject, organizationId, calls, close, [Symbol.asyncDispose]: close };
}

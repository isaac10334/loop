import { WorkOS } from '@workos-inc/node';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { IdentityProvider } from './contracts';

interface WorkOSConfig {
  clientId: string;
  apiKey: string;
  issuer: string;
  organizationId: string;
  /** Only for a local issuer fixture. Not exposed by the application. */
  apiOrigin?: string;
}

/** Confidential AuthKit client. No provider credentials, claims or errors cross into the UI. */
export function createWorkOS(config: WorkOSConfig): IdentityProvider {
  const { clientId, apiKey, issuer, organizationId } = config;
  const fixture = config.apiOrigin && new URL(config.apiOrigin);
  if (fixture && (fixture.protocol !== 'http:' || fixture.hostname !== '127.0.0.1' || !fixture.port)) {
    throw new Error('Expected a loopback test issuer');
  }
  if (!apiKey || !clientId || !issuer || !organizationId) throw new Error('Incomplete WorkOS settings');
  const { userManagement: auth } = new WorkOS(apiKey, {
    clientId, timeout: 5000, maxRetries: 0,
    // Don't inherit WORKOS_API_* overrides for discovery's keys or credentialed requests.
    apiHostname: fixture ? fixture.hostname : 'api.workos.com',
    port: fixture ? Number(fixture.port) : 443,
    https: !fixture,
  });
  const keys = createRemoteJWKSet(new URL(auth.getJwksUrl(clientId)));
  return {
    start: redirectUri => auth.getAuthorizationUrlWithPKCE({ provider: 'authkit', organizationId, redirectUri }),
    async exchange(code, codeVerifier) {
      const result = await auth.authenticateWithCode({ clientId, code, codeVerifier });
      const { payload } = await jwtVerify(result.accessToken, keys, {
        issuer, algorithms: ['RS256'], requiredClaims: ['sub', 'sid', 'exp', 'client_id', 'org_id'],
      });
      // AuthKit binds the audience via client_id; reject conflicting custom audiences too.
      const aud = payload.aud;
      if (payload.client_id !== clientId || (aud !== undefined && aud !== clientId &&
          !(Array.isArray(aud) && aud.length === 1 && aud[0] === clientId)) ||
          payload.org_id !== organizationId || result.organizationId !== organizationId ||
          !payload.sub || payload.sub !== result.user.id || typeof payload.sid !== 'string' || !payload.sid ||
          typeof payload.auth_time !== 'number' || typeof payload.iat !== 'number' || !payload.exp ||
          (payload.sub_profile !== undefined && payload.sub_profile !== 'user') || payload.sub_type !== undefined ||
          payload.act !== undefined || result.impersonator || result.authenticationMethod === 'Impersonation') {
        throw new Error('Unexpected AuthKit identity');
      }
      return { issuer, subject: payload.sub, organizationId, sessionId: payload.sid, expiresAt: payload.exp * 1000 };
    },
    async active({ subject, sessionId }) {
      // Fail closed if the session isn't in the bounded page. A valid JWT alone can outlive revocation.
      const { data } = await auth.listSessions(subject, { limit: 100 });
      return data.some(s => s.id === sessionId && s.userId === subject && s.organizationId === organizationId &&
        !s.impersonator && s.authMethod !== 'impersonation' && s.status === 'active' && s.expiresAt.getTime() > Date.now());
    },
    async revoke({ sessionId }) {
      await auth.revokeSession({ sessionId });
    },
  };
}

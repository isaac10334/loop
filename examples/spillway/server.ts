import { openMatch, type Role } from './grants.js';
import type { Ticket } from './client.js';

const baseHeaders = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
};
const respond = (value: unknown, status = 200) => Response.json(value, { status, headers: baseHeaders });
const reject = (code: string, status = 400) => respond({ code }, status);
const errors: Record<string, number> = {
  E_BAD_REQUEST: 400,
  E_RULES: 409,
  E_INVITATION: 403,
  E_FORBIDDEN: 403,
  E_SESSION: 403,
  E_FENCED: 409,
  E_CLOSED: 410,
  E_RATE: 429,
  E_BUSY: 503,
  E_STALE: 409,
  E_CAPACITY: 409,
  E_ID_CONFLICT: 409,
};
function exact(input: unknown, keys: string[]): input is Record<string, unknown> {
  return (
    !!input &&
    typeof input === 'object' &&
    !Array.isArray(input) &&
    Object.keys(input).length === keys.length &&
    keys.every((k) => Object.hasOwn(input, k))
  );
}
export type Assets = Map<string, { data: string; type: string }>;
export async function listen(settings: Parameters<typeof openMatch>[0], assets: Assets = new Map()) {
  const match = await openMatch(settings);
  let origin = '';
  const handle = async (req: Request) => {
    const url = new URL(req.url);
    if (url.origin !== origin || `http://${req.headers.get('host')}` !== origin || url.search || url.hash)
      return reject('E_ORIGIN', 403);
    const asset = assets.get(url.pathname);
    if (req.method === 'GET' && asset)
      return new Response(asset.data, { headers: { ...baseHeaders, 'Content-Type': asset.type } });
    if (req.method !== 'POST' || req.headers.get('origin') !== origin) return reject('E_ORIGIN', 403);
    if (req.headers.get('content-type') !== 'application/json') return reject('E_BAD_REQUEST');
    const credential = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get('authorization') ?? '')?.[1];
    if (!credential) return reject('E_SESSION', 403);
    let data: unknown;
    try {
      data = await req.json();
    } catch {
      return reject('E_BAD_REQUEST');
    }
    try {
      switch (url.pathname) {
        case '/join':
          if (!exact(data, ['world', 'generation', 'rules'])) return reject('E_RULES', 409);
          return respond(
            match.join(credential, data.world as string, data.generation as number, data.rules as number),
          );
        case '/snapshot':
          if (data !== null) return reject('E_BAD_REQUEST');
          return respond(match.dispatch(credential, 'snapshot', null));
        case '/lookup':
          return respond(match.dispatch(credential, 'lookup', data));
        case '/apply':
          return respond(match.dispatch(credential, 'apply', data));
        default:
          return reject('E_NOT_FOUND', 404);
      }
    } catch (e) {
      if (e instanceof Error && Object.hasOwn(errors, e.message)) return reject(e.message, errors[e.message]);
      return reject('E_UNAVAILABLE', 503);
    }
  };
  try {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      development: false,
      idleTimeout: 6,
      maxRequestBodySize: 2048,
      fetch: handle,
      error: () => reject('E_UNAVAILABLE', 503),
    });
    origin = `http://127.0.0.1:${server.port}`;
    return {
      origin,
      world: match.world,
      generation: match.generation,
      async invite(role: Role): Promise<Ticket> {
        return {
          origin,
          world: match.world,
          generation: match.generation,
          rules: match.rules,
          invitation: await match.invite(role),
        };
      },
      revoke: match.revoke,
      async close() {
        try {
          await server.stop(true);
        } finally {
          await match.close();
        }
      },
    };
  } catch (e) {
    await match.close();
    throw e;
  }
}

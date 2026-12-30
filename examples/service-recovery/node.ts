import { productionIO } from '../../tooling/cloud-compiler/reproduce.js';
import { Service } from './service.js';

const pins = {
  original: 'e85b51c726dcfd659130ab06e956c49e143e6d4ca867ad9cbd893f10cd3f0ed2',
  v1: '3ecef4e906c2f7c50d2589a32ee4912ea9abc920ffd10eee22663470ebcfc5a2',
};

type Approval = {
  listen: boolean;
  revision: keyof typeof pins;
  expected: { epoch: number; version: number } | null;
};

// Trusted owner only. This host controls a single spillway gate. The Component
// decides whether flow permits a handoff, never who holds the gate or its lease.
export async function startNode(path: string, approval: Approval, bytes: Uint8Array) {
  if (approval.listen !== true) throw Error('listening disabled');
  const { revision } = approval;
  const expected = approval.expected && { ...approval.expected };
  const artifact = Uint8Array.from(bytes);
  const component = Bun.SHA256.hash(artifact, 'hex');
  if (component !== pins[revision]) throw Error('unapproved component');

  const guest = await productionIO.run(artifact, new AbortController().signal);
  async function flowing(head: number) {
    const reply = await guest.call('invokeV1', Uint8Array.of(1, head));
    if (reply.length !== 2 || reply[0] !== 1 || reply[1] > 1) throw Error('invalid flow');
    return reply[1] === 1;
  }

  let service: Service;
  let pending: Promise<Response> | undefined;
  let draining = false;
  const status = (code: number) => new Response(null, { status: code });
  async function request(req: Request) {
    const route = new URL(req.url).pathname;
    const health = req.method === 'GET' && route === '/health';
    const move = req.method === 'POST' && /^\/transfer\/([a-z0-9-]{1,64})\/(alice|bob|carol)\/([0-9]|[12][0-9]|3[0-2])$/.exec(route);
    if (!health && !move) return status(404);
    const handle = /^Bearer ([a-f0-9-]{36})$/.exec(req.headers.get('authorization') ?? '')?.[1];
    if (!handle) return status(403);
    try {
      service.inspect(handle);
      if (move) {
        const outcome = service.reconcile(handle, move[1], move[2], move[3]);
        if (outcome === 'unknown') return status(503);
        if (outcome === 'committed') return status(204);
      }
      const allowed = await flowing(move ? Number(move[3]) : 32);
      // Recheck the live lease and fence after the worker yields.
      if (move && allowed) service.transfer(handle, move[1], move[2], undefined, move[3]);
      else service.inspect(handle);
      return status(allowed ? 204 : 409);
    } catch {
      return status(403);
    }
  }

  // Stage and probe before the only commit point. A losing candidate must
  // close its listener without advancing the live generation.
  try {
    if (await flowing(0) || !(await flowing(32))) throw Error('unhealthy component');
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0, development: false, maxRequestBodySize: 256,
      fetch(req) {
        if (draining || pending) return status(503);
        pending = request(req).finally(() => { pending = undefined; });
        return pending;
      },
    });
    try {
      service = new Service(path, 'gate', server.url.href, { component, expected });
    } catch (error) {
      await server.stop(true);
      throw error;
    }
    let stopped: Promise<void> | undefined;
    return {
      inspect: () => ({
        endpoint: service.endpoint, component, imports: [], entry: 'invoke-v1',
        checkpoint: service.checkpoint(), draining, active: !!pending,
      }),
      grant(client: string) {
        if (draining) throw Error('draining');
        return service.grant(client);
      },
      revoke: (client: string) => service.revoke(client),
      drain() {
        draining = true;
        return stopped ??= Promise.all([server.stop(), pending]).then(async () => {
          service.close();
          await guest.dispose();
        });
      },
    };
  } catch (error) {
    await guest.dispose();
    throw error;
  }
}

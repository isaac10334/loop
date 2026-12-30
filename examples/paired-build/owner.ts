import { createInterface } from 'node:readline';
import { identity, server } from '../../tooling/cloud-auth/node-relay';
import { encode, endpoint, inspection, offer, review, submission, type Route } from './profile';
import { Builder } from './worker';

type Exchange = (wire: string) => Promise<string>;

// Local control is deliberately absent from the signed request vocabulary.
// Each grant covers this one journal, including recovery of its accepted result.
export function execution(builder: Builder, now = Date.now) {
  let active: Exchange | undefined;
  let generation = Symbol();
  let closed = false;
  let job = builder.current();
  let pending: Promise<void> | undefined;

  function start(id: string) {
    if (pending) throw Error('Busy');
    pending = builder.work(id).catch(error => {
      const reason = error instanceof Error && ['lease lost', 'compiler unavailable', 'wrong compiler version',
        'compiler input failed', 'output mismatch'].includes(error.message) ? error.message : 'unavailable';
      console.error('Worker stopped (' + reason + '). Inspect before explicit retry.');
    }).finally(() => { pending = undefined; });
  }

  async function pair(route: Route, pin: string) {
    if (closed) throw Error('Closed');
    const ticket = Symbol();
    generation = ticket;
    active = undefined;
    const local = await identity();
    const expires = now() + 300_000;
    let opened = false;
    const receive: Exchange = await server(local, endpoint(pin), async payload => {
      if (active !== receive || now() >= expires) throw Error('Grant expired');
      if (!opened && payload === offer(route)) {
        opened = true;
        return payload;
      }
      if (!opened) throw Error('Missing offer');
      if (payload === submission(route)) {
        job = builder.submit();
        if (builder.inspect(job).status === 'queued' && !pending) start(job);
        return job;
      }
      const [, id] = JSON.parse(payload);
      if (payload !== inspection(id)) throw Error('Denied');
      const { status, usage, bytes } = builder.inspect(id);
      job = id;
      return JSON.stringify({ id, offer: offer(route), status, usage, output: bytes && encode(bytes) });
    });
    if (generation !== ticket) throw Error('Pairing superseded');
    active = receive;
    return { pin: encode(local.id) };
  }

  function disconnect() {
    generation = Symbol();
    active = undefined;
  }

  function revoke() {
    disconnect();
    if (job) builder.cancel(job);
    return { revoked: true };
  }

  return {
    pair, revoke, disconnect,
    async receive(wire: string) {
      const grant = active;
      if (!grant) throw Error('No active pair');
      const reply = await grant(wire);
      if (active !== grant) throw Error('Revoked');
      return reply;
    },
    status() {
      return job ? builder.progress(job) : { status: 'empty' };
    },
    retry() {
      if (!job || !active) throw Error('Inspect first');
      start(job);
      return { retry: job };
    },
    async close() {
      closed = true;
      generation = Symbol();
      active = undefined;
      await pending;
      builder.close();
    },
  };
}

export function desktop(builder: Builder, now = Date.now) {
  const resource = execution(builder, now);
  const listener = Bun.serve({
    hostname: '127.0.0.1', port: 0, maxRequestBodySize: 65536,
    async fetch(request, host) {
      const deny = () => new Response(null, { status: 403 });
      if (request.method !== 'POST' || request.url !== host.url.origin + '/rpc' ||
          request.headers.get('host') !== host.url.host || request.headers.has('origin') ||
          request.headers.has('cookie') || request.headers.has('authorization')) return deny();
      try {
        const reply = await resource.receive(await request.text());
        return new Response(reply, { headers: { 'Cache-Control': 'no-store' } });
      } catch { return deny(); }
    },
  });
  return {
    ...resource, port: listener.port!,
    async close() {
      const closed = resource.close();
      await listener.stop(true);
      await closed;
    },
  };
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw Error('Expected private journal path');
  const host = desktop(new Builder(process.argv[2]));
  console.error(review);
  console.error('Approve one peer with relay PIN or direct PIN. Other commands: status, revoke, retry, stop.');
  console.log(JSON.stringify({ port: host.port }));
  const lines = createInterface({ input: process.stdin });
  try {
    for await (const line of lines) {
      if (line === 'stop') break;
      try {
        const match = /^(relay|direct) (\S+)$/.exec(line);
        const result = match ? await host.pair(match[1] as Route, match[2])
          : line === 'status' ? host.status()
          : line === 'revoke' ? host.revoke() : line === 'retry' ? host.retry() : null;
        console.log(JSON.stringify(result));
      } catch { console.log('null'); }
    }
  } finally {
    lines.close();
    await host.close();
  }
}

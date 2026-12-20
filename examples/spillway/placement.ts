/** Compare one dedicated loopback thread with the same service on a player's
 * event loop and with explicit transport impairment. No allocation APIs. */
import { connect, type Ticket } from './client.js';
import type { Role } from './grants.js';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { listen } from './server.js';
import { submit } from './recovery.js';
import type { Operation } from './ledger.js';

function timing(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const pct = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
  return { samples: values.length, p50: pct(0.5), p95: pct(0.95), max: sorted.at(-1) };
}
async function allocate(path: string) {
  const worker = new Worker(new URL('./placement-worker.ts', import.meta.url).href);
  type Reply = { tickets?: Record<Role, Ticket>; stopped?: boolean; failed?: boolean };
  async function request(message: { path: string } | null) {
    const reply = Promise.withResolvers<Reply>();
    worker.onmessage = ({ data }: MessageEvent<Reply>) =>
      data.failed ? reply.reject(Error('Allocation failed')) : reply.resolve(data);
    worker.onerror = () => reply.reject(Error('Dedicated worker failed'));
    const timeout = setTimeout(() => reply.reject(Error('Dedicated worker timeout')), 10000);
    try {
      worker.postMessage(message);
      return await reply.promise;
    } finally {
      clearTimeout(timeout);
    }
  }
  try {
    const { tickets } = await request({ path });
    if (!tickets) throw Error('No allocation');
    return {
      async invite(role: Role) {
        return tickets[role];
      },
      async close() {
        try {
          if (!(await request(null)).stopped) throw Error('Worker did not stop');
        } finally {
          worker.terminate();
        }
      },
    };
  } catch (e) {
    worker.terminate();
    throw e;
  }
}
async function sample(folder: string, halfDelayMs: number, colocated = false) {
  const path = join(folder, `${randomUUID()}.sqlite`);
  const owner = colocated ? await listen({ path, previous: 0 }) : await allocate(path);
  const abort = new AbortController(),
    signal = abort.signal;
  let posts = 0,
    lookups = 0;
  const delay = () => new Promise((resolve) => setTimeout(resolve, halfDelayMs));
  const controlled = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (halfDelayMs) await delay();
      const res = await fetch(input, init);
      if (halfDelayMs) await delay();
      if (String(input).endsWith('/lookup')) lookups++;
      if (String(input).endsWith('/apply') && ++posts === 13) {
        if (res.status !== 200) throw Error('Unexpected failure during fault injection');
        await res.body?.cancel();
        throw Error('Response lost');
      }
      return res;
    },
    { preconnect: fetch.preconnect },
  );
  try {
    const players = await Promise.all(
      (['bank', 'quay'] as const).map(async (role) => connect(await owner.invite(role), signal, controlled)),
    );
    const watch = await connect(await owner.invite('watch'), signal, controlled);
    const tickUs: number[] = [],
      confirmationMs: number[] = [],
      readMs: number[] = [],
      digests: string[] = [];
    let lostReplyMs = 0;
    for (let base = 0; base < 32; base++) {
      // Keep the load below the per-seat budget even on the fastest loopback.
      const player = players[base % 2]!;
      const operation: Operation = {
        id: randomUUID().replaceAll('-', ''),
        base,
        rules: 1,
        action: base === 0 ? { kind: 'dig', slot: 27 } : { kind: 'flow' },
      };
      const start = performance.now(),
        receipt = await submit(player, operation),
        confirmed = performance.now();
      const observed = await watch.read(),
        seen = performance.now();
      if (receipt.stateDigest !== observed.digest || observed.revision !== base + 1)
        throw Error('Order or digest differs');
      if (base === 12) lostReplyMs = confirmed - start;
      else confirmationMs.push(confirmed - start);
      tickUs.push(receipt.tickUs);
      readMs.push(seen - confirmed);
      digests.push(observed.digest);
    }
    if (posts !== 32 || lookups !== 1) throw Error('Unexpected retry');
    return {
      halfDelayMs,
      tickUs: timing(tickUs),
      confirmationMs: timing(confirmationMs),
      readMs: timing(readMs),
      lostReplyMs,
      posts,
      lookups,
      digests,
    };
  } finally {
    abort.abort();
    await owner.close();
  }
}
if (import.meta.main) {
  const folder = process.argv[2];
  if (!folder) throw Error('Pass an existing private directory for three new SQLite files.');
  const dedicated = await sample(folder, 0),
    peer = await sample(folder, 0, true),
    impaired = await sample(folder, 20);
  if (dedicated.digests.some((hash, i) => hash !== impaired.digests[i] || hash !== peer.digests[i]))
    throw Error('Replay mismatch');
  console.log(JSON.stringify({ dedicated, peer, impaired }));
}

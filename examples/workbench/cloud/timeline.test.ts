import { expect, test } from 'bun:test';
import type { Build, CloudPanel } from '../../../tooling/cloud-compiler/contract.js';
import { sha256, Timeline } from './timeline.js';
import { cloudPort } from './port.js';

test('revoking a delayed Open aborts loading before inspecting or starting the returned component', async()=>{
  const reply=deferred<object>();
  let signal:AbortSignal|undefined, accessed=0;
  const port=cloudPort(async (_command,abort)=>{signal=abort;return reply.promise;});
  const m=model({open:port.open});
  await m.refresh();
  const opening=m.open();
  expect(signal?.aborted).toBe(false);
  m.revoke();
  expect(signal?.aborted).toBe(true);
  reply.resolve({get sha256(){accessed++;return digest;}});
  await opening;
  expect(accessed).toBe(0);
  expect(m.output).toBe('');
  m.dispose();
});

test('a refresh cannot replace compiler pins on a settled build', async () => {
  let drift=false;
  const m=model({read: async id=>drift ? {...job(id,[]), pins:{driver:'different',parser:'b',wasmtime:'a'}} : job(id)});
  await m.refresh(); drift=true;
  await m.refresh(false);
  expect(m.unknown).toContain('status unknown');
  expect(m.current?.pins).toEqual(job('a').pins);
  m.dispose();
});

const digest = 'ab'.repeat(32);
function job(id: string, seqs: number[] = [1], status: Build['status'] = 'succeeded'): Build {
  return {id, status, sequence: seqs.at(-1) ?? 1, created_ms: 1, generation: 1, settled: 0,
    project: 'p', source_sha256: '0'.repeat(64), digest, pins: {wasmtime: 'a', parser: 'b', driver: 'c'},
    events: seqs.map(seq => ({seq, generation: 1, kind: status, at_ms: seq}))};
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {resolve, promise};
}
function model(overrides: Partial<CloudPanel>, changed = () => {}) {
  const unexpected = async (): Promise<never> => { throw Error('Unexpected call'); };
  return new Timeline({starter: unexpected, submit: unexpected, cancel: unexpected, open: unexpected,
    list: async () => [job('a', []), job('b', [])], read: async id => job(id), ...overrides}, changed);
}

test('list is not a cursor; gap, truncated page and disconnect preserve the contiguous prefix', async () => {
  const pages = [job('a', [1], 'running'), job('a', [3]), {...job('a', [2]), sequence: 3}, null, job('a', [2, 3])];
  const cursors: number[] = [];
  const m = model({read: async (_, after) => {
    cursors.push(after);
    const page = pages.shift();
    if (!page) throw Error('offline');
    return page;
  }});
  await m.refresh();
  for (const reason of ['gap', 'gap', 'Disconnected']) {
    await m.refresh(false);
    expect(m.unknown).toContain(reason);
    expect(m.current?.status).toBe('running');
    expect(m.current?.sequence).toBe(1);
  }
  await m.refresh(false);
  expect(cursors).toEqual([0, 1, 1, 1, 1]);
  expect(m.current?.events.map(e => e.seq)).toEqual([1, 2, 3]);
  expect(m.unknown).toBe('');
  m.dispose();
});

test('a late list, read or cancellation cannot move the newer selection', async () => {
  const list = deferred<Build[]>(), read = deferred<Build>(), cancel = deferred<Build>();
  const m = model({list: () => list.promise, read: id => id === 'a' ? read.promise : Promise.resolve(job(id, [1], 'queued')),
    cancel: () => cancel.promise});
  const loading = m.refresh(), first = m.select('a');
  await m.select('b');
  const stopping = m.cancel();
  await m.select('c');
  list.resolve([job('a')]); read.resolve(job('a')); cancel.resolve(job('b', [2], 'cancelled'));
  await Promise.all([loading, first, stopping]);
  expect(m.current?.id).toBe('c');
  expect(m.cancelling).toBe(false);
  expect(m.unknown).toBe('');
  m.dispose();
});

test('unknown delivery retries only on demand with identical UUID and UTF-8 bytes', async () => {
  const calls: [string, string][] = [];
  const source = ';; π\n(component)\n';
  const m = model({submit: async (key, text) => {
    calls.push([key, text]);
    if (calls.length === 1) throw Error('lost ack');
    return {...job('a'), source_sha256: await sha256(text)};
  }});
  await Promise.all([m.submit(source), m.submit('duplicate click')]);
  await m.refresh();
  expect(calls.length).toBe(1);
  expect(m.pending?.source).toBe(source);
  await m.submit('newer draft');
  expect(calls[0]?.[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(calls[0]?.[1]).toBe(source);
  expect(calls[1]).toEqual(calls[0]!);
  expect(m.pending).toBeUndefined();
  await m.submit(source);
  expect(calls[2]?.[0]).not.toBe(calls[0]?.[0]);
  m.dispose();
});

test('bad source acknowledgement and invalid artifact digests fail closed', async () => {
  let opens = 0;
  const m = model({submit: async () => job('wrong'), read: async id => ({...job(id), digest: digest.toUpperCase()}),
    open: async () => { opens++; throw Error('must not open'); }});
  await m.refresh();
  await m.submit('A');
  expect(m.id).toBe('a');
  expect(m.pending?.source).toBe('A');
  await m.open();
  expect(opens).toBe(0);
  m.dispose();
});

test('invoke verified digest with AB; retain last good on failure; replace and revoke exactly once', async () => {
  const disposed: string[] = [], args: unknown[] = [];
  const m = model({open: async (id, hash) => ({
    async invoke(input) {
      args.push([id, hash, ...input]);
      if (id === 'b') throw Error('trap');
      return new Uint8Array([66, 66]);
    }, async dispose() { disposed.push(id); }
  })});
  await m.refresh(); await m.open();
  expect(args).toEqual([['a', digest, 65, 66]]);
  const good = m.output;
  expect(good).toContain('[66, 66] "BB"');
  await m.select('b'); await m.open();
  expect(m.output).toBe(good);
  expect(disposed).toEqual(['b']);
  await m.select('c'); await m.open();
  expect(disposed).toEqual(['b', 'a']);
  m.revoke(); m.dispose(); m.dispose();
  expect(m.output).toBe('');
  expect(disposed).toEqual(['b', 'a', 'c']);
});

test('stale open never invokes; dispose while invoking releases immediately without late UI writes', async () => {
  const opening = deferred<Awaited<ReturnType<CloudPanel['open']>>>(), invoke = deferred<Uint8Array>();
  let calls = 0, released = 0, renders = 0;
  const guest = {invoke: () => { calls++; return invoke.promise; }, dispose: async () => { released++; }};
  const m = model({open: async id => id === 'a' ? opening.promise : guest}, () => { renders++; });
  await m.refresh();
  const stale = m.open();
  await m.select('b'); opening.resolve(guest); await stale;
  expect(calls).toBe(0); expect(released).toBe(1);
  const running = m.open(); await Promise.resolve();
  expect(calls).toBe(1);
  m.dispose();
  const before = renders;
  expect(released).toBe(2);
  invoke.resolve(new Uint8Array([1])); await running;
  expect(m.output).toBe(''); expect(renders).toBe(before); expect(released).toBe(2);
});

import { test, expect } from 'bun:test';
import { Sessions, type Ports } from './session';
const storage = () => { let value = ''; return { getItem: () => value || null, setItem: (_: string, v: string) => { value = v; }, raw: () => value }; };
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

test('branch at message retains causal IDs, not subsequent replies or authority', async () => {
  let ran = false;
  const ports: Ports = { plan:async()=>({id:'preview'}),run:async()=>{ran=true;},async *stream(){yield {type:'delta',text:'reply'};} };
  const cache = storage(), s = new Sessions(ports,cache), parent = s.threads[0]!;
  s.submit(parent,'first'); await s.join(parent); await flush();
  s.submit(parent,'why did dev fail?'); await s.join(parent); await flush();
  const child = s.create(parent,parent.entries[1]!.id);
  expect(child.entries.map(e=>e.id)).toEqual(parent.entries.slice(0,2).map(e=>e.id));
  expect(child.parent).toBe(parent.id);
  s.approve(child); expect(ran).toBe(false);
  s.submit(child,'other'); await s.join(child); await flush();
  expect(child.entries[2]!.parent).toBe(parent.entries[1]!.id);
  expect(parent.status).toBe('approval');
  const restored = new Sessions(ports,cache);
  expect(restored.threads[0]!.entries).toEqual(child.entries);
  expect(restored.threads[1]!.status).toBe('interrupted');
  await restored.dispose(); await s.dispose();
});

test('proposal is displayed before exactly the approved plan runs', async () => {
  const proposal = { command: ['loop', 'task', 'check'], id: 'p1' }; let ran: unknown;
  const ports: Ports = { plan: async () => proposal, run: async p => { ran = p; return { ok: true }; }, async *stream() {} };
  const s = new Sessions(ports, storage()); const t = s.threads[0]!;
  s.submit(t, 'why did dev fail?'); await s.join(t); await flush();
  expect(t.status).toBe('approval'); expect(ran).toBeUndefined(); expect(t.entries.at(-1)?.text).toContain('loop');
  s.approve(t); await s.join(t); await flush(); expect(ran).toBe(proposal); expect(t.entries.at(-1)?.kind).toBe('receipt'); await s.dispose();
});

test('explicit task selection plans and approves that id only once', async () => {
  const ids: (string | undefined)[] = []; let runs = 0;
  const ports: Ports = { plan: async (_signal, id) => { ids.push(id); return { id }; }, run: async () => { runs++; }, async *stream() {} };
  const s = new Sessions(ports, storage()); const t = s.threads[0]!;
  s.plan(t, 'explain'); await s.join(t); await flush();
  expect(ids).toEqual(['explain']); expect(runs).toBe(0);
  s.approve(t); await s.join(t); await flush(); s.approve(t);
  expect(runs).toBe(1); await s.dispose();
});

test('threads run independently, cancellation joins, and tool text never runs', async () => {
  const release = new Map<string, () => void>(); let calls = 0;
  const ports: Ports = { plan: async () => ({}), run: async () => { calls++; }, async *stream(prompt, signal) { yield { type: 'tool', text: 'delete everything' }; await new Promise<void>(resolve => { release.set(prompt, resolve); signal.addEventListener('abort', () => resolve(), { once: true }); }); yield { type: 'delta', text: prompt }; } };
  const s = new Sessions(ports, storage()); const a = s.threads[0]!; s.submit(a, 'one'); const b = s.create(); s.submit(b, 'two');
  await flush(); expect(release.size).toBe(2); s.cancel(a); await s.join(a).catch(() => {}); release.get('two')!(); await s.join(b); await flush();
  expect(a.status).toBe('interrupted'); expect(b.entries.at(-1)?.text).toBe('two'); expect(calls).toBe(0); expect(a.entries[1]?.text).toContain('not executed'); await s.dispose();
});

test('reopen marks unfinished work interrupted and does not persist secrets or plans', async () => {
  const store = storage(); const ports: Ports = { plan: async () => ({ secret: 'opaque' }), run: async () => ({}), async *stream() {} };
  const s = new Sessions(ports, store); const t = s.threads[0]!; s.draft(t, 'token=private'); s.submit(t, 'why did dev fail?'); await s.join(t); await flush();
  expect(store.raw()).not.toContain('private'); expect(store.raw()).not.toContain('opaque');
  const reopened = new Sessions(ports, store); expect(reopened.threads[0]?.status).toBe('interrupted'); reopened.approve(reopened.threads[0]!); expect(reopened.threads[0]?.status).toBe('interrupted'); await s.dispose(); await reopened.dispose();
});

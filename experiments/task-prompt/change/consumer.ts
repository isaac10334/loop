// Trusted local experiment, not a sandbox or a durable/multiprocess transaction.
// One Consumer owns one writer and one regular-file object. Do not share that
// object with another writer. Providers are trusted host code, not guest code.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, lstatSync } from 'node:fs';

export type Variant = 'whole' | 'greeting' | 'punctuation';
export type ReadRequest = { kind: 'read-object'; object: 'fixture'; base: string };
export type Tool = { name: string; read(request: ReadRequest, signal: AbortSignal): Promise<string> };
export type Gate = { id: string; purpose: 'read' | 'propose' | 'check' | 'promote'; intent: string };
export type Candidate = { base: string; variant: Variant; before: string; after: string; diff: string };
export type Check = { ok: boolean; detail: string };
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const intent = (value: unknown) => JSON.stringify(value);
function regular(path: string) { if (!lstatSync(path).isFile()) throw Error('fixture must be a regular file'); }
export function filesystemTool(path: string, name = 'direct'): Tool {
  return { name, async read(_request, signal) { signal.throwIfAborted(); regular(path); const value = readFileSync(path, 'utf8'); signal.throwIfAborted(); return value; } };
}
// Second compatible implementation demonstrates substitution, not isolation.
export function bufferedFilesystemTool(path: string): Tool {
  return { name: 'buffered', async read(_request, signal) { signal.throwIfAborted(); regular(path); const value = readFileSync(path).toString('utf8'); signal.throwIfAborted(); return value; } };
}
function output(before: string, variant: Variant): string {
  const value: unknown = JSON.parse(before);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('expected object');
  const object = value as Record<string, unknown>;
  if (object.greeting !== 'hello' || object.punctuation !== '!') throw Error('unexpected fixture');
  if (variant === 'whole' || variant === 'greeting') object.greeting = 'hello, world';
  if (variant === 'whole' || variant === 'punctuation') object.punctuation = '.';
  return JSON.stringify(object, null, 2) + '\n';
}
function check(candidate: Candidate): Check {
  // Independently inspect the complete resulting object; no proposer helper used.
  try {
    if (!['whole', 'greeting', 'punctuation'].includes(candidate.variant)) return { ok: false, detail: 'unknown variant' };
    const before = JSON.parse(candidate.before), after = JSON.parse(candidate.after);
    const keys = Object.keys(before).sort();
    if (JSON.stringify(keys) !== JSON.stringify(Object.keys(after).sort())) return { ok: false, detail: 'keys changed' };
    for (const key of keys) {
      const expected = key === 'greeting' && candidate.variant !== 'punctuation' ? 'hello, world'
        : key === 'punctuation' && candidate.variant !== 'greeting' ? '.' : before[key];
      if (JSON.stringify(after[key]) !== JSON.stringify(expected)) return { ok: false, detail: `unexpected ${key}` };
    }
    return { ok: hash(candidate.before) === candidate.base && before.greeting === 'hello' && before.punctuation === '!', detail: 'independent fixture invariants' };
  } catch { return { ok: false, detail: 'invalid JSON' }; }
}

export class Consumer {
  private readonly controller = new AbortController();
  private pending = new Map<string, Gate>();
  private approved = new Set<string>();
  private running = new Set<Promise<unknown>>();
  private decisions = new Map<string, { payload: string; result: string }>();
  private generations = 0;
  private proposed = new Set<string>();
  private checked = new Set<string>();
  private tool: Tool;
  private toolEpoch = 0;
  constructor(private readonly path: string, tool: Tool = filesystemTool(path)) { this.tool = tool; }
  replaceTool(tool: Tool) { this.alive(); this.tool = tool; this.toolEpoch++; }
  private alive() { this.controller.signal.throwIfAborted(); }
  request(purpose: Gate['purpose'], value: unknown): Gate {
    this.alive(); const bound = purpose === 'read' ? { request: value, provider: this.tool.name, epoch: this.toolEpoch } : value;
    const gate = { id: randomUUID(), purpose, intent: intent(bound) };
    this.pending.set(gate.id, gate); return { ...gate };
  }
  // The trusted caller must present the exact intent to a human before approving.
  approve(gate: Gate): Gate {
    this.alive(); if (intent(this.pending.get(gate.id)) !== intent(gate)) throw Error('stale approval');
    this.approved.add(gate.id); return gate;
  }
  deny(gate: Gate) { this.pending.delete(gate.id); this.approved.delete(gate.id); }
  private consume(gate: Gate, purpose: Gate['purpose'], value: unknown) {
    this.alive(); const original = this.pending.get(gate.id); this.pending.delete(gate.id);
    const approved = this.approved.delete(gate.id);
    if (!approved || !original || original.purpose !== purpose || original.intent !== intent(value) || intent(original) !== intent(gate)) throw Error('denied or stale approval');
  }
  async read(gate: Gate, request: ReadRequest): Promise<string> {
    this.consume(gate, 'read', { request, provider: this.tool.name, epoch: this.toolEpoch }); const provider = this.tool;
    const work = (async () => { const data = await provider.read(request, this.controller.signal); this.alive(); if (hash(data) !== request.base) throw Error('stale read'); return data; })();
    this.running.add(work); try { return await work; } finally { this.running.delete(work); }
  }
  propose(gate: Gate, before: string, variant: Variant = 'whole'): Candidate {
    const request = { base: hash(before), variant }; this.consume(gate, 'propose', request);
    if (!['whole', 'greeting', 'punctuation'].includes(variant)) throw Error('unknown variant');
    const after = output(before, variant);
    const candidate = { ...request, before, after, diff: `--- fixture\n+++ variant/${variant}\n- ${before.trim().replaceAll('\n', '\n- ')}\n+ ${after.trim().replaceAll('\n', '\n+ ')}` };
    this.proposed.add(intent(candidate)); return candidate;
  }
  inspect(gate: Gate, candidate: Candidate): Check {
    this.consume(gate, 'check', candidate); const result = this.proposed.has(intent(candidate)) ? check(candidate) : { ok: false, detail: 'unknown proposal' };
    if (result.ok) this.checked.add(intent({ candidate, result })); return result;
  }
  promote(gate: Gate, requestId: string, candidate: Candidate, result: Check): string {
    const payload = intent({ candidate, result });
    const prior = this.decisions.get(requestId);
    if (prior) return prior.payload === payload ? prior.result : 'key-reuse';
    this.consume(gate, 'promote', { requestId, candidate, result });
    // Recheck independently at the single writer; caller-supplied pass is not evidence.
    let disposition = 'rejected';
    regular(this.path);
    if (result.ok && this.checked.has(intent({ candidate, result })) && check(candidate).ok && hash(readFileSync(this.path, 'utf8')) === candidate.base) {
      writeFileSync(this.path, candidate.after, 'utf8'); this.generations++; disposition = 'committed';
    }
    this.decisions.set(requestId, { payload, result: disposition }); return disposition;
  }
  get generation() { return this.generations; }
  async close() { this.controller.abort(); this.pending.clear(); this.approved.clear(); await Promise.allSettled([...this.running]); }
}
export const digest = hash;

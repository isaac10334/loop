// Repeatable synthetic local comparison, NOT a human study or model benchmark.
// Run: bun experiments/task-prompt/change/measure.ts [iterations]
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Consumer, digest } from './consumer';
const grant = (c: Consumer, purpose: Parameters<Consumer['request']>[0], value: unknown) => c.approve(c.request(purpose, value));
const iterations = Number(Bun.argv[2] ?? 50);
if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 1000) throw Error('iterations must be 1..1000');
const initial = '{"greeting":"hello","punctuation":"!","untouched":42}\n';
const prompt = 'Change the fixture greeting to hello, world and punctuation to a period.';
const dir = mkdtempSync(join(tmpdir(), 'loop-measure-')); const path = join(dir, 'fixture.json');
try {
  let manualMs = 0, assistedMs = 0;
  for (let i = 0; i < iterations; i++) {
    writeFileSync(path, initial); let start = performance.now();
    const object = JSON.parse(readFileSync(path, 'utf8')); object.greeting = 'hello, world'; object.punctuation = '.';
    const manual = JSON.stringify(object, null, 2) + '\n'; writeFileSync(path, manual); JSON.parse(readFileSync(path, 'utf8'));
    manualMs += performance.now() - start;
    writeFileSync(path, initial); start = performance.now(); const c = new Consumer(path);
    const r = { kind: 'read-object' as const, object: 'fixture' as const, base: digest(initial) };
    const before = await c.read(grant(c, 'read', r), r);
    const p = c.propose(grant(c, 'propose', { base: digest(before), variant: 'whole' }), before);
    const result = c.inspect(grant(c, 'check', p), p);
    if (!result.ok || c.promote(grant(c, 'promote', { requestId: 'one', candidate: p, result }), 'one', p, result) !== 'committed' || readFileSync(path, 'utf8') !== manual) throw Error('comparison failed');
    await c.close(); assistedMs += performance.now() - start;
  }
  console.log(JSON.stringify({ iterations, method: 'automated scripted baseline; approvals simulated, no human/model latency', prompt, promptCharacters: prompt.length, promptsPerAssistedRun: 1, approvalGatesPerAssistedRun: 4, manualTotalMs: manualMs, assistedTotalMs: assistedMs, manualMeanMs: manualMs / iterations, assistedMeanMs: assistedMs / iterations }, null, 2));
} finally { rmSync(dir, { recursive: true }); }

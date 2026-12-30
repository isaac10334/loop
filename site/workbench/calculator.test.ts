import { expect, test } from 'bun:test';
import { vectors, Runner } from './calculator';

test('signed vectors preserve order and reject malformed or oversized files', () => {
  expect(vectors('4 → 13\n-3 -> -8\n')).toEqual([{ input:4, expected:13 }, { input:-3, expected:-8 }]);
  for (const file of ['', '4 -> 1.5', '0 -> 2147483648', '-2147483649 -> 0', '4 -> 5\n'.repeat(65)])
    expect(() => vectors(file)).toThrow();
});

test('a revoked grant cannot publish its result or overwrite a later run', () => {
  const original = globalThis.Worker;
  const events: string[] = [];
  const pending: (() => void)[] = [];
  class Fake {
    onmessage!: (event: unknown) => void;
    terminate() { events.push('terminated'); }
    postMessage({id}:{id:number}) {
      const deliver = this.onmessage;
      pending.push(() => deliver({ data: { id, result: {outputs:[id]} } }));
    }
  }
  const runner = new Runner(['pinned/preview.js']);
  try {
    globalThis.Worker = Fake as unknown as typeof Worker;
    const job = { language:'js', source:'', inputs:[1] } as const;
    runner.run({ ...job, inputs:[1] }, () => events.push('old'));
    runner.stop();
    runner.run({ ...job, inputs:[1] }, () => events.push('new'));
    pending[1]!();
    pending[0]!();
    pending[1]!();
    expect(events).toEqual(['terminated', 'new']);
  } finally {
    runner.stop();
    globalThis.Worker = original;
  }
});

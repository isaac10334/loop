import { expect, test } from 'bun:test';
import type { Build, CloudPanel } from '../../../tooling/cloud-compiler/contract.js';
import { evaluate, reviewTable, type Domain } from './table.js';
import { sha256 } from './timeline.js';

const digest = 'a'.repeat(64);
function oracle(domain: Domain, rule: number) {
  return async ([version, n, ...extra]: Uint8Array) => {
    const count = domain === 'surface' ? 3 : 33;
    return version === 1 && n !== undefined && n < count && !extra.length
      ? Uint8Array.of(1, domain === 'surface' ? (n + rule) % 3 : Number(n >= rule))
      : new Uint8Array();
  };
}
for (const domain of ['surface', 'flow'] as const)
  for (const rule of [1, 2] as const)
    test(`export ${domain} ${rule}: all rows, no executable or grants`, async () => {
      const observed: number[][] = [];
      const call = oracle(domain, rule),
        count = domain === 'surface' ? 3 : 33;
      const result = await evaluate(
        domain,
        digest,
        async (input) => {
          observed.push([...input]);
          return call(input);
        },
        new AbortController().signal,
      );
      expect(result).toEqual({
        version: 1,
        type: domain,
        rules: rule,
        component: digest,
        table: Array.from({ length: count }, (_, i) =>
          domain === 'surface' ? (i + rule) % 3 : Number(i >= rule),
        ),
      });
      expect(observed).toHaveLength(count + 5);
      expect(observed.slice(count)).toEqual([[], [1], [2, 0], [1, count], [1, 0, 0]]);
    });
test('reject a foreign contract, off-by-one policy, trailing data and cancelled final call', async () => {
  const abort = new AbortController(),
    invoke = oracle('flow', 2);
  await expect(evaluate('flow', digest, oracle('surface', 2), abort.signal)).rejects.toThrow(
    'Invalid flow response',
  );
  await expect(evaluate('flow', digest, oracle('flow', 3), abort.signal)).rejects.toThrow('reviewed policy');
  await expect(
    evaluate('flow', digest, async (input) => invoke(input.slice(0, 2)), abort.signal),
  ).rejects.toThrow('Malformed');
  await expect(
    evaluate(
      'flow',
      digest,
      async (input) => {
        if (input.length === 3) abort.abort(Error('cancelled'));
        return invoke(input);
      },
      abort.signal,
    ),
  ).rejects.toThrow('cancelled');
});

// Drive the DOM adapter through its actual callbacks, without compiling a guest.
// In production the starter can replace the draft without firing an input event.
for (const interruption of [
  'programmatic',
  'edit',
  'selection',
  'compiler',
  'during invoke',
  'close',
] as const)
  test(`late probe after ${interruption} cannot enable export`, async () => {
    const entered = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    let disposed = 0;
    const probe = { onclick: async () => {} },
      save = { disabled: false },
      status = { textContent: '' };
    const nodes: Record<string, unknown> = {
      select: { value: 'surface' },
      '[data-probe]': probe,
      '[data-export]': save,
      '[data-pack]': {},
      '[data-file]': {},
      '[data-use]': {},
      '[data-import-status]': {},
      'p[role]': status,
    };
    const root = {
      append() {},
      ownerDocument: { createElement: () => ({ querySelector: (key: string) => nodes[key], remove() {} }) },
    } as unknown as HTMLElement;
    const port = {
      async open() {
        if (interruption !== 'during invoke') {
          entered.resolve();
          await resume.promise;
        }
        return {
          async invoke(input: Uint8Array) {
            if (interruption === 'during invoke') {
              entered.resolve();
              await resume.promise;
            }
            return oracle('surface', 1)(input);
          },
          dispose: async () => {
            disposed++;
          },
        };
      },
    } satisfies Pick<CloudPanel, 'open'>;
    const editor = Object.assign(new EventTarget(), { value: 'draft' }) as HTMLTextAreaElement;
    let job = {
      id: 'a',
      digest,
      pins: {},
      status: 'succeeded',
      source_sha256: await sha256(editor.value),
    } as Build;
    const panel = reviewTable(root, port, () => job, editor);
    panel.update();
    const checking = probe.onclick();
    await entered.promise;
    if (interruption === 'programmatic') editor.value = 'starter';
    if (interruption === 'edit') editor.dispatchEvent(new Event('input'));
    if (interruption === 'selection')
      for (const id of ['b', 'a']) {
        job = { ...job, id };
        panel.update();
      }
    if (interruption === 'compiler') {
      job = { ...job, pins: { driver: 'new', parser: 'same', wasmtime: 'same' } };
      panel.update();
    }
    if (interruption === 'close' || interruption === 'during invoke') {
      expect(panel.busy).toBe(true);
      const detached = probe.onclick;
      panel.dispose();
      expect(probe.onclick).toBeNull();
      await detached();
      expect(panel.busy).toBe(false);
      if (interruption === 'during invoke') expect(disposed).toBe(1);
    }
    resume.resolve();
    await checking;
    expect(disposed).toBe(1);
    expect(save.disabled).toBe(true);
    expect(status.textContent).toBe('');
    if (interruption !== 'close') panel.dispose();
  });

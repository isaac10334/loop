import { expect, test } from 'bun:test';
import { buildGuest, guestSource, type Gain, type GuestLanguage } from './build.js';
import { decodeResult, encodeRequest, type InterpretRequest } from './contract.js';

for (const language of ['rust', 'typescript'] as const) {
  test(`${language}: only the reviewed source constant changes`, async () => {
    const first = await guestSource(language, 1);
    const second = await guestSource(language, 2);
    expect(first).toContain(' = 1');
    expect(second).toBe(first.replace(' = 1', ' = 2'));
  });
}

test('unreviewed edits fail before staging or compiler selection', async () => {
  for (const gain of [0, 3, '1', NaN, null, '1; arbitrary code']) {
    await expect(buildGuest({ root: '', language: 'rust', gain: gain as Gain })).rejects.toThrow('E_GUEST_GAIN');
  }
  await expect(buildGuest({ root: '', language: '../x' as GuestLanguage, gain: 1 })).rejects.toThrow('E_GUEST_LANGUAGE');
  const controller = new AbortController();
  controller.abort(Error('revoked'));
  await expect(buildGuest({ root: '', language: 'typescript', gain: 1, signal: controller.signal })).rejects.toThrow('revoked');
});

test('interpret admits only finite numeric requests and single numeric responses', () => {
  const valid = { op: 'interpret', base: -2.25, delta: 4.5 } as const;
  expect(JSON.parse(encodeRequest(valid))).toEqual(valid);
  for (const input of [{ ...valid, op: 'write' }, { ...valid, delta: '2' }, { ...valid, base: Infinity },
    { ...valid, grant: true }, { ...valid, delta: NaN }, null]) {
    expect(() => encodeRequest(input as InterpretRequest)).toThrow('E_INTERPRET_REQUEST');
  }
  const bytes = (text: string) => new TextEncoder().encode(text);
  expect(decodeResult(bytes('{"value":1.25}'))).toEqual({ value: 1.25 });
  for (const message of ['{}', '{"value":"1"}', '{"value":1e999}', '{"value":2,"write":true}', 'null', '']) {
    expect(() => decodeResult(bytes(message))).toThrow();
  }
  expect(() => decodeResult(new Uint8Array([0xff]))).toThrow();
});

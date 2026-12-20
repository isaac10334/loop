import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { compileWat, workerPins } from './compiler';

const missing = join(import.meta.dir, 'missing-tool');
const absent = { wasmtime: missing, parser: missing, driver: missing };
const fresh = () => new AbortController().signal;

test('rejects before looking up tools; bounds UTF-8, not just UTF-16', async () => {
  const check = (source: string) => compileWat(source, absent, fresh());
  expect(await check('')).toEqual({ code: 'malformed' });
  expect(await check('\ud800')).toEqual({ code: 'malformed' });
  expect(await check('\0asm\r\0\x01\0')).toEqual({ code: 'malformed' });
  expect(await check('a'.repeat(65537))).toEqual({ code: 'source-limit' });
  expect(await check('é'.repeat(32769))).toEqual({ code: 'source-limit' });
  expect(await check('é'.repeat(32768))).toEqual({ code: 'dependency' });
  expect(await compileWat('(component)', absent, AbortSignal.abort('PRIVATE'))).toEqual({ code: 'cancelled' });
});

test('missing tools do not expose local paths or resolve via PATH', async () => {
  expect(await compileWat('(component)', absent, fresh())).toEqual({ code: 'dependency' });
  await expect(workerPins({ ...absent, wasmtime: 'wasmtime' })).rejects.toThrow(/^dependency$/);
});

// Opt in only on an offline, provisioned worker. Do not discover tools from PATH.
const installed = test.skipIf(process.env.LOOP_WAT_TEST !== '1');
const tools = {
  wasmtime: process.env.LOOP_WAT_WASMTIME ?? '',
  parser: process.env.LOOP_WAT_PARSER ?? '',
  driver: process.env.LOOP_WAT_DRIVER ?? '',
};
const echo = async () => (await Bun.file(join(import.meta.dir, '../../crates/loop-cloud/tests/echo.wat')).text()).replaceAll('\r\n', '\n');
function increment(source: string) {
  const marker = '      i32.const 0 local.get 0 i32.store';
  return source.replace(marker, '      local.get 1 if local.get 0 local.get 0 i32.load8_u i32.const 1 i32.add i32.store8 end\n' + marker);
}

installed('fixed tools compile original and edited input into distinct known Component bytes', async () => {
  const pins = await workerPins(tools);
  expect(pins.parser).toBe('511b0edeec2acef18fc631f3992011c0d04e862778d99e414ff795228ecc2f8d');
  const source = await echo();
  for (const [text, hash] of [
    [source, '2563fc0510e99c9dd1f7371239d629df055a9c3bdaacc0740aff80cf45213f81'],
    [increment(source), '0357b75a16f3504cc64f83651b5be511a478dc8f74dedba285bacd18fd37eb3c'],
  ]) {
    const result = await compileWat(text, tools, fresh());
    expect('bytes' in result ? Bun.SHA256.hash(result.bytes, 'hex') : result).toEqual(hash);
  }
}, 50000);

installed('only one-based coordinates escape malformed input, and core modules fail closed', async () => {
  const bad = increment(await echo()).replace('i32.add ', 'i32.ad ');
  expect(await compileWat(bad, tools, fresh())).toEqual({ code: 'malformed', line: 7, column: 70 });
  expect(await compileWat('(module)', tools, fresh())).toEqual({ code: 'malformed' });
}, 50000);

installed('a whole 64 KiB reaches the driver without truncation', async () => {
  const source = '(component)'.padStart(65536, ' ');
  expect(await compileWat(source, tools, fresh())).toEqual({ bytes: Uint8Array.of(0, 97, 115, 109, 13, 0, 1, 0) });
}, 25000);

installed('wrong tool fails closed; cancellation during pinning drops any output', async () => {
  expect(await compileWat('(component)', { ...tools, driver: tools.parser }, fresh())).toEqual({ code: 'dependency' });
  const controller = new AbortController();
  const pending = compileWat('(component)', tools, controller.signal);
  controller.abort('PRIVATE');
  expect(await pending).toEqual({ code: 'cancelled' });
}, 25000);

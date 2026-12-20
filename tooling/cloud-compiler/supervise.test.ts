import { expect, test } from 'bun:test';
import { supervise } from './supervise';

const encode = (text: string) => new TextEncoder().encode(text);
const header = Uint8Array.of(0, 97, 115, 109, 13, 0, 1, 0);
function stream(...chunks: Uint8Array<ArrayBuffer>[]) {
  return new ReadableStream<Uint8Array<ArrayBuffer>>({ start(control) {
    for (const chunk of chunks) control.enqueue(chunk);
    control.close();
  } });
}
function completed(code: number, out: Uint8Array<ArrayBuffer>[], err: Uint8Array<ArrayBuffer>[] = []) {
  return supervise({ stdout: stream(...out), stderr: stream(...err), exited: Promise.resolve(code),
    exitCode: code, kill() { throw Error('already exited'); } }, new AbortController().signal, 1000);
}

test('binary cap is inclusive and independent of pipe chunk boundaries', async () => {
  const rest = new Uint8Array(131072 - header.byteLength);
  const result = await completed(0, [header, rest]);
  expect('bytes' in result && result.bytes.byteLength).toBe(131072);
  expect(await completed(0, [header, rest, Uint8Array.of(0)])).toEqual({ code: 'output-limit' });
  expect(await completed(2, [], [rest, header, Uint8Array.of(1)])).toEqual({ code: 'output-limit' });
  expect(await completed(0, [header.subarray(0, 7)])).toEqual({ code: 'malformed' });
});

test('private compiler and runtime text never leaves the supervisor', async () => {
  const secret = encode('PRIVATE line: 2, col: 19, Error: timed out after deadline');
  expect(await completed(2, [], [secret])).toEqual({ code: 'malformed' });
  expect(await completed(2, [header], [secret])).toEqual({ code: 'dependency' });
  expect(await completed(0, [header], [secret])).toEqual({ code: 'dependency' });
  expect(await completed(1, [], [secret])).toEqual({ code: 'dependency' });
  expect(await completed(3, [], [secret])).toEqual({ code: 'resource-limit' });
  expect(await completed(3, [], [encode('Error: timed out after deadline has elapsed')])).toEqual({ code: 'timeout' });
});

for (const code of ['timeout', 'cancelled', 'output-limit'] as const) {
  test(`${code} kills once, joins child exit and ignores partial bytes`, async () => {
    let resolveExit!: (status: number) => void;
    const exited = new Promise<number>(resolve => { resolveExit = resolve; });
    let reaped = false;
    const kills: unknown[] = [];
    const controller = new AbortController();
    const result = supervise({
      stdout: code === 'output-limit' ? stream(header, new Uint8Array(131072)) : stream(header),
      stderr: stream(), exited, exitCode: null,
      kill(signal) {
        kills.push(signal);
        setTimeout(() => { reaped = true; resolveExit(1); }, 5);
      },
    }, controller.signal, code === 'timeout' ? 10 : 1000);
    if (code === 'cancelled') controller.abort('PRIVATE');
    expect(await result).toEqual({ code });
    expect(kills).toEqual(['SIGKILL']);
    expect(reaped).toBe(true);
  });
}

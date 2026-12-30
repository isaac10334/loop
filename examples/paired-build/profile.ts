export const source = '(module (func (export "answer") (result i32) i32.const 42))';
export const artifactDigest = 'ccf59f0f7a7625ee380ed228905aadfa11072ac14cea1c53d1e7f3953d4d48c6';
export const review = [
  'Personal Node · answer-v1 · one job per database',
  'Only file: answer.wat (UTF-8, no trailing newline)',
  source,
  'No dependencies, secrets, grants or fees. Trusted native wasm-tools 1.263.0 parse → core Wasm.',
  'One worker, 1 s lease, 10 s run window, 4096 byte limit per input/output.',
  'The relay can read the public fixture. The desktop keeps source and output in SQLite until owner cleanup.',
  'Expected 39 bytes, SHA-256 ' + artifactDigest,
].join('\n');

export type Route = 'direct' | 'relay';

export function encode(bytes: number[] | Uint8Array) {
  return btoa(String.fromCharCode(...bytes));
}

export function endpoint(pin: string) {
  const id = Array.from(atob(pin), c => c.charCodeAt(0));
  if (id.length !== 32 || encode(id) !== pin) throw Error('Invalid endpoint');
  return id;
}

export function offer(route: Route) {
  return JSON.stringify(['answer-v1', route]);
}

export function submission(route: Route) {
  return JSON.stringify(['submit', route, review]);
}

export function inspection(id: string) {
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw Error('Invalid run');
  return JSON.stringify(['inspect', id]);
}

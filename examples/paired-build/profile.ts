export const source = '(module (func (export "answer") (result i32) i32.const 42))';
export const artifactDigest = 'ccf59f0f7a7625ee380ed228905aadfa11072ac14cea1c53d1e7f3953d4d48c6';
export const review = [
  'Personal Node · answer-v1 · one job per database',
  'Only file: answer.wat (UTF-8, no trailing newline)',
  source,
  'No dependencies, secrets, grants or fees. Trusted native wasm-tools 1.263.0 parse → core Wasm.',
  'One worker, 1 s lease, 10 s run window, 4096 byte limit per input/output.',
  'The local relay can read this public fixture. The desktop keeps source and output in SQLite until owner cleanup.',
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

// A single out-of-band code pins both the transport and the application.
export function splitCode(code: string) {
  const parts = code.split('|');
  if (parts.length !== 2 || !/^[a-f0-9]{64}(:[1-9]\d{0,4})?$/.test(parts[0])) throw Error('Bad pairing code');
  endpoint(parts[1]);
  return { ticket: parts[0], pin: parts[1] };
}

// The guide checks the route before opening a connection to a pasted pin.
export function guideCode(code: string, route: Route) {
  if (!code.startsWith(route + '-')) throw Error('Choose the same route on both devices and copy the entire code.');
  try { return splitCode(code.slice(route.length + 1).replace(/^recover-/, '')); }
  catch { throw Error('Check the full code, including the vertical bar.'); }
}

export function offer(route: Route) {
  return JSON.stringify(['answer-v1', route]);
}

export function submission(route: Route) {
  return JSON.stringify(['submit', route, review]);
}

export function inspection(id: string) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw Error('Check the full run ID.');
  return JSON.stringify(['inspect', id]);
}

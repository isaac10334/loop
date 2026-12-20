import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export type CompilerTools = Readonly<{ wasmtime: string; parser: string; driver: string }>;

// Wasmtime 33.0.0 (Windows x64), jco 1.15.2 obj/wasm-tools.core.wasm,
// and `wasm-tools parse driver.wat -o driver.wasm` with wasm-tools 1.263.0.
const expected = {
  wasmtime: [32_815_104, 'f0c4bc5dacd3b94e792ac2aaaa5d57720ec493dfbaef2d0bf57b37e1c029e832'],
  parser: [2_420_670, '511b0edeec2acef18fc631f3992011c0d04e862778d99e414ff795228ecc2f8d'],
  driver: [753, 'f3124b49c0ed14e0d3896d6efb3c22d27635a00ff6e512e3e4eee9904433b530'],
} as const;

async function digest(path: string, size: number, signal?: AbortSignal) {
  if (!isAbsolute(path) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path))) throw Error();
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== size) throw Error();
    const hash = new Bun.SHA256();
    const buffer = new Uint8Array(Math.min(2 * 1024 * 1024, size));
    for (let remaining = size; remaining > 0;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(buffer, 0, Math.min(remaining, buffer.length));
      if (!bytesRead) throw Error();
      hash.update(buffer.subarray(0, bytesRead));
      remaining -= bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await file.close();
  }
}

/** Return measured SHA-256 hex pins, never paths. Requires immutable worker-owned local files. */
export async function workerPins({ wasmtime, parser, driver }: CompilerTools, signal?: AbortSignal) {
  const paths = { wasmtime, parser, driver };
  const pins = { wasmtime: '', parser: '', driver: '' };
  try {
    for (const key of ['wasmtime', 'parser', 'driver'] as const) {
      signal?.throwIfAborted();
      const [size, hash] = expected[key];
      pins[key] = await digest(paths[key], size, signal);
      if (pins[key] !== hash) throw Error();
    }
    return pins;
  } catch {
    throw Error('dependency');
  }
}

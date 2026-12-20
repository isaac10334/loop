import { isDeepStrictEqual } from 'node:util';
import type { compileWat, workerPins } from './compiler';
import type { AttemptRef, CompilerPins, Lease } from './contract';

export interface WorkerOptions {
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  /** Trusted harness only. Renewal continues until resolution or loss of this attempt. */
  afterUpload?: (ref: AttemptRef, digest: string, signal: AbortSignal) => Promise<void>;
}

export interface Boundary {
  pins: (...args: Parameters<typeof workerPins>)=>Promise<CompilerPins>;
  compile: typeof compileWat;
  request: (url: string, init: BunFetchRequestInit) => Promise<Response>;
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
}

class Shutdown extends Error {}
type Step = 'claim' | 'renew' | 'upload' | 'commit' | 'fail';

async function readLease(response: Response, pins: CompilerPins): Promise<Lease> {
  // Allow a fully JSON-escaped 64 KiB source, plus bounded metadata.
  const buffer = new Uint8Array(400 * 1024);
  let n = 0;
  if (!response.body || Number(response.headers.get('content-length')) > buffer.length) throw Error();
  for await (const chunk of response.body) {
    if (chunk.length > buffer.length - n) throw Error();
    buffer.set(chunk, n);
    n += chunk.length;
  }
  const lease: Lease = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, n)));
  const { id, generation, proof, source, source_sha256, renew_ms } = lease;
  if (typeof id !== 'string' || !id.length || id.length > 256 ||
      typeof proof !== 'string' || !proof.length || proof.length > 1024 ||
      !Number.isSafeInteger(generation) || generation < 0 ||
      !Number.isInteger(renew_ms) || renew_ms < 1500 || renew_ms > 3000 ||
      typeof source !== 'string' || Buffer.byteLength(source) > 65536 || /[\ud800-\udfff]/u.test(source) ||
      Bun.SHA256.hash(source, 'hex') !== source_sha256 ||
      !isDeepStrictEqual(lease.pins,pins)) throw Error();
  return lease;
}

/** Internal test seam. One slot owns the compiler through cancellation and cleanup. */
export async function dispatch({ env = process.env, signal = new AbortController().signal, afterUpload }: WorkerOptions, io: Boundary) {
  const { LOOP_COMPILER_URL: origin, LOOP_COMPILER_WORKER: worker, LOOP_COMPILER_TOKEN: token } = env;
  const port = origin && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin)?.[1];
  if (!port || +port > 65535 || !worker || !/^[\w.-]{1,64}$/.test(worker) ||
      !token || token.length > 1024 || !/^[\w.~+\/-]+=*$/.test(token)) throw new Shutdown('compiler configuration');
  const tools = { wasmtime: env.LOOP_WAT_WASMTIME ?? '', driver: env.LOOP_WAT_DRIVER ?? '', parser: env.LOOP_WAT_PARSER ?? '' };
  if (signal.aborted) return;
  let pins: CompilerPins;
  try {
    pins = await io.pins(tools, signal);
  } catch {
    if (signal.aborted) return;
    throw new Shutdown('compiler dependency');
  }

  async function post(step: Step, fields: object, active: AbortSignal) {
    active.throwIfAborted();
    const deadline = AbortSignal.any([active, AbortSignal.timeout(1800)]);
    const response = await io.request(`${origin}/api/v1/compiler/${step}`, {
      method: 'POST', redirect: 'error', proxy: '', credentials: 'omit', verbose: false,
      decompress: false, keepalive: false, signal: deadline,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ worker, ...fields }),
    });
    try {
      if (response.status === 401 || response.status === 403) throw new Shutdown('compiler authorization');
      if (response.status === 204) return;
      if (step === 'claim' && response.status === 200) return await readLease(response, pins);
      throw Error(); // stale or uncertain: never retry a transition or turn it into fail
    } finally {
      void response.body?.cancel().catch(() => {});
    }
  }

  async function attempt({ id, generation, proof, source, renew_ms }: Lease) {
    const ref: AttemptRef = { id, generation, proof };
    const stop = new AbortController();
    const active = AbortSignal.any([signal, stop.signal]);
    let fatal: Shutdown | undefined;
    let tail = Promise.resolve();
    // Fence queued renewals and foreground transitions before releasing the slot.
    function transition(step: Exclude<Step, 'claim'>, fields: object = {}) {
      return tail = tail.then(async () => {
        if (active.aborted) return;
        try {
          await post(step, { ...ref, ...fields }, active);
          if (step === 'commit' || step === 'fail') stop.abort();
        } catch (error) {
          if (error instanceof Shutdown) fatal = error;
          stop.abort();
        }
      });
    }
    const renewing = (async () => {
      while (!active.aborted) {
        await io.wait(renew_ms, active);
        if (!active.aborted) await transition('renew');
      }
    })();
    try {
      const result = await io.compile(source, tools, active);
      if ('code' in result) {
        const { code, line, column } = result;
        // The fixture also reports an unreaped child as dependency. Never reuse that slot.
        if (code === 'dependency') throw new Shutdown('compiler dependency');
        if (code !== 'timeout' && code !== 'cancelled') await transition('fail', { error: { code, line, column } });
      } else if (!active.aborted && result.bytes.length <= ('profile' in pins ? 192 : 128) * 1024) {
        const digest = Bun.SHA256.hash(result.bytes, 'hex');
        await transition('upload', { bytes_base64: Buffer.from(result.bytes).toString('base64'), digest });
        if (!active.aborted && afterUpload) {
          const lost = new Promise<void>(resolve => active.addEventListener('abort', () => resolve(), { once: true }));
          await Promise.race([afterUpload({ ...ref }, digest, active), lost]);
        }
        if (!active.aborted) await transition('commit', { digest });
      }
    } finally {
      stop.abort();
      await renewing;
    }
    if (fatal) throw fatal;
  }

  while (!signal.aborted) {
    let lease;
    try {
      lease = await post('claim', { pins }, signal);
    } catch (error) {
      if (error instanceof Shutdown) throw error;
    }
    if (signal.aborted) return;
    if (lease) await attempt(lease);
    else await io.wait(250, signal);
  }
}

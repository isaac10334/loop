import { setTimeout as delay } from 'node:timers/promises';
import { compileWat, workerPins } from './compiler';
import { dispatch, type WorkerOptions } from './dispatch';

export type { WorkerOptions };

/** Trusted local tools and control plane only. Abort to drain; authorization or dependency failure stops the worker. */
export function runWorker(options: WorkerOptions = {}): Promise<void> {
  return dispatch(options, {
    pins: workerPins, compile: compileWat, request: fetch,
    wait: (ms, signal) => delay(ms, undefined, { signal }).catch(() => {}),
  });
}

if (import.meta.main) {
  if (process.argv.length !== 2) process.exit(1);
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  try {
    await runWorker({ signal: controller.signal });
  } catch {
    // Do not print exception details, credentials, source, proofs or local paths.
    process.exit(1);
  }
}

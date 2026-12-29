// The caller supplies a trusted digest separately from the mutable browser cache.
// Each build owns one worker. A cancelled build cannot publish into another call.
export async function acquireValidator(sha256) {
  const entry = await (await caches.open('tools')).match('/kit');
  if (!entry) throw Error('missing toolchain');
  const { worker, assets } = await entry.json();
  const script = new Blob([worker], { type: 'text/javascript' });
  if (new Uint8Array(await crypto.subtle.digest('SHA-256', await script.arrayBuffer())).toHex() !== sha256)
    throw Error('stale toolchain');
  const url = URL.createObjectURL(script);
  const lifetime = new AbortController();
  return {
    workerBytes: script.size,
    async build({ source, helper, count }, { signal, onCompiling } = {}) {
      const stop = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30000), ...(signal ? [signal] : [])]);
      stop.throwIfAborted();
      const thread = new Worker(url, { type: 'module' });
      try {
        return await new Promise((resolve, reject) => {
          stop.onabort = () => reject(stop.reason);
          thread.onerror = event => reject(Error(event.message + ' line ' + event.lineno));
          thread.onmessage = event => {
            if (event.data.stage === 'compiling') {
              try { onCompiling?.(); } catch (error) { reject(error); }
            } else resolve(event.data);
          };
          thread.postMessage({ assets, source, helper, count });
        });
      } finally {
        stop.onabort = null;
        thread.terminate();
      }
    },
    dispose() {
      lifetime.abort();
      URL.revokeObjectURL(url);
    },
  };
}

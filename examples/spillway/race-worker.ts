import { Ledger } from './ledger.js';
self.onmessage = (event: MessageEvent<{ file: string; world: string; gate: SharedArrayBuffer }>) => {
  const { file, world, gate } = event.data;
  const signal = new Int32Array(gate);
  postMessage('ready');
  Atomics.wait(signal, 0, 0);
  try {
    const ledger = new Ledger(file, 1, world);
    ledger.close();
    postMessage('won');
  } catch (e) {
    postMessage(e instanceof Error ? e.message : 'unknown');
  }
};

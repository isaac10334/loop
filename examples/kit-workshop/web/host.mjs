import { palette } from 'workshop-palette';
import { instantiate } from './guest.js';

// Jco's JS instantiation object uses unversioned import names. The reviewed
// app pin and its WIT, not a name lookup here, identify the exact interfaces.
export async function frame(load) {
  const provider = palette(key => key === 'exposure' ? 17 : undefined);
  let rgb;
  function submit(commands) {
    if (rgb || commands.map(c => c.tag).join() !== 'write,write,dispatch,draw') {
      throw Error('unexpected batch');
    }
    rgb = commands[0].val.data.slice(8, 11);
  }
  function trap() { throw Error('WASI unavailable'); }
  const wasi = new Proxy({}, { get: () => trap });
  const guest = await instantiate(load, new Proxy({
    'filter:tones/palette': provider,
    'loopkit:runtime/gpu': { submit },
  }, { get: (bindings, id) => id.startsWith('wasi:') ? wasi : bindings[id] }));
  const result = guest.application.frame({
    sequence: 0n, elapsedUs: 0n, width: 19, height: 11, keys: [],
  });
  if (provider.retired() !== 1 || !rgb || rgb.length !== 3 || !rgb.every((v, i) => v === result[i])) {
    throw Error('bad retirement or upload');
  }
  return [...result];
}

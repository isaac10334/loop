// One job, one fresh 128 MiB guest. Verify the entire local snapshot before
// importing a single byte of emulator code. No fallback to a network source.
import { readKit } from './vm-kit';

async function load() {
  const bytes = await readKit();
  if (!bytes) throw Error('Install the local VM kit first.');
  let start = 0;
  function take(length) {
    const part = bytes.slice(start, start + length);
    start += length;
    return part;
  }
  const url = URL.createObjectURL(new Blob([take(360995)], {type: 'text/javascript'}));
  try {
    const { V86 } = await import(url);
    return { V86, wasm: take(1956381), bios: take(131072), vga: take(36352),
      kernel: take(2200064), ram: bytes.slice(start) };
  } finally { URL.revokeObjectURL(url); }
}

function encode(request) {
  const { language, source, inputs } = request;
  if (!['wat', 'lua', 'dc'].includes(language) || typeof source !== 'string' ||
      source.length > 16384 || /[\0\ud800-\udfff]/u.test(source)) throw Error('Expected WAT, Lua or dc source up to 16 KiB.');
  const bytes = new TextEncoder().encode(source);
  if (!bytes.length || bytes.length > 16384) throw Error('Use 1 to 16384 bytes of source.');
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > 64 || inputs.some(x => x !== (x | 0)))
    throw Error('Expected 1 to 64 signed 32-bit inputs.');
  const payload = btoa(String.fromCharCode(...bytes));
  const args = language === 'wat' ? '' : ' ' + inputs.join(',');
  return [language.toUpperCase(), bytes.length, payload].join(' ') + args + '\n';
}

function decode(line, request) {
  if (!/^(OK|ERR) [A-Za-z0-9+/]+=*$/.test(line)) throw Error('Invalid VM reply.');
  const bytes = Uint8Array.from(atob(line.slice(line.indexOf(' ') + 1)), c => c.charCodeAt(0));
  const text = () => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (line.startsWith('ERR ')) throw Error(text().slice(0, 2048));
  if (request.language === 'wat') {
    // Untrusted bytes. The caller must apply the same import/profile gate as the direct path.
    if (!bytes.length || bytes.length > 32768) throw Error('Invalid compiler output size.');
    return { core: bytes, tool: 'WABT 1.0.32 · Linux i386' };
  }
  const outputs = JSON.parse(text());
  if (!Array.isArray(outputs) || outputs.length !== request.inputs.length || outputs.some(x => x !== (x | 0)))
    throw Error('Invalid VM test results.');
  const tool = request.language === 'lua' ? 'Lua 5.4.4' : 'GNU dc 1.07.1';
  return { outputs, tool: tool + ' · Linux i386' };
}

self.onmessage = async ({ data: { id, request } }) => {
  self.onmessage = null;
  let done = false;
  function finish(message) {
    if (done) return;
    done = true;
    self.postMessage({ id, ...message });
    self.close();
  }
  self.onunhandledrejection = () => finish({ error: 'VM startup failed. Check the local image.' });
  setTimeout(() => finish({ error: 'VM time limit reached.' }), 58000);
  try {
    const command = encode(request);
    const { V86, wasm, bios, vga, kernel, ram } = await load();
    const vm = new V86({
      wasm_fn: async imports => (await WebAssembly.instantiate(wasm, imports)).instance.exports,
      bios: { buffer: bios }, vga_bios: { buffer: vga },
      bzimage: { buffer: kernel }, initrd: { buffer: ram },
      cmdline: 'console=ttyS0,115200 quiet loglevel=0 rdinit=/init panic=-1',
      memory_size: 128 * 1024 * 1024,
      autostart: true, disable_keyboard: true, disable_mouse: true, disable_speaker: true,
      // No network backend, relay, shared filesystem, terminal or persisted state.
    });
    let ready = false, line = '', count = 0;
    vm.add_listener('serial0-output-byte', byte => {
      if (done) return;
      if (++count > 100000) return finish({ error: 'VM serial output exceeded its limit.' });
      if (byte === 13) return;
      if (byte !== 10) {
        line += String.fromCharCode(byte);
        return;
      }
      const message = line;
      line = '';
      if (!ready) {
        if (message === 'READY') {
          ready = true;
          // Linux's raw serial input queue is smaller than the largest source.
          let offset = 0;
          function send() {
            vm.serial0_send(command.slice(offset, offset + 512));
            offset += 512;
            if (!done && offset < command.length) setTimeout(send, 35);
          }
          send();
        }
        return;
      }
      try { finish({ result: decode(message, request) }); }
      catch (error) { finish({ error: String(error) }); }
    });
  } catch (error) { finish({ error: String(error) }); }
};

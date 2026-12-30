import { $init, tools } from '../../node_modules/@bytecodealliance/jco/obj/wasm-tools.js';

export const watVersion = '1.15.2';
export const watContract = 'package loop:playground; world calculator { export transform: func(value: s32) -> s32; }';

function assemble(source: string) {
  try {
    return tools.parse(source);
  } catch (error) {
    // This pinned wasm-tools reports zero-based UTF-8 offsets inside a Wast error.
    const message = String(error);
    const location = /Text \{ line: (\d+), col: (\d+)/.exec(message);
    const line = Number(location?.[1] ?? 0) + 1;
    const bytes = new TextEncoder().encode(source.split('\n')[line - 1] ?? '');
    const column = new TextDecoder().decode(bytes.subarray(0, Number(location?.[2] ?? 0))).length + 1;
    const reason = /kind: Custom\("([^"]+)"/.exec(message)?.[1] ?? 'Invalid WebAssembly text';
    throw Object.assign(Error(`Line ${line}, column ${column}: ${reason}`), { line, column });
  }
}

// Only walk validated modules. Restrict the type section to one scalar signature
// (no GC types), and keep allocation, start functions and injected Component
// metadata out of this arithmetic world. The worker owns the execution deadline.
function checkProfile(module: WebAssembly.Module, bytes: Uint8Array) {
  if (WebAssembly.Module.imports(module).length) throw Error('Imports denied. Use a self-contained transform.');
  const exports = WebAssembly.Module.exports(module);
  if (exports.length !== 1 || exports[0]?.kind !== 'function' || exports[0].name !== 'transform')
    throw Error('Export only the function "transform" (param i32) (result i32).');

  let cursor = 8;
  function size() {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = bytes[cursor++]!;
      value |= (byte & 127) << shift;
      if (byte < 128) return value;
    }
    throw Error('Invalid section size.');
  }
  while (cursor < bytes.length) {
    const id = bytes[cursor++]!;
    const length = size();
    const end = cursor + length;
    if (id === 0) {
      const nameLength = size();
      if (new TextDecoder().decode(bytes.subarray(cursor, cursor + nameLength)) !== 'name')
        throw Error('Custom metadata denied.');
    } else if (id === 1) {
      const type = [1, 0x60, 1, 0x7f, 1, 0x7f];
      if (length !== type.length || type.some((byte, index) => bytes[cursor + index] !== byte))
        throw Error('Use only (param i32) (result i32) functions.');
    } else if (![3, 7, 10].includes(id)) {
      throw Error('Use only arithmetic functions. Memory, tables, globals and startup code are denied.');
    }
    cursor = end;
  }
}

/** Call inside a disposable, time-limited worker. Test the core and return the separately assembled Component. */
export async function compileWat(source: string, inputs: number[]) {
  if (source.length > 16384 || new TextEncoder().encode(source).length > 16384)
    throw Error('WAT exceeds 16 KiB.');
  if (/[\0\ud800-\udfff]/u.test(source)) throw Error('Expected UTF-8 WebAssembly text.');
  await $init;
  return validateCore(assemble(source), inputs);
}

/** VM receipts have no authority. Snapshot bytes before checking and running them under the same deadline. */
export async function validateCore(binary: Uint8Array, inputs: number[]) {
  if (!(binary instanceof Uint8Array) || !binary.byteLength || binary.byteLength > 32768)
    throw Error('Expected a nonempty core module up to 32 KiB.');
  const core = new Uint8Array(binary);
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > 64 || inputs.some(x => x !== (x | 0)))
    throw Error('Provide 1–64 signed 32-bit integers.');
  await $init;
  const module = await WebAssembly.compile(core);
  checkProfile(module, core);
  const embedded = tools.componentEmbed({ binary: core, witSource: watContract, world: 'calculator' });
  const component = tools.componentNew(embedded, []);
  const signature = tools.componentWit(component).replace(/\s+/g, ' ').trim();
  if (signature !== 'package root:component; world root { export transform: func(value: s32) -> s32; }')
    throw Error('Unexpected Component imports or exports.');
  const { transform } = (await WebAssembly.instantiate(module, {})).exports;
  if (typeof transform !== 'function') throw Error('Missing transform.');
  const outputs = inputs.map(value => transform(value) as number);
  return { outputs, core, component, listing: tools.print(core) };
}

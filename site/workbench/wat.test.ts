import { expect, test } from 'bun:test';
import { watPlugin } from './wat-build';

// Load the actual offline browser bundle, including the browser WASI shim.
// Importing Jco directly here would select its Node socket adapter under Bun.
async function browserCompiler(): Promise<typeof import('./wat')> {
  const result = await Bun.build({
    entrypoints: [import.meta.dir + '/wat.ts'], target: 'browser', format: 'esm', minify: true, plugins: [watPlugin],
  });
  if (result.outputs.length !== 1) throw Error('Expected one self-contained browser module.');
  const url = URL.createObjectURL(result.outputs[0]!);
  try {
    return await import(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}
const { compileWat, validateCore } = await browserCompiler();
const program = `(module
  (func (export "transform") (param $x i32) (result i32)
    local.get $x
    i32.const 3
    i32.mul))`;

test('changed WAT yields a changed import-free core and typed Component', async () => {
  const first = await compileWat(program, [-9, 0, 14, 2147483647]);
  expect(first.outputs).toEqual([-27, 0, 42, 2147483645]);
  expect(first.listing).toContain('i32.mul');
  expect([...first.component.slice(0, 8)]).toEqual([0, 97, 115, 109, 13, 0, 1, 0]);
  const second = await compileWat(program.replace('mul', 'add'), [-9, 0, 14]);
  expect(second.outputs).toEqual([-6, 3, 17]);
  expect(first.core).not.toEqual(second.core);
  expect(first.component).not.toEqual(second.component);
  expect((await compileWat(first.listing, [14])).outputs).toEqual([42]);
});

test('repair a one-based line and column diagnostic', async () => {
  await expect(compileWat(program.replace('mul', 'typo'), [5])).rejects.toMatchObject({ line: 5, column: 5 });
  expect((await compileWat(program, [5])).outputs).toEqual([15]);
});

test('deny imports, hidden allocations, startup and incompatible interfaces before running', async () => {
  for (const [extra, error] of [
    ['(import "host" "read" (func (param i32) (result i32)))', 'Imports denied'],
    ['(memory 1)', 'Memory'],
    ['(table 1 funcref)', 'tables'],
    ['(func $entry unreachable) (start $entry)', 'Use only'],
    ['(@custom "component-type" "bad")', 'metadata'],
  ] as const) {
    await expect(compileWat(program.replace('(module', '(module ' + extra), [1])).rejects.toThrow(error);
  }
  await expect(compileWat(program.replace('transform', 'read'), [1])).rejects.toThrow('transform');
  await expect(compileWat(program.replaceAll('i32', 'i64'), [1])).rejects.toThrow('param i32');
  await expect(compileWat(program + ' '.repeat(16384), [1])).rejects.toThrow('16 KiB');
  for (const inputs of [[], [1.5], [2 ** 31], Array(65).fill(0)]) {
    await expect(compileWat(program, inputs)).rejects.toThrow('signed 32-bit');
  }
});

test('untrusted VM output goes through the same profile and runs from a private snapshot', async () => {
  const direct = await compileWat(program, [4, -5]);
  const bytes = direct.core.slice();
  const receipt = validateCore(bytes, [4, -5]);
  bytes.fill(0);
  expect(await receipt).toEqual(direct);
  await expect(validateCore(new Uint8Array(32769), [4])).rejects.toThrow('32 KiB');
  await expect(validateCore(direct.component, [4])).rejects.toThrow();
  // (module (import "h" "f" (func)))
  const imported = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 2, 7, 1, 1, 104, 1, 102, 0, 0);
  await expect(validateCore(imported, [4])).rejects.toThrow('Imports denied');
});

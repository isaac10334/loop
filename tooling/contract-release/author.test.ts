import { expect, test } from 'bun:test';
import { orderedFfi } from './author';

test('the named MoonBit dialect normalizes helper order without masking changed bodies', () => {
  const a = 'extern "wasm" fn mbt_ffi_malloc(size : Int) -> Int =\n#|(func (param i32)\n#| local.get 0)\n';
  const b = 'extern "wasm" fn mbt_ffi_store8(value : Int) =\n#|(func (param i32) nop)\n';
  const code = (first: string, last: string) =>
    ['// header\n', first, 'pub fn run() -> Int { 42 }\n', last].join('\n///|\n');
  expect(orderedFfi(code(b, a))).toBe(code(a, b));
  expect(orderedFfi(code(b, a) + '\n')).toBe(code(a, b) + '\n');
  expect(orderedFfi(code(a, b))).toBe(code(a, b));
  expect(orderedFfi(code(b.replace('nop', 'unreachable'), a))).not.toBe(code(a, b));
});

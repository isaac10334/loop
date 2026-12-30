import { expect, test } from 'bun:test';
import { preview } from './preview.js';

const js = (body: string, inputs = [-3, 0, 7]) => preview('js', `function transform(x) {\n${body}\n}`, inputs);

test('edited JS and typed TS run the same vectors, each with fresh locals', () => {
  expect(js('return x * 2 + 1;')).toEqual([-5, 1, 15]);
  expect(js('const n = x * 3; return n + 1;')).toEqual([-8, 1, 22]);
  expect(preview('ts', 'export function transform(x: number): number { const n: number = x * 3; return n + 1; }',
    [-3, 0, 7])).toEqual([-8, 1, 22]);
  expect(() => js('return n;')).toThrow(/Line 2:8/);
  expect(js('return (x + 1) | 0;', [2147483647])).toEqual([-2147483648]);
  expect(js('return -(x >> 1) & 255;')).toEqual([2, 0, 253]);
});

test('diagnostics locate syntax errors and report unsupported types and statements', () => {
  expect(() => js('const n = ;\nreturn n;')).toThrow('Line 2:11');
  expect(() => js('return x + ;')).toThrow('Line 2:12');
  expect(() => preview('js', 'function transform(x: number) { return x; }', [1])).toThrow('Line 1:23');
  expect(() => preview('ts', 'function transform(x: string) { return 0; }', [1])).toThrow('number annotations');
  expect(() => preview('js', '', [1])).toThrow('Line 1:1');
  expect(() => js('while (true) {}\nreturn 1;')).toThrow('Line 2:1');
  expect(js('return x + 2;')).toEqual([-1, 2, 9]);
});

test('invalid programs fail closed, including dead statements and ambient authority', () => {
  for (const body of [
    'return fetch("/");', 'return globalThis;', 'return x.constructor;', 'return this;',
    'return import("x");', 'return eval("1");', 'return x++;', 'return x = 1;',
    'const x = 2; return x;', 'return 1; postMessage(x);', 'return transform(x);',
    'return 1 || fetch("/");', 'return 0x10;', 'return 010;', 'return x ** 2;',
    'let n = 1; return n;', 'using n = x; return n;',
  ]) expect(() => js(body)).toThrow();
  for (const source of [
    'import "other"; function transform(x) { return x; }',
    'async function transform(x) { return x; }',
    'export function transform(arguments) { return arguments; }',
    'export function transform(x) { const await = x; return await; }',
    'function transform(x = fetch("/")) { return 1; }',
    'function transform(x) { return x; }\nfetch("/");',
  ]) expect(() => preview('js', source, [1])).toThrow();
});

test('bounded source, nesting and signed vectors', () => {
  expect(() => js('return x;', [])).toThrow('1–64');
  expect(() => js('return x;', Array(65).fill(1))).toThrow('1–64');
  expect(() => js('return x;', [NaN])).toThrow('1–64');
  expect(() => js('return x + 1;', [2147483647])).toThrow('signed 32-bit result');
  expect(() => js('return x / 2;')).toThrow('Input -3');
  expect(() => js('return x / 0;')).toThrow('signed 32-bit result');
  expect(() => js('return x; //' + '字'.repeat(5500))).toThrow('16 KiB');
  expect(() => js('return ' + '('.repeat(70) + 'x' + ')'.repeat(70) + ';')).toThrow('64 levels');
});

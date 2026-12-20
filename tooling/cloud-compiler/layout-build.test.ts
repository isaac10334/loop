import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildGuest, guestSource } from '../workbench-guests/build.js';
import { buildLayout, identifyLayout, layoutPins } from './layout-build.js';

const root = process.env.LOOP_LAYOUT_ROOT ?? '';
const asc = process.env.WORKBENCH_ASC ?? '';
const installed = test.skipIf(process.env.LOOP_LAYOUT_TEST !== '1');
const options = { root, asc, signal: new AbortController().signal };

describe('trusted reviewed layouts', () => {
  test('only exact canonical LF templates identify, entries are immutable', async () => {
    expect(layoutPins).toHaveLength(4);
    expect(Object.isFrozen(layoutPins)).toBe(true);
    for (const pin of layoutPins) {
      expect(Object.isFrozen(pin)).toBe(true);
      const source = await guestSource(pin.language, pin.gain);
      expect(identifyLayout(source)).toEqual(pin);
      for (const bad of [source+' ', source.replaceAll('\n','\r\n'), source.replace('GAIN','GAINX'), '', source+'\0']) {
        expect(identifyLayout(bad)).toBeUndefined();
      }
    }
  });
  test('rejects arbitrary input before making scratch files', async () => {
    const unused = join(root, 'not-created-invalid-input');
    expect(existsSync(unused)).toBe(false);
    await expect(buildLayout('arbitrary source', { ...options, root: unused })).rejects.toThrow('E_LAYOUT_SOURCE');
    expect(existsSync(unused)).toBe(false);
  });
  test('aborted work does not create scratch files', async () => {
    const unused = join(root, 'not-created-aborted');
    const signal = AbortSignal.abort();
    await expect(buildLayout(await guestSource('rust', 1), { ...options, root: unused, signal })).rejects.toThrow();
    expect(existsSync(unused)).toBe(false);
  });
  for (const pin of layoutPins) installed(`builds and verifies ${pin.language} ${pin.gain}`, async () => {
    const source = await guestSource(pin.language, pin.gain);
    const actual = await buildLayout(source, options);
    expect(actual.sha256).toBe(pin.sha256);
    expect(actual.sourceSha256).toBe(pin.sourceSha256);
    expect(actual.coreSha256).toBe(pin.coreSha256);
    expect(actual.codecSha256).toBe(pin.codecSha256);
    expect(actual.compiler).toBe(pin.compiler);
    expect(actual.imports).toEqual([]);
  }, 120_000);
  test('buildGuest checks its own read before creating a build directory', async () => {
    const unused = join(root, 'not-created-template-mismatch');
    await expect(buildGuest({ ...options, root: unused, language: 'rust', gain: 1, expectedSource: 'not canonical' })).rejects.toThrow('E_GUEST_SOURCE_PIN');
    expect(existsSync(unused)).toBe(false);
  });
});

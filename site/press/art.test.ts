import { expect, test } from 'bun:test';
import { screens, type Screen } from './art';

const modes = ['halftone', 'engraving'] as const;

// A small uniform patch on the slide. Count transitions across the screen,
// rather than snapshotting platform-specific font rasterisation.
function patch(mode: Screen, tone: number, spot = false) {
  return Uint8Array.from({ length: 96 * 96 }, (_, i) =>
    screens[mode](400 + i % 96, 200 + Math.floor(i / 96), tone, spot));
}

test('one tone field produces coarse dots or fine cuts and replays exactly', () => {
  const a = patch('halftone', 128);
  const b = patch('engraving', 128);
  expect(a).toEqual(patch('halftone', 128));
  const transitions = (p: Uint8Array) => p.reduce((n, value, i) =>
    n + Number(i >= 96 && (p[i - 96] >= 128) !== (value >= 128)), 0);
  expect(transitions(a)).toBeGreaterThan(0);
  expect(transitions(b)).toBeGreaterThan(2 * transitions(a));
  expect(patch('engraving', 128, true)).not.toEqual(b);
});

for (const mode of modes) {
  test(`${mode} preserves knockouts and solids; greater demand never removes ink`, () => {
    for (const spot of [false, true]) {
      let last = patch(mode, 0, spot);
      expect(last.every(value => value === 0)).toBe(true);
      for (const tone of [32, 64, 128, 192, 224, 255]) {
        const next = patch(mode, tone, spot);
        expect(next.every((value, i) => value >= last[i])).toBe(true);
        expect(next.some((value, i) => value > last[i])).toBe(true);
        last = next;
      }
      expect(last.every(value => value === 255)).toBe(true);
    }
  });

  test(`${mode} has a full-size static proof`, async () => {
    const file = Bun.file(new URL(`./art/${mode}.webp`, import.meta.url));
    const image = new Bun.Image(file);
    expect(await image.metadata()).toMatchObject({ width: 1200, height: 960, format: 'webp' });
  });
}

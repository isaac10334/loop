import { expect, test } from 'bun:test';
import { RecordingSurface } from '@loop-kit/ui';
import { controls, selectedTick } from './app';
import { filmMarkup, frames, scene } from './markup';

const sha256 = (value: string | ArrayBuffer) => new Bun.CryptoHasher('sha256').update(value).digest('hex');

test('the scripted camera round trip preserves the edit and reproduces each state digest', () => {
  let phase = 0, marker = 0;
  for (const [i, frame] of frames.entries()) {
    // The three inputs are within the tagged guest’s bounds; none holds W.
    const { held, pressed, dx, elapsedMs } = frame.input;
    phase += (Number(!!(held & 8)) - Number(!!(held & 2))) * elapsedMs + Math.round(dx);
    if (pressed & 64) marker += 100;
    expect(scene(i)).toMatchObject({ tick: i + 1, phaseMilli: phase, markerOffsetMilli: marker });
    expect(sha256(JSON.stringify(scene(i)))).toBe(frame.stateSha256);
  }
  expect([phase, marker]).toEqual([0, 100]);
});

test('the static figure links the three lossless copies in tick order under the Pages prefix', async () => {
  const html = filmMarkup();
  const hashes = [
    'fafa6d2b26baee37fd194db60873bbd71a672216b647b875ceec2c2c86c1baf3',
    '4322e134685ac56ed85a380de5b9c291ab042dc4fc95b0a7b1f72dd8fe70e0e7',
    '759343feca7a62d40c41a8e4eea36220a451bcd55a04be71460bf84220f966a2',
  ];
  for (const [i, frame] of frames.entries()) {
    const file = Bun.file(new URL(`./${i}.png`, import.meta.url));
    expect(sha256(await file.arrayBuffer())).toBe(hashes[i]!);
    expect(html).toContain(`src="../../film/${i}.png"`);
    expect(html).toContain(`href="../../film/${i}.png"`);
    expect(html).toContain(frame.stateSha256);
  }
  expect(html).not.toMatch(/stopReceipt|[a-z]:\\|<script|\.loop\//i);
});

test('the same Loop range and stops move forward and back and reject stale or invalid ticks', async () => {
  const surface = new RecordingSurface();
  let revision = 0;
  surface.render(controls(1, revision));
  const move = { revision, sequence: 1, key: 'tick', type: 'change', value: 2 } as const;
  for (const value of [0, 1.5, 4, '2']) expect(() => surface.event({ ...move, value })).toThrow();
  for (const event of [move, { revision: 1, sequence: 2, key: 'A', type: 'activate' } as const,
    { ...move, revision: 2, sequence: 3, value: 1 }]) {
    surface.event(event);
    surface.render(controls(selectedTick((await surface.nextEvent())!), ++revision));
    expect(surface.frame!.root.children![0]!.value).toBe([2, 3, 1][revision - 1]);
    expect(() => surface.event({ ...move, sequence: 10 })).toThrow();
  }
  const pending = surface.nextEvent();
  surface.dispose();
  expect(await pending).toBeUndefined();
});

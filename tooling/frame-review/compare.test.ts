import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { compare, render } from './compare';
import { firstDifference, loadRecording } from './recording';
import { decode, difference, picture } from './pixels';

const sha = (x: string | Uint8Array) => createHash('sha256').update(x).digest('hex');
const size = { width: 960, height: 540 };
// Mirror the native encoder's stored-block boundaries rather than assuming
// the compressor on a particular machine emits the same level-0 framing.
function capture(value: number) {
  const rows = Buffer.alloc((960 * 4 + 1) * 540);
  rows[1] = value;
  const png = picture(rows, size),
    header = png.subarray(0, 33),
    end = png.subarray(-12);
  const blocks = [Buffer.from([120, 1])];
  for (let i = 0; i < rows.length; i += 65535) {
    const data = rows.subarray(i, i + 65535),
      block = Buffer.alloc(5);
    block[0] = Number(i + data.length === rows.length);
    block.writeUInt16LE(data.length, 1);
    block.writeUInt16LE(65535 - data.length, 3);
    blocks.push(block, data);
  }
  const idat = Buffer.concat([Buffer.from('IDAT'), ...blocks, deflateSync(rows).subarray(-4)]);
  const n = Buffer.alloc(4),
    crc = Buffer.alloc(4);
  n.writeUInt32BE(idat.length - 4);
  crc.writeUInt32BE(crc32(idat));
  return Buffer.concat([header, n, idat, crc, end]);
}
const point = [1, 0, 0],
  digest = 'a'.repeat(64);
function save(tick: number) {
  const scene = {
    tick,
    phaseMilli: 0,
    paused: false,
    speedMilli: 1,
    markerOffsetMilli: 0,
    gain: 1,
    showDetails: true,
  };
  return {
    version: 1,
    scope: 'yard',
    componentSha256: digest,
    brushSha256: digest,
    scene,
    stateSha256: sha(JSON.stringify(scene)),
  };
}
async function recording(dir: string, stale = false, stepNs = 0) {
  await mkdir(dir);
  const frames = [];
  for (let i = 0; i < 3; i++) {
    const png = capture(stale && i === 1 ? 0 : i),
      tick = i + 1;
    await writeFile(join(dir, `frame-000${i}.png`), png);
    frames.push({
      frameId: i,
      inputAtUs: i * 2000,
      input: { held: 0, pressed: 0, dx: 0, dy: 0, elapsedMs: 16 },
      simulationMs: 16 * tick,
      tick,
      stateSha256: save(tick).stateSha256,
      authoredScene: {
        contract: 'stream-v1',
        eye: point,
        fovY: 1,
        meshBytes: 120,
        meshSha256: digest,
        placements: 1,
        revision: tick,
        sky: point,
        sun: point,
        target: [0, 0, 0],
        tick,
      },
      inputToPresentUs: 1000,
      timing: { acquireUs: 0, encodeSubmitUs: 0, copyPngUs: 0, presentCallUs: 0 },
      pngSha256: sha(png),
    });
  }
  const rows =
    frames
      .map((r) =>
        JSON.stringify({
          ...r,
          work: {
            inputAtNs: r.inputAtUs * 1000,
            cpuPresentAtNs: r.inputAtUs * 1000 + 1_000_000 + (r.frameId === 1 ? 400 : 0),
            stepNs,
            renderLiftNs: 0,
            packUploadNs: 0,
            gpuSceneMs: null,
            witMeshPayloadBytes: 0,
            upload: { vertexBytes: 0, indexBytes: 0, uniformBytes: 0, geometryBuffersCreated: 0 },
          },
        }),
      )
      .join('\n') + '\n';
  const base = {
    schemaVersion: 1,
    adapter: 'offline',
    viewport: [960, 540],
    initial: save(0),
    finalStateSha256: save(3).stateSha256,
  };
  const manifest = JSON.stringify({ ...base, source: 'script', sampleEvery: 1, frames });
  const stats = (n: number) => ({ p50: n, p95: n, p99: n, worst: n });
  const zero = stats(0);
  const profile = JSON.stringify({
    ...base,
    frames: 3,
    framesSha256: sha(rows),
    capture: true,
    skippedPresents: 0,
    capturedFrames: 3,
    simulationMs: 48,
    geometryBytes: 0,
    uniformBytes: 0,
    meshUpdates: 0,
    geometryBuffersCreated: 0,
    missingGpuSamples: 3,
    timestampQueries: false,
    milliseconds: {
      inputToPresent: stats(1),
      acquire: zero,
      encodeSubmit: zero,
      copyPng: zero,
      copyPngSampled: zero,
      presentCall: zero,
      step: stats(stepNs / 1e6),
      renderLift: zero,
      packUpload: zero,
      gpuScene: null,
    },
  });
  for (const [name, data] of Object.entries({
    'interaction.json': manifest,
    'frames.jsonl': rows,
    'profile.json': profile,
    'final.json': JSON.stringify(save(3)),
  }))
    await writeFile(join(dir, name), data);
  return [dir, sha(manifest), sha(profile)] as const;
}
async function fixture(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'loop-frame-test-'));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
test('detect a one-frame stale image, emit both pins, and seek only through the fault', () =>
  fixture(async (root) => {
    const a = await recording(join(root, 'a')),
      b = await recording(join(root, 'b'), true);
    const dest = join(root, 'out');
    const result = await compare(...a, ...b, dest, undefined, true);
    expect(result.first).toEqual({ id: 1, kind: 'pixels' });
    const text = await readFile(join(dest, 'report.json'), 'utf8');
    const report = JSON.parse(text);
    expect(sha(text)).toBe(result.reportSha256);
    expect(report.clip.ids).toEqual([0, 1, 2]);
    expect(sha(await readFile(join(dest, 'candidate.apng')))).toBe(report.clip.sha256);
    expect(report.reference).toBe(a[1]);
    expect(report.candidateProfile).toBe(b[2]);
    expect(report.samples.map((f: { pixels: number }) => f.pixels)).toEqual([0, 1, 0]);
    expect(report.samples[1].bounds).toEqual({ left: 0, right: 0, top: 0, bottom: 0 });
    expect(sha(await readFile(join(dest, 'diff-0001.png')))).toBe(report.samples[1].diff.sha256);
    expect(report.commands.candidate).toContain('out/candidate');
    expect(report.commands.seek).toContain('out/prefix.json');
    expect(JSON.parse(await readFile(join(dest, 'prefix.json'), 'utf8'))).toHaveLength(2);
    expect(sha(await readFile(join(dest, 'start.json')))).toBe(sha(JSON.stringify(save(0))));
    expect(await loadRecording(join(dest, 'reference'), a[1], a[2])).toHaveProperty('pin', a[1]);
    expect((await compare(...a, ...a, join(root, 'pass'))).first).toBeNull();
    await expect(compare(...a, ...a, dest)).rejects.toThrow();
    expect(sha(await readFile(join(dest, 'report.json')))).toBe(result.reportSha256);
  }));
test('keep raw nanoseconds and inspect logical frames even between samples', () =>
  fixture(async (root) => {
    const a = await loadRecording(...(await recording(join(root, 'original'))));
    expect(firstDifference(a, a, 1000)).toEqual({ id: 1, kind: 'budget' });
    expect(firstDifference(a, a, 1001)).toBeUndefined();
    const b = { ...a, frames: a.frames.map((f) => ({ ...f, scene: { ...f.scene } })) };
    const frame = b.frames[1]!;
    delete frame.pngSha256;
    expect(firstDifference(a, b)?.kind).toBe('pixels-missing');
    delete a.frames[1]!.pngSha256;
    frame.scene.eye = [1, 1, 0];
    expect(firstDifference(a, b)).toEqual({ id: 1, kind: 'camera' });
    frame.scene.eye = point;
    frame.scene.meshBytes = 140;
    expect(firstDifference(a, b)?.kind).toBe('mesh');
    frame.state = '0'.repeat(64);
    expect(firstDifference(a, b)?.kind).toBe('state');
    frame.input = { ...frame.input, dx: 1 };
    expect(firstDifference(a, b)?.kind).toBe('input');
    b.adapter = 'other';
    expect(() => firstDifference(a, b)).toThrow();
  }));
test('reject wrong pins, ambiguous JSON, impossible phase timings and damaged pixels', () =>
  fixture(async (root) => {
    const [dir, pin, profile] = await recording(join(root, 'source'));
    await expect(loadRecording(dir, digest, profile)).rejects.toThrow('manifest pin');
    await expect(loadRecording(dir, pin, digest)).rejects.toThrow('profile pin');
    await expect(loadRecording(...(await recording(join(root, 'impossible'), false, 1e9)))).rejects.toThrow(
      'phase exceeds',
    );
    const path = join(dir, 'interaction.json'),
      raw = await readFile(path, 'utf8');
    for (const text of [
      raw.replace('"frameId":0', '"frameId":0.0'),
      raw.replace('"frameId":0', '"frameId":0,"frame\\u0049d":0'),
    ]) {
      await writeFile(path, text);
      await expect(loadRecording(dir, sha(text), profile)).rejects.toThrow(
        /integer representation|duplicate key/,
      );
    }
    await writeFile(path, raw);
    await writeFile(join(dir, 'frame-0001.png'), 'bad');
    await expect(loadRecording(dir, pin, profile)).rejects.toThrow('PNG');
    const image = capture(1);
    const a = decode(image, size);
    image[50] = 2;
    expect(() => decode(image, size)).toThrow();
    const b = Buffer.from(a);
    b[4] = 128;
    expect(difference(a, b, size).pixels).toBe(1);
  }));
test('standalone viewer embeds data, not executable labels or request URLs', () => {
  const html = render({ version: 1, first: { id: 0, kind: '</script><img src=x>\u2028$&' }, frames: [] });
  expect(html).not.toContain('<img src=x>');
  expect(html).not.toContain('__FRAME_REPORT__');
  expect(html).toContain("connect-src 'none'");
  const script = html.match(/<script nonce="([a-f0-9]+)">([\s\S]*?)<\/script>/)!;
  expect(html).toContain(`'nonce-${script[1]}'`);
  expect(() => new Function(script[2]!)).not.toThrow();
});

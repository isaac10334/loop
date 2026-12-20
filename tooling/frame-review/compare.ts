import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { firstDifference, loadRecording, type Frame, type Recording } from './recording';
import { decode, difference, picture, sampleReel } from './pixels';
import { viewer } from './viewer';

const sha = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const suffix = (id: number) => `${String(id).padStart(4, '0')}.png`;
const put = (root: string, name: string, bytes: Uint8Array | string) =>
  writeFile(join(root, name), bytes, { flag: 'wx', mode: 0o600 });
const url = (b: Buffer) => 'data:image/png;base64,' + b.toString('base64');

/** Embed only fixed labels, timing numbers and losslessly repacked sample images.
 * Never interpret a path, scope, shader, label or command from a recording. */
export function render(model: unknown) {
  const json = JSON.stringify(model).replace(
    /[<\u2028\u2029]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  return viewer().replace('__FRAME_REPORT__', () => json);
}
function describe({ png: _, ...frame }: Frame) {
  return frame;
}
async function replay(root: string, name: 'reference' | 'candidate', rec: Recording) {
  const dest = join(root, name);
  await mkdir(dest, { mode: 0o700 });
  await put(dest, 'interaction.json', rec.manifest);
  await put(dest, 'final.json', rec.final);
  await put(dest, 'profile.json', rec.profile);
  await put(dest, 'frames.jsonl', rec.trace);
  for (const f of rec.frames) if (f.png) await put(dest, 'frame-' + suffix(f.id), f.png);
  // Arguments for the operator, not a command line evaluated by this program.
  return [
    'run',
    '.',
    '--offline',
    '--scope',
    rec.initial.scope,
    '--headless',
    '--replay-interaction',
    basename(root) + '/' + name,
    '--interaction-sha256',
    rec.pin,
    '--json',
  ];
}
export async function compare(
  reference: string,
  referencePin: string,
  referenceProfile: string,
  candidate: string,
  candidatePin: string,
  candidateProfile: string,
  root: string,
  budgetUs?: number,
  withClip = false,
) {
  if (budgetUs !== undefined && (!Number.isSafeInteger(budgetUs) || budgetUs < 1))
    throw Error('Expected a positive integer CPU budget in microseconds');
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(basename(root)))
    throw Error('Choose a simple directory name');
  const a = await loadRecording(reference, referencePin, referenceProfile),
    b = await loadRecording(candidate, candidatePin, candidateProfile);
  const first = firstDifference(a, b, budgetUs) ?? null;
  const focus = first?.id ?? 0;
  const frames = [],
    samples = [];
  const clipImages: Buffer[] = [];
  const ids: number[] = [];
  let embedded = 0;
  const diffs: { name: string; bytes: Buffer }[] = [];
  for (const x of a.frames) {
    const y = b.frames[x.id]!;
    const left = x.png ? decode(x.png, a.viewport) : undefined,
      right = y.png ? decode(y.png, b.viewport) : undefined;
    if (!left && !right) continue;
    if (!left || !right) {
      samples.push({
        id: x.id,
        reference: x.pngSha256 ?? null,
        candidate: y.pngSha256 ?? null,
        compared: false,
      });
      continue;
    }
    const lossless = picture(left, a.viewport);
    const ref = url(lossless);
    let candidateImage = lossless;
    let cand = ref,
      stats = {
        pixels: 0,
        peak: 0,
        bounds: null as null | { left: number; top: number; right: number; bottom: number },
      };
    let diff: { name: string; sha256: string } | undefined;
    if (x.pngSha256 !== y.pngSha256) {
      candidateImage = picture(right, b.viewport);
      cand = url(candidateImage);
      const { image, ...result } = difference(left, right, a.viewport);
      stats = result;
      const name = 'diff-' + suffix(x.id),
        bytes = picture(image, a.viewport);
      diffs.push({ name, bytes });
      diff = { name, sha256: sha(bytes) };
    }
    embedded += ref.length + cand.length;
    if (embedded > 64 * 1024 * 1024)
      throw Error('Report exceeds 64 MiB of embedded PNGs; record a shorter interval');
    if (withClip) {
      clipImages.push(candidateImage);
      ids.push(x.id);
    }
    frames.push({
      id: x.id,
      changed: stats.pixels,
      reference: ref,
      candidate: cand,
      referenceUs: x.elapsedNs / 1000,
      candidateUs: y.elapsedNs / 1000,
    });
    samples.push({
      id: x.id,
      reference: x.pngSha256,
      candidate: y.pngSha256,
      compared: true,
      ...stats,
      diff,
    });
  }
  const html = render({ version: 1, first, frames, total: a.frames.length });
  const reel = withClip ? sampleReel(clipImages, b.viewport) : undefined;
  // All inputs are validated before creating output. Never replace an existing
  // report. A partial directory without report.json is not a result.
  await mkdir(root, { mode: 0o700 });
  const prefix = first ? focus + 1 : b.frames.length;
  const leaf = basename(root);
  const inputs = JSON.stringify(b.frames.slice(0, prefix).map((f) => f.input));
  await put(root, 'start.json', b.checkpoint);
  await put(root, 'prefix.json', inputs);
  const commands = {
    reference: await replay(root, 'reference', a),
    candidate: await replay(root, 'candidate', b),
    seek: [
      'run',
      '.',
      '--offline',
      '--scope',
      b.initial.scope,
      '--checkpoint',
      leaf + '/start.json',
      '--input-script',
      leaf + '/prefix.json',
      '--record-interaction',
      leaf + '-seek',
      '--record-frames',
      String(prefix),
      '--sample-every',
      String(Math.max(1, prefix - 1)),
      '--profile-authored',
      'capture',
      ...(b.viewport.width === 1920 ? ['--profile-1080p'] : []),
      '--json',
    ],
  };
  for (const d of diffs) await put(root, d.name, d.bytes);
  await put(root, 'review.html', html);
  if (reel) await put(root, 'candidate.apng', reel);
  const manifest = {
    version: 1,
    first,
    budgetUs: budgetUs ?? null,
    frames: a.frames.length,
    viewport: a.viewport,
    adapter: a.adapter,
    initial: a.initial,
    reference: a.pin,
    candidate: b.pin,
    referenceProfile: a.profilePin,
    candidateProfile: b.profilePin,
    note: 'Pins bind inputs, state digests, selected scene fields, timing receipts and sampled PNGs. Only native replay verifies execution. CPU durations include capture. Unsampled pixels are unknown. No baseline approval.',
    commands,
    prefix,
    clip: reel ? { name: 'candidate.apng', sha256: sha(reel), ids, sampleMs: 100 } : null,
    checkpointSha256: sha(b.checkpoint),
    prefixSha256: sha(inputs),
    viewerSha256: sha(html),
    samples,
    window: a.frames
      .slice(Math.max(0, focus - 2), focus + 3)
      .map((x) => ({ reference: describe(x), candidate: describe(b.frames[x.id]!) })),
  };
  const json = JSON.stringify(manifest, null, 2) + '\n';
  await put(root, 'report.json', json);
  return { first, frames: a.frames.length, paired: frames.length, reportSha256: sha(json) };
}
if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const clip = args.at(-1) === '--clip';
    if (clip) args.pop();
    const [a, ap, aw, b, bp, bw, out, limit, ...extra] = args;
    if (
      !a ||
      !ap ||
      !aw ||
      !b ||
      !bp ||
      !bw ||
      !out ||
      extra.length ||
      (limit !== undefined && !/^[1-9][0-9]*$/.test(limit))
    )
      throw Error(
        'usage: compare.ts reference interaction-pin profile-pin candidate interaction-pin profile-pin new-directory [budget-us] [--clip]',
      );
    const result = await compare(
      a,
      ap,
      aw,
      b,
      bp,
      bw,
      out,
      limit === undefined ? undefined : Number(limit),
      clip,
    );
    console.log(JSON.stringify(result));
    if (result.first) process.exitCode = 1;
  } catch (error) {
    console.error(
      error instanceof Error && !('code' in error) && !(error instanceof SyntaxError)
        ? error.message
        : 'Could not read recording or write a new report',
    );
    process.exitCode = 2;
  }
}

import { createHash } from 'node:crypto';
import { lstat, open, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';

export type Frame = {
  id: number;
  input: { held: number; pressed: number; dx: number; dy: number; elapsedMs: number };
  tick: number;
  state: string;
  scene: Record<string, unknown>;
  presentUs: number;
  inputAtNs: number;
  elapsedNs: number;
  simulationMs: number;
  png?: Uint8Array;
  pngSha256?: string;
  metrics: {
    acquireUs: number;
    encodeSubmitUs: number;
    copyPngUs: number;
    presentCallUs: number;
    stepNs: number;
    renderLiftNs: number;
    packUploadNs: number;
    gpuSceneMs: number | null;
    vertexBytes: number;
    indexBytes: number;
    uniformBytes: number;
  };
};
export type Recording = {
  pin: string;
  profilePin: string;
  checkpoint: string;
  profile: Uint8Array;
  trace: Uint8Array;
  manifest: Uint8Array;
  final: Uint8Array;
  initial: { scope: string; componentSha256: string; brushSha256: string; stateSha256: string };
  viewport: { width: number; height: number };
  adapter: string;
  frames: Frame[];
};

type Obj = Record<string, unknown>;
const fail = (message: string): never => {
  throw new Error(`Invalid recording: ${message}`);
};
const obj = (x: unknown): Obj =>
  x !== null && typeof x === 'object' && !Array.isArray(x) ? (x as Obj) : fail('expected object');
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : fail('expected array'));
const str = (x: unknown): string =>
  typeof x === 'string' && x.length > 0 && x.length <= 512 ? x : fail('expected string');
const num = (x: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number =>
  typeof x === 'number' && Number.isFinite(x) && x >= min && x <= max ? x : fail('expected bounded number');
const integer = (x: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number => {
  const n = num(x, min, max);
  return Number.isSafeInteger(n) ? n : fail('expected integer');
};
const digest = (x: unknown): string => {
  const s = str(x);
  return /^[0-9a-f]{64}$/.test(s) ? s : fail('expected lowercase SHA-256');
};
const hash = (x: Uint8Array): string => createHash('sha256').update(x).digest('hex');
const canonical = (x: unknown): string =>
  JSON.stringify(x, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Obj).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
const equal = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);
const utf8 = (b: Uint8Array): string => new TextDecoder('utf-8', { fatal: true }).decode(b);
// JSON.parse alone accepts duplicate object keys; receipts must be unambiguous.
function strictJson(text: string): unknown {
  let i = 0;
  const ws = (): void => {
    while (i < text.length && /[ \t\r\n]/.test(text[i]!)) i++;
  };
  const string = (): string => {
    const start = i++;
    while (i < text.length) {
      const c = text[i++]!;
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === '"') return JSON.parse(text.slice(start, i)) as string;
    }
    return fail('unterminated string');
  };
  const integerFields = new Set([
    'schemaVersion',
    'version',
    'sampleEvery',
    'frameId',
    'inputAtUs',
    'simulationMs',
    'tick',
    'inputToPresentUs',
    'held',
    'pressed',
    'elapsedMs',
    'acquireUs',
    'encodeSubmitUs',
    'copyPngUs',
    'presentCallUs',
    'phaseMilli',
    'speedMilli',
    'markerOffsetMilli',
    'gain',
    'bytes',
    'viewport',
    'revision',
    'placements',
    'meshBytes',
    'activeVertices',
    'pages',
  ]);
  const value = (depth: number, keyName = ''): void => {
    if (depth > 64) fail('JSON nesting limit');
    ws();
    const c = text[i];
    if (c === '"') {
      string();
      return;
    }
    if (c === '{') {
      i++;
      ws();
      const keys = new Set<string>();
      if (text[i] === '}') {
        i++;
        return;
      }
      while (true) {
        ws();
        if (text[i] !== '"') fail('object key');
        const key = string();
        if (keys.has(key)) fail('duplicate key');
        keys.add(key);
        ws();
        if (text[i++] !== ':') fail('object colon');
        value(depth + 1, key);
        ws();
        const sep = text[i++];
        if (sep === '}') return;
        if (sep !== ',') fail('object separator');
      }
    }
    if (c === '[') {
      i++;
      ws();
      if (text[i] === ']') {
        i++;
        return;
      }
      while (true) {
        value(depth + 1, keyName);
        ws();
        const sep = text[i++];
        if (sep === ']') return;
        if (sep !== ',') fail('array separator');
      }
    }
    const match = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i));
    if (!match) fail('JSON value');
    if (integerFields.has(keyName) && !/^-?(0|[1-9]\d*)$/.test(match![0])) fail('integer representation');
    i += match![0].length;
  };
  value(0);
  ws();
  if (i !== text.length) fail('trailing JSON');
  return JSON.parse(text) as unknown;
}
const parse = (b: Uint8Array): unknown => strictJson(utf8(b));

// File names are generated here, never read from a receipt. Limits bound allocations even
// if a file grows between stat and read. Do not use with concurrently mutated directories:
// Node/Bun do not expose Windows OPEN_REPARSE_POINT for race-free member traversal.
async function member(root: string, name: string, limit: number): Promise<Uint8Array> {
  const path = join(root, name);
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size > limit) fail(`unsafe or oversized ${name}`);
  const h = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const s = await h.stat();
    if (!s.isFile() || s.size > limit || s.size !== before.size) fail(`unsafe or changing ${name}`);
    const b = new Uint8Array(s.size + 1);
    let offset = 0;
    while (offset < b.length) {
      const r = await h.read(b, offset, b.length - offset, offset);
      if (!r.bytesRead) break;
      offset += r.bytesRead;
    }
    if (offset !== s.size) fail(`changing ${name}`);
    return b.subarray(0, offset);
  } finally {
    await h.close();
  }
}
const exactKeys = (v: Obj, required: string[], optional: string[] = []): void => {
  if (
    required.some((k) => !Object.hasOwn(v, k)) ||
    Object.keys(v).some((k) => !required.includes(k) && !optional.includes(k))
  )
    fail('unexpected or missing field');
};
const vector = (x: unknown): number[] => {
  const v = arr(x);
  if (v.length !== 3) fail('expected three-vector');
  return v.map((n) => num(n, -Number.MAX_VALUE, Number.MAX_VALUE));
};
const selectedScene = (x: unknown): Obj => {
  const s = obj(x);
  const fields = [
    'contract',
    'eye',
    'fovY',
    'meshBytes',
    'meshSha256',
    'revision',
    'sky',
    'sun',
    'target',
    'tick',
  ];
  const common = {
    contract: s.contract,
    eye: vector(s.eye),
    fovY: num(s.fovY),
    meshBytes: integer(s.meshBytes),
    meshSha256: digest(s.meshSha256),
    revision: integer(s.revision),
    sky: vector(s.sky),
    sun: vector(s.sun),
    target: vector(s.target),
    tick: integer(s.tick),
  };
  if (s.contract === 'field-v1') {
    exactKeys(s, [...fields, 'pages', 'activeVertices']);
    return { ...common, pages: integer(s.pages, 0, 64), activeVertices: integer(s.activeVertices) };
  }
  if (s.contract !== 'stream-v1') fail('scene contract');
  exactKeys(s, [...fields, 'placements'], ['camera']);
  const stream = { ...common, placements: integer(s.placements, 0, 256) };
  if (s.camera === undefined) return stream;
  const c = obj(s.camera);
  exactKeys(c, ['anchor', 'contract', 'eye', 'far', 'forward', 'fovY', 'localEye', 'near', 'right', 'up']);
  if (c.contract !== 'camera-v1') fail('camera contract');
  const camera = {
    contract: 'camera-v1',
    anchor: vector(c.anchor),
    eye: vector(c.eye),
    far: num(c.far),
    forward: vector(c.forward),
    fovY: num(c.fovY),
    localEye: vector(c.localEye),
    near: num(c.near),
    right: vector(c.right),
    up: vector(c.up),
  };
  return { ...stream, camera };
};
const initialFields = (x: unknown): Recording['initial'] => {
  const v = obj(x);
  return {
    scope: str(v.scope),
    componentSha256: digest(v.componentSha256),
    brushSha256: digest(v.brushSha256),
    stateSha256: digest(v.stateSha256),
  };
};
// SceneState is the native host's fixed integer/bool struct. Rebuild its serde
// field order, not the input object's order, before checking the state digest.
function checkpoint(x: unknown): { identity: Recording['initial']; tick: number } {
  const c = obj(x),
    s = obj(c.scene),
    identity = initialFields(c);
  exactKeys(c, ['version', 'scope', 'componentSha256', 'brushSha256', 'scene', 'stateSha256']);
  exactKeys(
    s,
    ['tick', 'phaseMilli', 'paused', 'speedMilli', 'markerOffsetMilli', 'gain', 'showDetails'],
    ['logical'],
  );
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,31}$/.test(identity.scope)) fail('scope');
  if (typeof s.paused !== 'boolean' || typeof s.showDetails !== 'boolean') fail('checkpoint flags');
  const signed = (v: unknown): number => integer(v, -2147483648, 2147483647);
  const tick = integer(s.tick);
  const state: Obj = {
    tick,
    phaseMilli: signed(s.phaseMilli),
    paused: s.paused,
    speedMilli: signed(s.speedMilli),
    markerOffsetMilli: signed(s.markerOffsetMilli),
    gain: signed(s.gain),
    showDetails: s.showDetails,
  };
  if (s.logical !== undefined && s.logical !== null) {
    const logical = obj(s.logical);
    exactKeys(logical, ['schema', 'version', 'bytes']);
    const schema = str(logical.schema),
      bytes = arr(logical.bytes);
    if (!/^[a-zA-Z0-9./:_-]{1,64}$/.test(schema) || bytes.length > 12 * 1024) fail('logical state');
    state.logical = {
      schema,
      version: integer(logical.version, 1, 4294967295),
      bytes: bytes.map((b) => integer(b, 0, 255)),
    };
  }
  if (c.version !== (state.logical === undefined ? 1 : 2)) fail('checkpoint version');
  if (hash(new TextEncoder().encode(JSON.stringify(state))) !== identity.stateSha256)
    fail('checkpoint state digest');
  return { identity, tick };
}
const summary = (values: number[]): unknown => {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const round = (n: number): number => Math.round(n * 1000) / 1000;
  const at = (percent: number): number => round(values[Math.ceil((values.length * percent) / 100) - 1]!);
  return { p50: at(50), p95: at(95), p99: at(99), worst: round(values[values.length - 1]!) };
};

/** Reads only a completed capture/profile pair. Pin the manifest and profile separately. The latter binds the work trace. Errors reject the whole recording. */
export async function loadRecording(
  directory: string,
  interactionSha256: string,
  profileSha256: string,
): Promise<Recording> {
  const pin = digest(interactionSha256);
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.isSymbolicLink()) fail('unsafe directory');
  const bytes = await member(directory, 'interaction.json', 4 * 1024 * 1024);
  if (hash(bytes) !== pin) fail('manifest pin mismatch');
  const m = obj(parse(bytes));
  exactKeys(m, [
    'schemaVersion',
    'source',
    'adapter',
    'viewport',
    'sampleEvery',
    'initial',
    'frames',
    'finalStateSha256',
  ]);
  if (m.schemaVersion !== 1 || (m.source !== 'script' && m.source !== 'live')) fail('unsupported manifest');
  const v = arr(m.viewport);
  if (v.length !== 2) fail('viewport');
  const width = integer(v[0]),
    height = integer(v[1]);
  if (!((width === 960 && height === 540) || (width === 1920 && height === 1080))) fail('viewport');
  const adapter = str(m.adapter),
    start = checkpoint(m.initial),
    initial = start.identity;
  let previousTick = start.tick,
    previousEnd = 0,
    simulation = 0;
  const rows = arr(m.frames),
    every = integer(m.sampleEvery, 1, 2048);
  if (rows.length < 1 || rows.length > 2048) fail('frame count');
  if (rows.filter((_row, i) => i % every === 0 || i === rows.length - 1).length > (width === 960 ? 32 : 16))
    fail('sample count');
  const profileBytes = await member(directory, 'profile.json', 4 * 1024 * 1024);
  if (hash(profileBytes) !== digest(profileSha256)) fail('profile pin mismatch');
  const p = obj(parse(profileBytes));
  const traceBytes = await member(directory, 'frames.jsonl', 32 * 1024 * 1024);
  if (hash(traceBytes) !== digest(p.framesSha256)) fail('trace digest');
  const text = utf8(traceBytes);
  if (!text.endsWith('\n')) fail('trace newline');
  const lines = text.slice(0, -1).split('\n');
  if (lines.length !== rows.length) fail('trace count');
  if (
    p.schemaVersion !== 1 ||
    p.capture !== true ||
    p.frames !== rows.length ||
    p.adapter !== adapter ||
    !equal(p.viewport, v) ||
    !equal(p.initial, m.initial) ||
    p.finalStateSha256 !== m.finalStateSha256 ||
    p.skippedPresents !== 0
  )
    fail('profile identity');
  const expectedNames = new Set(['interaction.json', 'profile.json', 'frames.jsonl', 'final.json']);
  const frames: Frame[] = [];
  let samples = 0,
    geometryBytes = 0,
    uniformBytes = 0,
    meshUpdates = 0,
    geometryBuffers = 0,
    missingGpu = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = obj(rows[i]),
      trace = obj(strictJson(lines[i]!)),
      work = obj(trace.work);
    exactKeys(r, [
      'frameId',
      'inputAtUs',
      'input',
      'simulationMs',
      'tick',
      'stateSha256',
      'authoredScene',
      'inputToPresentUs',
      'timing',
      'pngSha256',
    ]);
    const copy = { ...trace };
    delete copy.work;
    if (!equal(copy, r)) fail(`unbound trace ${i}`);
    const inp = obj(r.input);
    exactKeys(inp, ['held', 'pressed', 'dx', 'dy', 'elapsedMs']);
    const input = {
      held: integer(inp.held, 0, 4095),
      pressed: integer(inp.pressed, 0, 4095),
      dx: num(inp.dx, -4096, 4096),
      dy: num(inp.dy, -4096, 4096),
      elapsedMs: integer(inp.elapsedMs, 0, 100),
    };
    simulation += input.elapsedMs;
    const tick = integer(r.tick),
      at = integer(r.inputAtUs, 0, 90_000_000),
      presentUs = integer(r.inputToPresentUs, 0, 90_000_000);
    const scene = selectedScene(r.authoredScene),
      timing = obj(r.timing);
    exactKeys(timing, ['acquireUs', 'encodeSubmitUs', 'copyPngUs', 'presentCallUs']);
    const acquireUs = integer(timing.acquireUs),
      encodeSubmitUs = integer(timing.encodeSubmitUs),
      copyPngUs = integer(timing.copyPngUs),
      presentCallUs = integer(timing.presentCallUs);
    if (
      r.frameId !== i ||
      r.simulationMs !== simulation ||
      tick <= previousTick ||
      scene.tick !== tick ||
      at + presentUs > 90_000_000 ||
      acquireUs + encodeSubmitUs + copyPngUs + presentCallUs > presentUs
    )
      fail(`frame ordering/timing ${i}`);
    previousTick = tick;
    const sampled = i === 0 || i % every === 0 || i === rows.length - 1;
    if (sampled !== (r.pngSha256 !== null) || (!sampled && copyPngUs !== 0)) fail(`sample schedule ${i}`);
    const inputNs = integer(work.inputAtNs),
      presentNs = integer(work.cpuPresentAtNs);
    if (
      inputNs < previousEnd ||
      presentNs > 90_000_000_000 ||
      Math.floor(inputNs / 1000) !== at ||
      presentNs < inputNs ||
      Math.floor((presentNs - inputNs) / 1000) !== presentUs
    )
      fail(`work timestamps ${i}`);
    previousEnd = presentNs;
    const elapsedNs = presentNs - inputNs;
    const upload = obj(work.upload),
      gpuSceneMs = work.gpuSceneMs === null ? null : num(work.gpuSceneMs);
    const metrics = {
      acquireUs,
      encodeSubmitUs,
      copyPngUs,
      presentCallUs,
      stepNs: integer(work.stepNs),
      renderLiftNs: integer(work.renderLiftNs),
      packUploadNs: integer(work.packUploadNs),
      gpuSceneMs,
      vertexBytes: integer(upload.vertexBytes),
      indexBytes: integer(upload.indexBytes),
      uniformBytes: integer(upload.uniformBytes),
    };
    geometryBytes += metrics.vertexBytes + metrics.indexBytes;
    uniformBytes += metrics.uniformBytes;
    geometryBuffers += integer(upload.geometryBuffersCreated);
    if (integer(work.witMeshPayloadBytes) > 0) meshUpdates++;
    if (gpuSceneMs === null) missingGpu++;
    if (metrics.stepNs + metrics.renderLiftNs + metrics.packUploadNs > elapsedNs)
      fail(`phase exceeds frame ${i}`);
    const frame: Frame = {
      id: i,
      input,
      inputAtNs: inputNs,
      elapsedNs,
      simulationMs: simulation,
      tick,
      state: digest(r.stateSha256),
      scene,
      presentUs,
      metrics,
    };
    if (sampled) {
      samples++;
      const name = `frame-${String(i).padStart(4, '0')}.png`;
      expectedNames.add(name);
      const png = await member(directory, name, (width === 960 ? 3 : 9) * 1024 * 1024),
        pngSha256 = digest(r.pngSha256);
      const header = new DataView(png.buffer, png.byteOffset, png.byteLength);
      if (
        hash(png) !== pngSha256 ||
        png.length < 33 ||
        !equal(Array.from(png.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]) ||
        header.getUint32(8) !== 13 ||
        header.getUint32(12) !== 0x49484452 ||
        header.getUint32(16) !== width ||
        header.getUint32(20) !== height
      )
        fail(`PNG ${i}`);
      frame.png = png;
      frame.pngSha256 = pngSha256;
    }
    frames.push(frame);
  }
  if (
    samples > 32 ||
    p.capturedFrames !== samples ||
    p.simulationMs !== simulation ||
    p.geometryBytes !== geometryBytes ||
    p.uniformBytes !== uniformBytes ||
    p.meshUpdates !== meshUpdates ||
    p.geometryBuffersCreated !== geometryBuffers ||
    p.missingGpuSamples !== missingGpu ||
    m.finalStateSha256 !== frames[frames.length - 1]!.state
  )
    fail('profile totals');
  if (typeof p.timestampQueries !== 'boolean' || (!p.timestampQueries && missingGpu !== frames.length))
    fail('GPU receipt');
  const ms = obj(p.milliseconds);
  const checks: Record<string, number[]> = {
    inputToPresent: frames.map((f) => f.presentUs / 1000),
    acquire: frames.map((f) => f.metrics.acquireUs / 1000),
    encodeSubmit: frames.map((f) => f.metrics.encodeSubmitUs / 1000),
    copyPng: frames.map((f) => f.metrics.copyPngUs / 1000),
    copyPngSampled: frames.filter((f) => f.pngSha256 !== undefined).map((f) => f.metrics.copyPngUs / 1000),
    presentCall: frames.map((f) => f.metrics.presentCallUs / 1000),
    step: frames.map((f) => f.metrics.stepNs / 1e6),
    renderLift: frames.map((f) => f.metrics.renderLiftNs / 1e6),
    packUpload: frames.map((f) => f.metrics.packUploadNs / 1e6),
    gpuScene: frames.flatMap((f) => (f.metrics.gpuSceneMs === null ? [] : [f.metrics.gpuSceneMs])),
  };
  for (const [name, values] of Object.entries(checks))
    if (!equal(ms[name], summary(values))) fail(`profile summary ${name}`);
  const finalBytes = await member(directory, 'final.json', 64 * 1024);
  const final = checkpoint(parse(finalBytes));
  if (!equal(final.identity, { ...initial, stateSha256: m.finalStateSha256 }) || final.tick !== previousTick)
    fail('final checkpoint');
  const entries = await readdir(directory);
  if (entries.length !== expectedNames.size || entries.some((name) => !expectedNames.has(name)))
    fail('surplus directory members');
  return {
    pin,
    manifest: bytes,
    final: finalBytes,
    profile: profileBytes,
    trace: traceBytes,
    checkpoint: JSON.stringify(m.initial),
    profilePin: profileSha256,
    initial,
    viewport: { width, height },
    adapter,
    frames,
  };
}

/** Compares in frame order. Budget is an explicit absolute candidate CPU present limit. */
export function firstDifference(
  a: Recording,
  b: Recording,
  budgetUs?: number,
): { id: number; kind: string } | undefined {
  if (
    !equal(a.initial, b.initial) ||
    !equal(a.viewport, b.viewport) ||
    a.adapter !== b.adapter ||
    a.frames.length !== b.frames.length
  )
    throw new Error('Incompatible recordings');
  if (budgetUs !== undefined) integer(budgetUs, 1, 90_000_000);
  for (let i = 0; i < a.frames.length; i++) {
    const x = a.frames[i]!,
      y = b.frames[i]!;
    if (x.scene.contract !== y.scene.contract || !!x.scene.camera !== !!y.scene.camera)
      throw Error('Incompatible scene contracts');
    if (x.id !== i || y.id !== i) throw new Error('Incompatible frame ordering');
    if (!equal(x.input, y.input)) return { id: i, kind: 'input' };
    if (x.tick !== y.tick || x.state !== y.state) return { id: i, kind: 'state' };
    if (
      !equal(x.scene.camera, y.scene.camera) ||
      !equal(x.scene.eye, y.scene.eye) ||
      !equal(x.scene.target, y.scene.target) ||
      !equal(x.scene.fovY, y.scene.fovY)
    )
      return { id: i, kind: 'camera' };
    if (
      x.scene.meshSha256 !== y.scene.meshSha256 ||
      x.scene.meshBytes !== y.scene.meshBytes ||
      x.scene.revision !== y.scene.revision ||
      x.scene.placements !== y.scene.placements ||
      x.scene.pages !== y.scene.pages ||
      x.scene.activeVertices !== y.scene.activeVertices
    )
      return { id: i, kind: 'mesh' };
    if (!equal(x.scene, y.scene)) return { id: i, kind: 'scene' };
    if ((x.pngSha256 === undefined) !== (y.pngSha256 === undefined)) return { id: i, kind: 'pixels-missing' };
    if (x.pngSha256 !== y.pngSha256) return { id: i, kind: 'pixels' };
    if (budgetUs !== undefined && y.elapsedNs > budgetUs * 1000) return { id: i, kind: 'budget' };
  }
  return undefined;
}

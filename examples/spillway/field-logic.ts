// Pure, host-side packing/planning; input is an already validated active snapshot.
export type FieldPage = {
  slot: number;
  cells: 8 | 16 | 32;
  origin: [number, number];
  extent: number;
  baseHeight: number;
  amplitude: number;
  moisture: number;
  rgb: [number, number, number];
};
export type Camera = { eye: [number, number, number]; target: [number, number, number]; fovY: number };
export const SLOT_VERTICES = 1353,
  STRIDE = 36,
  RECORD_BYTES = 64,
  CAPACITY = 64;
export const ATLAS_BYTES = CAPACITY * SLOT_VERTICES * STRIDE;
export const ranges = { 8: [0, 576], 16: [576, 1920], 32: [2496, 6912] } as const;

export function descriptor(p: FieldPage): Uint8Array {
  const bytes = new Uint8Array(RECORD_BYTES),
    v = new DataView(bytes.buffer);
  [p.origin[0], p.origin[1], p.extent, p.baseHeight, p.amplitude, p.moisture, 0, 0, ...p.rgb, 0].forEach(
    (x, i) => v.setFloat32(i * 4, x, true),
  );
  v.setUint32(48, p.cells, true);
  v.setUint32(52, p.slot, true);
  return bytes;
}
export function changed(pages: readonly FieldPage[], prior: ReadonlyMap<number, Uint8Array>, force = false) {
  const records: Uint8Array[] = [];
  for (const p of pages) {
    const row = descriptor(p),
      old = prior.get(p.slot);
    if (force || !old || row.some((v, i) => v !== old[i])) records.push(row);
  }
  const packed = new Uint8Array(records.length * RECORD_BYTES);
  records.forEach((row, i) => packed.set(row, i * RECORD_BYTES));
  return { records, packed };
}
export function gridIndices(): Uint32Array {
  const out: number[] = [];
  for (const n of [8, 16, 32]) {
    for (let z = 0; z < n; z++)
      for (let x = 0; x < n; x++) {
        const a = z * (n + 1) + x,
          b = a + 1,
          c = a + n + 1,
          d = c + 1;
        out.push(a, c, b, b, c, d);
      }
    for (let side = 0; side < 4; side++)
      for (let i = 0; i < n; i++) {
        const a = (n + 1) ** 2 + side * 2 * (n + 1) + i * 2;
        out.push(a, a + 2, a + 1, a + 2, a + 3, a + 1);
      }
  }
  return new Uint32Array(out);
}
// Analytic oracle, compared with tolerance (CPU and WGSL transcendental rounding differs).
export function oracle(p: FieldPage, xIndex: number, zIndex: number): number[] {
  if (
    !Number.isInteger(xIndex) ||
    !Number.isInteger(zIndex) ||
    xIndex < 0 ||
    zIndex < 0 ||
    xIndex > p.cells ||
    zIndex > p.cells
  )
    throw Error('Invalid sample');
  const x = p.origin[0] + (p.extent * xIndex) / p.cells,
    z = p.origin[1] + (p.extent * zIndex) / p.cells;
  const sx = Math.sin(x * 0.1),
    cx = Math.cos(x * 0.1),
    sz = Math.sin(z * 0.1),
    cz = Math.cos(z * 0.1);
  const height = p.baseHeight + p.amplitude * sx * cz,
    dx = p.amplitude * 0.1 * cx * cz,
    dz = -p.amplitude * 0.1 * sx * sz;
  const inv = 1 / Math.hypot(dx, 1, dz),
    m = Math.max(0, Math.min(1, p.moisture));
  return [
    x,
    height,
    z,
    -dx * inv,
    inv,
    -dz * inv,
    ...p.rgb.map((c, i) => c * (1 - m) + [0.03, 0.23, 0.38][i] * m),
  ];
}
// Duplicated side vertices run clockwise viewed from above, top then bottom.
export function skirtOracle(p: FieldPage, side: number, along: number, bottom: boolean): number[] {
  if (
    !Number.isInteger(side) ||
    side < 0 ||
    side > 3 ||
    !Number.isInteger(along) ||
    along < 0 ||
    along > p.cells
  )
    throw Error('Invalid skirt sample');
  const n = p.cells;
  const coords = [
    [along, 0],
    [n, along],
    [n - along, n],
    [0, n - along],
  ][side];
  const top = oracle(p, coords[0], coords[1]);
  const normal = [
    [0, 0, -1],
    [1, 0, 0],
    [0, 0, 1],
    [-1, 0, 0],
  ][side];
  return [
    top[0],
    bottom ? p.baseHeight - Math.abs(p.amplitude) - 2 : top[1],
    top[2],
    ...normal,
    ...top.slice(6).map((c) => c * 0.65),
  ];
}
type V = [number, number, number];
const cross = (a: V, b: V): V => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const norm = (a: V, fallback: V): V => {
  const n = Math.hypot(...a);
  return n > 1e-10 ? [a[0] / n, a[1] / n, a[2] / n] : fallback;
};
// Native scene.wgsl's left-handed basis, clipping, fog distance and gamma setting.
export function sceneUniform(camera: Camera, aspect: number): Float32Array {
  const e = camera.eye,
    t = camera.target;
  const f = norm([t[0] - e[0], t[1] - e[1], t[2] - e[2]], [0, 0, 1]);
  const r = norm(cross(Math.abs(f[1]) > 0.999 ? [0, 0, 1] : [0, 1, 0], f), [1, 0, 0]);
  const u = cross(f, r),
    tan = Math.tan(camera.fovY * 0.5);
  const sun = norm([0.4, 0.8, 0.3], [0, 1, 0]);
  return new Float32Array([
    ...e,
    0.018,
    ...r,
    tan * aspect,
    ...u,
    tan,
    ...f,
    3600,
    ...sun,
    0,
    0.35,
    0.48,
    0.68,
    0,
    18,
    1,
    0,
    0,
  ]);
}

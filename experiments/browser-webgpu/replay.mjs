export const seed = 0x4c4f4f50;
export const count = 8192;
export const warmup = 60;
export const samples = 600;
export const edit = warmup + samples / 2;

// One fixed input sample per tick, independent of rAF cadence. Header is camera.xy,
// obstacle.xy; each remaining vec4 is world position and velocity per tick.
export function simulation() {
  let state = seed;
  function random() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  }
  const data = new Float32Array(4 + 4 * count);
  data.set([0, 0, 860, 490]);
  for (let i = 4; i < data.length; i += 4) {
    data[i] = random() * 2400;
    data[i + 1] = random() * 1400;
    data[i + 2] = random() * 2 - 1;
    data[i + 3] = random() * 2 - 1;
  }
  return { data, step(tick) {
    const phase = tick % 240;
    data[0] += phase < 120 ? 2 : -2;
    data[1] += phase < 60 || phase >= 180 ? 1 : -1;
    if (tick === edit) data.set([1100, 720], 2);
    for (let i = 4; i < data.length; i += 4) {
      data[i] = (data[i] + data[i + 2] + 2400) % 2400;
      data[i + 1] = (data[i + 1] + data[i + 3] + 1400) % 1400;
    }
  } };
}

export function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(sorted.length * p / 100) - 1];
  return { p50: percentile(50), p95: percentile(95), p99: percentile(99), max: sorted.at(-1) };
}

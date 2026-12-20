import type { State } from './basin.js';

// Orthographic survey for clients without WebGPU. It shares only logical
// data and selection with the perspective renderer, not the picking ray.
export function survey(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This browser has no supported canvas.');
  return {
    draw(state: State) {
      const rect = canvas.getBoundingClientRect();
      canvas.width = Math.max(1, Math.round(rect.width * devicePixelRatio));
      canvas.height = Math.max(1, Math.round(rect.height * devicePixelRatio));
      const w = canvas.width / 8,
        h = canvas.height / 8;
      ctx.fillStyle = '#142d38';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `bold ${Math.min(w, h) * 0.25}px monospace`;
      for (let slot = 0; slot < 64; slot++) {
        const x = w * (slot % 8),
          y = h * Math.floor(slot / 8);
        const height = state.height[slot],
          water = state.water[slot];
        ctx.fillStyle = water
          ? `hsl(194 55% ${65 - Math.min(34, water * 4)}%)`
          : `hsl(38 45% ${82 - height * 1.4}%)`;
        ctx.fillRect(x + 1, y + 1, w - 2, h - 2);
        ctx.fillStyle = water || height >= 20 ? '#fff' : '#132b33';
        ctx.fillText(`${height}/${water}`, x + w / 2, y + h * 0.72);
      }
    },
    pick(x: number, y: number) {
      const r = canvas.getBoundingClientRect();
      const i = Math.floor(((x - r.left) * 8) / r.width),
        j = Math.floor(((y - r.top) * 8) / r.height);
      return i >= 0 && i < 8 && j >= 0 && j < 8 ? j * 8 + i : null;
    },
  };
}

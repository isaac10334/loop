import geometry from './machine/geometry.json';

export const pct = (v: number) => `${100 * v}%`;
export const point = (xy: number[]) => `${pct(xy[0]!)} ${pct(xy[1]!)}`;
export const shift = (vector: number[], n: number) => `translate(${pct(vector[0]! * n)},${pct(vector[1]! * n)})`;
export const clamp = (n: number) => Math.min(1,Math.max(0,n));
const { pivot, pin, stroke } = geometry;
const x = pin[0]! - pivot[0]!, y = .9 * (pin[1]! - pivot[1]!);
const amount = Math.hypot(x,y);

/** Project the crank pin along the measured X-axle arc. Keep arm width and grip orientation. */
export function crank(n: number) {
  const f = clamp(n) * (stroke.length - 1);
  const start = Math.min(stroke.length - 2,Math.floor(f));
  const delta = [0,1].map(i => stroke[start]![i]! * (1 - f + start) + stroke[start+1]![i]! * (f - start));
  const dx = x + delta[0]!, dy = y + delta[1]! * .9;
  const reference = Math.atan2(y,x), target = Math.atan2(dy,dx);
  return {
    arm: `rotate(${target}rad) scaleX(${Math.hypot(dx,dy)/amount}) rotate(${-reference}rad)`,
    grip: shift(delta,1),
  };
}
/** Accelerate into the stop, hold through the change of hands, return on the spring. */
export const ease = (n: number) => { const t = clamp(n); return t*t*(3-2*t); };
export const pull = (n: number) => n < .46 ? ease(n/.46) : 1-ease((n-.59)/.41);
export const feedSheet = (n: number) => n < .51 ? .12*ease(n/.38) : .12+.88*ease((n-.51)/.49);

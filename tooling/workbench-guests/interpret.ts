const GAIN: number = 1;

export function interpret(delta: number, base: number): number {
  return base + delta * GAIN;
}

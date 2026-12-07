/** Check a finite numeric range on the decimal grid rooted at its minimum. */
export function isRangeValue(value: unknown, min: unknown, max: unknown, step: unknown): boolean {
  if (!finite(value) || !finite(min) || !finite(max) || !finite(step) ||
      min >= max || step <= 0 || value < min || value > max) return false;

  // Use each number's shortest round-tripping decimal, as emitted to HTML/JSON.
  // Floating-point modulo would incorrectly reject ordinary steps like 0.1.
  const numbers = [value, min, step].map(decimal);
  const scale = Math.min(...numbers.map(({ exponent }) => exponent));
  const asInteger = ({ digits, exponent }: ReturnType<typeof decimal>) => digits * 10n ** BigInt(exponent - scale);
  return (asInteger(numbers[0]!) - asInteger(numbers[1]!)) % asInteger(numbers[2]!) === 0n;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function decimal(value: number) {
  const [mantissa, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = mantissa!.split(".");
  return { digits: BigInt(whole + fraction), exponent: Number(exponent) - fraction.length };
}

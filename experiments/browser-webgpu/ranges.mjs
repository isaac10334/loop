// Byte offsets are relative to the scene view, including when it is a subarray.
// Compare storage bits so signed zero and NaN payloads survive the transfer.
export function dirtyRanges(previous, next) {
  if (previous.length !== next.length) throw new RangeError('Scene length changed');
  const before = new Uint32Array(previous.buffer, previous.byteOffset, previous.length);
  const after = new Uint32Array(next.buffer, next.byteOffset, next.length);
  const ranges = [];
  for (let i = 0; i < after.length;) {
    if (before[i] === after[i]) {
      i++;
      continue;
    }
    // A moving frame can otherwise issue thousands of tiny writes.
    if (ranges.length === 64) return [[0, next.byteLength]];
    const start = i++;
    while (i < after.length && before[i] !== after[i]) i++;
    ranges.push([start * 4, (i - start) * 4]);
  }
  return ranges;
}

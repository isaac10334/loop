import { crc32, deflateSync, inflateSync } from 'node:zlib';

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export type Size = { width: number; height: number };

// This is not a general PNG importer. Accept only the single IDAT, unfiltered
// RGBA8, stored-block encoding produced by game_host::write_png_rgba. Check
// the block layout before inflating: the exact output size is known up front.
export function decode(png: Uint8Array, { width, height }: Size) {
  const b = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  const stride = width * 4 + 1,
    length = stride * height;
  const n = length + 5 * Math.ceil(length / 65535) + 6;
  function reject(): never {
    throw Error('Invalid native RGBA capture');
  }
  if (
    !((width === 960 && height === 540) || (width === 1920 && height === 1080)) ||
    b.length !== 57 + n ||
    !b.subarray(0, 8).equals(signature)
  )
    reject();
  function chunk(offset: number, tag: string, size: number) {
    const end = offset + 8 + size;
    if (
      b.readUInt32BE(offset) !== size ||
      b.toString('latin1', offset + 4, offset + 8) !== tag ||
      b.readUInt32BE(end) !== crc32(b.subarray(offset + 4, end))
    )
      reject();
    return b.subarray(offset + 8, end);
  }
  const header = chunk(8, 'IHDR', 13);
  if (
    header.readUInt32BE(0) !== width ||
    header.readUInt32BE(4) !== height ||
    !header.subarray(8).equals(Buffer.from([8, 6, 0, 0, 0]))
  )
    reject();
  const compressed = chunk(33, 'IDAT', n);
  chunk(45 + n, 'IEND', 0);
  if (compressed.readUInt16BE(0) !== 0x7801) reject();
  for (let i = 2, left = length; left > 0; ) {
    const count = Math.min(left, 65535);
    if (
      compressed[i] !== Number(left === count) ||
      compressed.readUInt16LE(i + 1) !== count ||
      compressed.readUInt16LE(i + 3) !== 65535 - count
    )
      reject();
    i += 5 + count;
    left -= count;
  }
  const rows = inflateSync(compressed, { maxOutputLength: length });
  if (rows.length !== length) reject();
  for (let i = 0; i < length; i += stride) if (rows[i] !== 0) reject();
  return rows;
}

function chunk(tag: string, data: Uint8Array) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length);
  out.write(tag, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}
// Losslessly repack pixels for the standalone HTML. The exact original PNGs
// are kept separately for byte-pinned replay, never replaced by this encoding.
export function picture(rows: Uint8Array, { width, height }: Size, level = 1) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8);
  return Buffer.concat([
    signature,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A sample reel, not wall-clock playback. Each picture is a full frame from
 * picture() above. Never mux files supplied by the recording directly. */
export function sampleReel(pictures: Buffer[], { width, height }: Size) {
  if (!pictures.length || pictures.length > 32) throw Error('Expected 1–32 samples');
  const control = Buffer.alloc(8);
  control.writeUInt32BE(pictures.length);
  control.writeUInt32BE(1, 4);
  const out = [pictures[0]!.subarray(0, 33), chunk('acTL', control)];
  let sequence = 0;
  for (const [i, png] of pictures.entries()) {
    const header = Buffer.alloc(26);
    header.writeUInt32BE(sequence++);
    header.writeUInt32BE(width, 4);
    header.writeUInt32BE(height, 8);
    // One tenth of a second per sample. Source blend, no disposal, one play.
    header.writeUInt16BE(1, 20);
    header.writeUInt16BE(10, 22);
    out.push(chunk('fcTL', header));
    if (i === 0) out.push(png.subarray(33, -12));
    else {
      const id = Buffer.alloc(4);
      id.writeUInt32BE(sequence++);
      out.push(chunk('fdAT', Buffer.concat([id, png.subarray(41, -16)])));
    }
  }
  out.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(out);
}

export function difference(a: Uint8Array, b: Uint8Array, size: Size) {
  const { width, height } = size,
    stride = 4 * width + 1;
  let left = width,
    top = height,
    right = -1,
    bottom = -1,
    pixels = 0,
    peak = 0;
  const image = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * stride + 1 + x * 4;
      let delta = 0;
      for (let c = 0; c < 4; c++) {
        const d = Math.abs(a[i + c]! - b[i + c]!);
        delta = Math.max(delta, d);
        if (c < 3) image[i + c] = d;
      }
      image[i + 3] = 255;
      if (!delta) continue;
      // A pure opacity difference would otherwise be invisible on black.
      if (a[i + 3] !== b[i + 3]) image[i] = image[i + 2] = 255;
      pixels++;
      peak = Math.max(peak, delta);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  return { image, pixels, peak, bounds: pixels ? { left, top, right, bottom } : null };
}

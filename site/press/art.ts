// Nocturne · original two-colour drawing, in 1200 × 960 plate coordinates.
// The slide encodes *ink demand*, not RGB appearance. A shape may cut away
// both separations, print one of them, or ask for an overprint.
export type Screen = 'halftone' | 'engraving';
type Plate = 'both' | 'key' | 'spot';
type Paint = string | CanvasGradient;
const width = 1200, height = 960;
// The blue channel distinguishes a wash from antialiasing on solid linework.
const ink = (key: number, spot = 0) => {
  const wash = (key > 0 && key < 100) || (spot > 0 && spot < 100);
  return `rgb(${key}% ${spot}% ${wash ? 100 : 0}%)`;
};
const key = ink(100), spot = ink(0, 100), paper = ink(0), black = ink(100, 100);

function slide(c: CanvasRenderingContext2D) {
  const shape = (d: string, paint: Paint, stroke = 0) => {
    const path = new Path2D(d);
    if (stroke) {
      c.lineWidth = stroke;
      c.strokeStyle = paint;
      c.stroke(path);
    } else {
      c.fillStyle = paint;
      c.fill(path);
    }
  };
  const oval = (x: number, y: number, rx: number, ry: number, paint: Paint, angle = 0) => {
    c.beginPath();
    c.ellipse(x, y, rx, ry, angle, 0, 2 * Math.PI);
    c.fillStyle = paint;
    c.fill();
  };
  const disc = (x: number, y: number, r: number, paint: Paint) => oval(x, y, r, r, paint);
  const star = (x: number, y: number, r: number, paint: Paint) => {
    c.save();
    c.translate(x, y);
    c.scale(r, r);
    shape('M0 -1 Q.08 -.08 .8 0 Q.08 .08 0 1 Q-.08 .08 -.8 0 Q-.08 -.08 0 -1', paint);
    c.restore();
  };
  const wash = (x: number, y: number, radius: number, a: string, b: string) => {
    const gradient = c.createRadialGradient(x, y, 0, x, y, radius);
    gradient.addColorStop(0, a);
    gradient.addColorStop(1, b);
    return gradient;
  };
  c.lineJoin = 'round';
  c.lineCap = 'round';
  c.fillStyle = paper;
  c.fillRect(0, 0, width, height);
  c.translate(600, 0);
  // The moon is a knockout in a fading field, set inside a hairline orbit.
  const sky = wash(0, 100, 519, ink(0, 98), ink(0, 20));
  disc(0, 368, 302, sky);
  shape('M-214 134 A317 317 0 0 1 214 134', spot, 1.5);
  for (let i = -11; i <= 11; i++) {
    c.save();
    c.translate(0, 368);
    c.rotate(i * Math.PI / 48);
    shape('M0 -314 V-321', spot, i % 4 === 0 ? 3 : 1);
    c.restore();
  }
  shape('M-17 103 A65 65 0 1 0 64 180 A59 59 0 0 1 -17 103', paper);
  star(5, 144, 23, paper);
  star(40, 164, 9, paper);
  disc(47, 126, 3, paper);
  star(0, 274, 13, paper);

  function hindwing() {
    shape('M18 426 Q216 332 359 439 Q369 497 328 554 Q333 587 298 623 Q298 651 266 684 Q245 749 325 793 Q246 808 181 713 Q140 714 112 677 Q65 678 40 607 Q17 547 18 426', key);
    shape('M28 469 Q205 357 342 445 Q347 505 312 547 Q318 585 282 617 Q281 646 242 679 Q235 733 298 786 Q242 772 190 693 Q159 700 122 660 Q76 654 55 603Z', spot);
    shape('M39 493 L335 447 Q307 574 235 610 Q220 663 177 657 Q99 640 77 583Z', wash(201, 582, 139, spot, ink(87, 100)));
    shape('M55 529 Q86 628 126 622 Q182 668 216 631 Q265 623 283 576 Q315 547 326 517 Q319 573 274 606 Q268 644 233 657 Q217 708 271 763 Q205 720 202 670 Q159 686 121 644 Q72 640 55 529', key);
    shape('M294 792 Q234 770 199 691 M131 657 Q147 675 178 687 M224 677 Q230 652 249 644 M274 626 Q266 641 254 646 M79 625 Q89 643 113 652', paper, 3);
    for (const [x, y, angle, size] of [[95,604,.7,10],[129,631,.29,14],[171,649,.12,15],[216,642,-.49,14],[254,619,-.82,14],[286,579,-.93,11],[299,550,-.75,7]]) {
      oval(x, y, size, size * .39, paper, angle);
    }
    shape('M35 466 Q97 563 120 620 M52 473 Q65 539 84 607 M40 481 Q146 533 308 554 M122 520 Q233 570 276 606', key, 3);
    // A pair of concentric markings, not quite centred on the pupil.
    oval(187, 548, 88, 90, key, -.5);
    oval(187, 551, 80, 81, paper);
    oval(187, 547, 76, 75, key);
    oval(187, 551, 70, 66, wash(177, 593, 103, spot, ink(0, 56)), -.4);
    for (let i = -17; i <= 17; i++) {
      c.save();
      c.translate(187, 548);
      c.rotate(i * .111);
      shape(`M0 70 Q-1 63 5 ${i % 4 ? 58 : 51} Q2 64 2 70Z`, key);
      c.restore();
    }
    disc(187, 548, 54, black);
    disc(186, 546, 48, key);
    shape('M207 519 A32 32 0 1 1 159 557 A30 30 0 0 0 207 519', paper);
    star(178, 537, 15, paper);
    disc(162, 551, 3.5, spot);
    shape('M146 565 Q162 603 205 591 M151 580 Q166 597 185 597', spot, 1.6);
  }

  function forewing() {
    shape('M19 382 C110 229 335 151 511 140 Q557 136 542 177 Q530 236 502 264 Q507 299 470 336 Q476 376 423 406 Q418 442 363 455 Q337 497 284 492 Q234 531 162 500 Q91 511 19 465Z', key);
    shape('M26 397 C171 183 450 159 524 151 Q539 174 494 246 Q494 290 456 321 Q454 364 404 393 Q386 430 349 434 Q301 488 270 472 Q213 507 167 480 Q83 484 26 451Z', wash(300, 314, 256, ink(4), ink(85)));
    // Sweep of the costa and a pale ribbon cutting across the veins.
    shape('M26 399 C171 205 429 158 522 159 C376 169 152 272 26 399', paper);
    shape('M24 442 Q144 356 158 342 Q181 265 285 217 Q218 266 201 316 Q183 397 138 465 Q124 433 24 442', key);
    shape('M40 441 Q164 369 237 355 Q278 437 359 410 Q205 534 40 441', wash(214, 443, 135, ink(8, 100), ink(89, 100)));
    shape('M108 452 Q217 387 250 430 Q217 418 108 452 M49 418 Q106 354 166 328 Q115 361 49 418', paper);
    shape('M38 426 Q204 332 248 319 M38 433 Q217 393 279 395 M40 441 Q146 447 181 486 M45 442 Q203 422 270 475 M43 446 Q123 471 131 484 M288 313 Q381 362 402 399 M292 313 Q388 302 458 333 M287 310 Q405 232 500 258 M194 315 Q356 190 506 164', key, 4);
    shape('M287 307 Q396 227 500 175 M316 308 Q386 333 436 366 M292 307 Q363 368 354 438 M290 300 Q412 255 469 292 M237 320 Q234 269 310 219', key, 2);
    shape('M532 149 Q485 231 446 243 Q400 350 369 361 Q358 403 290 427 Q222 479 166 463 Q108 480 52 455 Q159 530 266 488 Q400 475 457 367 Q508 283 532 149', key);
    shape('M514 199 Q475 259 446 265 Q409 347 378 373 Q350 419 307 427 Q256 472 185 470 Q280 512 356 434 Q412 423 437 364 Q465 339 477 298 Q501 273 514 199', wash(420, 360, 220, ink(76), ink(97)));
    shape('M524 160 Q457 230 441 233 Q400 335 359 352 Q350 401 287 415 Q220 469 152 457 Q236 485 293 428 Q363 417 371 363 Q415 339 452 246 Q499 212 524 160', paper);
    for (const [x, y, angle, size] of [[482,237,-.85,20],[448,292,-.95,24],[411,352,-.71,23],[366,405,-.62,22],[300,454,-.4,22],[231,480,-.2,15]]) {
      oval(x, y, size, size * .48, spot, angle);
      oval(x + 6, y + 8, size, size * .38, key, angle);
      oval(x + 21, y + 14, size * .67, 3, paper, angle);
    }
    shape('M523 155 Q493 232 501 256 M497 267 Q494 292 468 323 M461 344 Q446 381 416 397 M409 406 Q399 432 358 445 M347 450 Q317 484 284 481 M269 486 Q243 500 210 498', paper, 2);
    // Fine notches along the scalloped outer margin.
    for (const [x, y, tilt] of [[517,197,-1.23],[482,281,-1.02],[445,351,-.95],[396,408,-.7],[332,461,-.49]]) {
      c.save();
      c.translate(x, y);
      c.rotate(tilt);
      for (let j = -3; j <= 3; j++) {
        const u = j * 4, v = 10 - j * j * .44;
        shape(`M${u} ${v} l-3 ${j % 2 ? -10 : -6} L${u + 1.8} ${v}Z`, paper);
      }
      c.restore();
    }
    shape('M455 184 Q427 185 369 219 Q408 211 420 228 Q425 202 455 184', spot);
    oval(139, 385, 19, 7, spot, -.85);
    oval(114, 409, 9, 4, spot, -.65);
    oval(164, 359, 10, 4, paper, -.95);
    // Forewing ocellus and the two horns of reflected light.
    oval(293, 313, 99, 84, key, -.57);
    oval(295, 316, 94, 79, paper, -.57);
    oval(294, 316, 87, 74, wash(260, 272, 108, ink(0, 10), spot), -.57);
    oval(289, 319, 65, 58, key, -.57);
    shape('M245 346 C254 256 345 275 344 309 Q287 285 245 346', paper);
    shape('M252 363 Q328 358 350 314 Q323 382 252 363', spot);
    star(303, 326, 21, paper);
    disc(278, 338, 4, paper);
    shape('M234 325 Q253 255 320 267 M258 366 Q316 377 357 317 M227 308 Q237 278 259 265', key, 1.6);
    shape('M243 321 Q268 278 320 284 M288 347 Q317 343 332 320 M307 347 Q328 341 337 327', paper, 1.35);
    shape('M55 397 Q97 343 149 314 M72 385 Q98 355 123 343 M66 379 Q103 341 140 323', key, 2);
  }

  function antenna() {
    shape('M10 361 Q50 246 183 167 Q92 231 83 274 Q48 285 10 361', black);
    for (let i = 0; i < 37; i++) {
      const t = i / 37;
      const x = 22 + 75 * t + 86 * t * t, y = 333 - 205 * t + 39 * t * t;
      const length = 29 * Math.sin(t * 3.14);
      shape(`M${x} ${y} q${-length * .46} -14 ${length * .32} ${-length * 1.7} M${x} ${y} q6 0 ${length * 1.4} ${-length * .54}`, key, 2.8);
    }
  }

  for (const sign of [1, -1]) {
    c.save();
    c.scale(sign, 1);
    hindwing();
    forewing();
    antenna();
    star(265, 94, 26, key);
    star(383, 111, 9, spot);
    star(489, 489, 29, spot);
    star(415, 582, 13, key);
    star(386, 721, 26, key);
    disc(454, 665, 4, spot);
    disc(463, 457, 4, key);
    disc(179, 106, 4, spot);
    c.restore();
  }
  star(-435, 713, 9, key);
  star(510, 453, 11, spot);
  star(-292, 71, 9, spot);
  disc(277, 131, 3, key);
  disc(-441, 517, 3, spot);

  shape('M-27 460 Q-53 600 0 709 Q53 600 27 460', key);
  for (let i = 0; i < 8; i++) {
    const w = 32 - .31 * i * i, y = 487 + i * 26;
    shape(`M${-w} ${y} Q0 ${y + 14} ${w} ${y} Q0 ${y + 39} ${-w} ${y}`, i % 3 === 1 ? spot : paper);
    shape(`M${-w + 5} ${y + 12} Q0 ${y + 26} ${w - 5} ${y + 12}`, key, 2);
  }
  oval(0, 368, 32, 29, key);
  oval(0, 430, 44, 73, key);
  for (const sign of [-1, 1]) {
    c.save();
    c.scale(sign, 1);
    for (let i = 0; i < 19; i++) {
      const x = 28 + Math.sin(i * .19) * 11, y = 383 + i * 4.6;
      shape(`M${x - 5} ${y} q12 -8 ${11 + i % 5} -20 q-3 22 -12 31Z`, key);
      if (i % 2) shape(`M${x} ${y} q5 -4 9 -13`, paper, 1.3);
    }
    disc(26, 358, 11, key);
    disc(27, 355, 4, paper);
    shape('M0 391 Q10 369 32 381 Q12 380 0 412', spot);
    shape('M0 483 Q36 436 21 394 Q50 436 0 483', paper);
    for (let i = 0; i < 13; i++) {
      const y = 404 + i * 5;
      shape(`M7 ${y} q11 -11 11 -17`, paper, 1.4);
    }
    c.restore();
  }
  star(0, 749, 24, spot);

  // Trim targets, title, plate number, and an actual two-ink control strip.
  for (const x of [-545, 545]) {
    disc(x, 57, 10, key);
    disc(x, 57, 8, paper);
    shape(`M${x - 16} 57 h32 M${x} 41 v32`, spot, 2.5);
  }
  shape('M-545 833 H545', key, 3);
  c.fillStyle = key;
  c.font = '900 82px Arial, sans-serif';
  c.fillText('NOCTURNE', -549, 916, 515);
  c.font = 'bold 17px monospace';
  c.fillText('LEPIDOPTERA', 141, 879, 125);
  c.fillText('TWO INKS', 141, 907, 125);
  c.fillStyle = spot;
  c.font = '900 82px Arial, sans-serif';
  c.fillText('02', 6, 916, 110);
  for (let i = 1; i <= 5; i++) {
    c.fillStyle = ink(i * 20);
    c.fillRect(253 + 38 * i, 862, 38, 26);
    c.fillStyle = ink(0, i * 20);
    c.fillRect(253 + 38 * i, 888, 38, 26);
  }
  disc(511, 888, 24, spot);
  disc(528, 888, 24, key);
  shape('M519.5 865.55 A24 24 0 0 1 519.5 910.45 A24 24 0 0 1 519.5 865.55', black);
}

/** The operators consume the same tone field. Tone and return value cover 0–255. */
type Operator = (x: number, y: number, tone: number, isSpot: boolean) => number;
const wave = Float32Array.from({ length: width }, (_, x) => 12 * Math.cos(x * .024) + 16 * Math.cos(x * .011));
const bend = Float32Array.from({ length: width / 2 + 1 }, (_, x) => Math.hypot(95, x));
const clamp = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
export const screens: Readonly<Record<Screen, Operator>> = {
  halftone(x, y, tone) {
    if (tone === 0 || tone === 255) return tone;
    // Rotate a square dot lattice through 45°. Dark tones join into islands.
    const u = (x + y) % 32 - 16, v = (x - y + height) % 32 - 16;
    return clamp((tone - (u * u + v * v) * .62) * 8);
  },
  engraving(x, y, tone, isSpot) {
    // Bend the burin strokes across the wings, crossing the two passes.
    if (tone === 0 || tone === 255) return tone;
    const dx = Math.abs(x - width / 2);
    const line = isSpot
      ? (y + 200 - bend[dx] * .14 - wave[dx] * .45) % 5 - 2.5
      : (y + 120 + bend[dx] * .38 + wave[dx] + wave[y] * .3) % 6 - 3;
    return clamp((tone * .0063 - Math.abs(line) + .5) * 255);
  },
};

function surface(doc: Document) {
  const canvas = doc.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Proof requires a 2D canvas');
  return ctx;
}

// Keep a bounded pair of separations for each screen. Register changes move
// only the spot; they never rerasterise the drawing or rescreen the plates.
function prepare(doc: Document) {
  const sheet = surface(doc);
  sheet.save();
  slide(sheet);
  sheet.restore();
  const source = sheet.getImageData(0, 0, width, height).data;
  // Precompute the two reflectance tables, including dry edges where the
  // paper tooth resists ink. Use the same native byte order as ImageData.
  const petrol = new Uint8ClampedArray(64 * 256 * 4), red = new Uint8ClampedArray(petrol.length);
  for (let i = 0; i < petrol.length; i += 4) {
    const grain = (i >> 10) - 16;
    const tone = (i >> 2) & 255;
    const tooth = grain * .34;
    const pigment = tone * (1 - (grain > 15 ? (grain - 15) * .009 : 0));
    petrol[i] = 248 + tooth - pigment * .91;
    petrol[i + 1] = 239 + tooth - pigment * .71;
    petrol[i + 2] = 215 + tooth - pigment * .61;
    red[i] = 255;
    red[i + 1] = 255 - pigment * (.75 - tooth * .003);
    red[i + 2] = 255 - pigment * (.87 - tooth * .003);
    red[i + 3] = petrol[i + 3] = 255;
  }
  const base = new Uint32Array(petrol.buffer), overlay = new Uint32Array(red.buffer);

  // The slide is opaque, so its spare alpha byte can hold the paper grain.
  // A sparse second range in the palettes leaves pale flecks in the ink.
  let seed = 321;
  for (let i = 3; i < source.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    source[i] = ((seed >>> 18) & 127) === 0 ? 32 + (seed >>> 27) : seed >>> 27;
  }

  function blankStock() {
    const stock = surface(doc);
    const image = stock.createImageData(width, height);
    const pixels = new Uint32Array(image.data.buffer);
    for (let i = 0; i < pixels.length; i++) pixels[i] = base[source[4 * i + 3] << 8];
    stock.putImageData(image, 0, 0);
    return stock.canvas;
  }
  let stock: HTMLCanvasElement | undefined;

  function expose(operator: Operator) {
    const k = surface(doc), s = surface(doc);
    const keyImage = k.createImageData(width, height), spotImage = s.createImageData(width, height);
    const kd = new Uint32Array(keyImage.data.buffer), sd = new Uint32Array(spotImage.data.buffer);
    for (let i = 0; i < kd.length; i++) {
      const index = 4 * i;
      let a = source[index], b = source[index + 1];
      if (source[index + 2] > 4) {
        const x = i % width, y = (i / width) | 0;
        if (a && a < 255) a = operator(x, y, a, false);
        if (b && b < 255) b = operator(x, y, b, true);
      }
      const grain = source[index + 3] << 8;
      kd[i] = base[grain + a];
      sd[i] = overlay[grain + b];
    }
    k.putImageData(keyImage, 0, 0);
    s.putImageData(spotImage, 0, 0);
    return { key: k.canvas, spot: s.canvas };
  }

  const cache: Partial<Record<Screen, ReturnType<typeof expose>>> = {};
  return (screen: Screen, register: number, plate: Plate) => {
    const pair = cache[screen] ??= expose(screens[screen]);
    if (plate === 'key') return pair.key;
    sheet.drawImage(plate === 'spot' ? (stock ??= blankStock()) : pair.key, 0, 0);
    sheet.globalCompositeOperation = 'multiply';
    sheet.drawImage(pair.spot, register, 0);
    sheet.globalCompositeOperation = 'source-over';
    return sheet.canvas;
  };
}

const printers = new WeakMap<Document, ReturnType<typeof prepare>>();

/**
 * Paint into an already sized 5:4 canvas. Positive register moves the spot
 * right in source units. No caller canvas is retained. To regenerate either
 * static proof, draw at 1200 × 960 with zero register and both plates, then
 * export the canvas as image/webp at quality 0.86.
 */
export function drawProof(canvas: HTMLCanvasElement, screen: Screen, register: number, plate: Plate = 'both'): void {
  if (!Number.isInteger(register) || Math.abs(register) > 6) throw new RangeError('Register must be an integer from -6 to 6');
  const dest = canvas.getContext('2d');
  if (!dest) throw new Error('Proof requires a 2D canvas');
  const doc = canvas.ownerDocument;
  let printSheet = printers.get(doc);
  if (!printSheet) {
    printSheet = prepare(doc);
    printers.set(doc, printSheet);
  }
  const sheet = printSheet(screen, register, plate);
  dest.save();
  try {
    dest.resetTransform();
    dest.globalAlpha = 1;
    dest.globalCompositeOperation = 'source-over';
    dest.imageSmoothingEnabled = true;
    // Only generate mipmaps for small thumbnails, where fine lines alias.
    dest.imageSmoothingQuality = canvas.width < width / 2 ? 'medium' : 'low';
    dest.drawImage(sheet, 0, 0, canvas.width, canvas.height);
  } finally {
    dest.restore();
  }
}

/** Original cover illustrations, generated at build time. Never accept registry art or CSS. */
import { tide } from '../labs/relay.js';
import { plot } from '../labs/transform.js';

const ink = '#103c3b', paper = '#fff5d6', red = '#e34a27', gold = '#ffc849', lake = '#82cfc4';
const repeat = (n: number, draw: (i: number) => string) => Array.from({ length: n }, (_, i) => draw(i)).join('');
const disk = (x: number, y: number, r: number, fill: string) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}"/>`;
const path = (d: string, fill = ink) => `<path d="${d}" fill="${fill}"/>`;
const line = (d: string, stroke = ink, width = 2) => `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${width}"/>`;
const mirror = (s: string) => `${s}<g transform="translate(500 0) scale(-1 1)">${s}</g>`;
const hatch = 'url(#hatch)';
const print = (bg: string, body: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 340">
  <defs>
  <pattern id="hatch" width="5" height="5" patternUnits="userSpaceOnUse"><path d="M0 5L5 0" stroke="${ink}" stroke-width="1.7"/></pattern>
  <pattern id="grain" width="5" height="5" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="${ink}"/></pattern>
  </defs><rect width="500" height="340" fill="${bg}"/>${body}
  <rect width="500" height="340" fill="url(#grain)" opacity=".13"/></svg>`;

const antenna = mirror(line('M250 103L208 280M245 124L245 245L213 269L250 275M242 146L250 150M238 166L250 173M233 188L250 202M227 213L250 228', ink, 5));
const peaks = 'M0 205L58 161L89 185L130 164L191 204L253 216L334 165L348 174L390 149L448 180L500 135V340H0Z';
const relay = print(red,
  disk(250, 184, 141, gold) + path(peaks, paper) + path(peaks, hatch) +
  path('M0 190L67 229L123 215L221 261L279 264L365 206L384 214L488 153L500 168V340H0Z', ink) +
  path('M0 206L83 259L131 243L204 275H301L382 238L409 231L500 182V340H0Z', lake) +
  path('M0 257L97 279L146 272L233 246L250 240L321 259L363 264L500 211V340H0Z') +
  antenna + repeat(5, i => line('M' + tide.map((cm, hour) => `${30 + hour * 40} ${307 + 9 * i - cm * .24}`).join('L'), lake, 1.5)) +
  mirror(repeat(5, i => {
    const r = 24 + i * 15;
    return line(`M${250 - r * .72} ${101 - r * .7}a${r} ${r} 0 0 0 0 ${r * 1.4}`, ink, i === 4 ? 6 : 3);
  })) + disk(250, 101, 16, ink) + disk(250, 101, 8, paper) +
  line('M83 95l22 5m-10 -14l-4 22M377 53l20 -6m-13 -7l6 20', paper, 3));

// The real five-lobe plot has rotational symmetry. Store only one sector,
// sampled every two degrees in the small cover print, and rotate it five times.
const sector = plot({ lobes: 5, twist: -4 }).map((points, pass) => {
  const coords = points.slice(0, 73).filter((_, i) => !(i % 2)).map(([x, y]) => `${Math.round(x * 10)} ${Math.round(y * 10)}`);
  return line('M' + coords.join('L'), pass < 17 ? lake : gold, 6);
}).join('');
const transform = print(ink,
  repeat(8, i => line(`M0 ${30 + i * 40}H500`, '#25504c', 1)) +
  `<g transform="translate(250 170)">` +
  repeat(100, i => `<path d="M0 -160v${i % 5 ? 3 : 9}" transform="rotate(${i * 3.6})" stroke="${paper}"/>`) +
  `<g transform="scale(.14) rotate(-17)"><defs><g id="sector">${sector}</g></defs>` +
  repeat(5, i => `<use href="#sector" transform="rotate(${i * 72})"/>`) + '</g>' +
  disk(0, 0, 11, red) + disk(0, 0, 5, paper) + '</g>');

const notebook = print('#d2b5d5', disk(241, 166, 128, red) +
  `<g transform="rotate(-14 250 170)">` + path('M126 63H379V287H126Z') +
  mirror(path('M250 62Q215 41 129 48V263Q221 254 250 276Z', paper) +
    repeat(12, i => line(`M146 ${71 + i * 15}q56 -3 85 8`, ink, i < 2 ? 3 : 1))) +
  line('M250 62V277', ink, 2) + path('M273 116h80v72h-80Z', gold) + disk(329, 138, 11, red) +
  path('M273 161l20 -20l23 18l8 -6l29 19v16h-80Z') + path('M218 61h15v239l-8 -9l-7 9Z', red) + '</g>');

const counter = print(gold, path('M94 105h332v169H94Z', hatch) + path('M78 86h344v170H78Z') +
  repeat(3, i => `<rect x="${94 + 106 * i}" y="102" width="100" height="137" rx="8" fill="${i === 2 ? red : paper}"/>`) +
  line('M145 133q-22 0 -22 37t22 37t22 -37t-22 -37M263 214v-84l-34 23M330 152q3 -22 23 -22q20 0 20 22q0 14 -22 29l-21 25h50', ink, 15) +
  line('M90 169H414', ink, 3) + line('M90 172H414', paper, 1));

const validator = print(lake, repeat(4, i => `<g transform="translate(${i * 13} ${i * -11})">` +
  path('M130 94h175l35 35v157H130Z') + path('M133 97h170l34 34v152H133Z', paper) + '</g>') +
  repeat(6, i => line(`M188 ${101 + i * 23}h${i === 3 ? 77 : 151}`, ink, 2)) +
  disk(257, 170, 84, red) + disk(257, 170, 76, paper) + disk(257, 170, 72, red) +
  line('M207 169l37 37l60 -77', paper, 19));

const satellite = print('#8199bc', disk(334, 142, 103, paper) + disk(368, 127, 95, '#8199bc') +
  path('M0 326Q176 207 500 266V340H0Z') + `<g transform="rotate(-34 260 153)">` +
  path('M78 118h344v76H78Z') + repeat(12, i => line(`M${85 + 30 * i} 125v62`, lake, 2)) +
  line('M83 156H418', lake, 2) + disk(250, 157, 64, gold) + disk(250, 157, 45, red) + disk(250, 157, 28, hatch) +
  line('M250 154l35 -51', ink, 5) + disk(285, 103, 11, ink) + '</g>');

const digest = print('#ff9063', repeat(6, i => `<g transform="translate(250 170) rotate(${60 * i})">` +
  path('M0 0L0 -145L126 -72Z', [paper, gold, ink, lake, paper, red][i]) +
  repeat(7, j => line(`M0 ${-14 * j}l${126 - j * 12} ${-72 + 7 * j}`, i === 2 ? lake : ink, 1)) + '</g>') +
  disk(250, 170, 61, ink) + line('M220 158h65m-70 24h65m-36 -46l-11 69m35 -69l-11 69', paper, 8));

export const prints = { relay, transform, 'loop-notes-editor': notebook, 'loop-semantic-counter': counter,
  'loop-pure-validator': validator, 'loop-captp-relay-vat': satellite, 'loop-cloud-truth-sync': digest };

export function illustrationStyles(): string {
  return Object.keys(prints).map(id =>
    `.loop-market :is([data-loop-key="art:local:${id}"],[data-print="${id}"]){background-image:url("./print-${id}.svg")}`
  ).join('\n');
}

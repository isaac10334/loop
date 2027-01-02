/** Trusted host artwork. The catalog selects a preset, never markup, CSS or a URL. */
type Gear = 'solar' | 'lunar' | null;

function svg<K extends keyof SVGElementTagNameMap>(doc: Document, tag: K, attributes: Record<string, string | number>) {
  const node = doc.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
}

// Both wheels use the sign's original 18 teeth, 132-unit spacing and 10° offset.
const teeth = Array.from({ length: 18 }, (_, i) =>
  [[-6, 59], [-3, 71], [3, 71], [6, 59]].map(([offset, radius]) => {
    const angle = (i * 20 + offset) * Math.PI / 180;
    return `${(Math.cos(angle) * radius).toFixed(2)},${(Math.sin(angle) * radius).toFixed(2)}`;
  }).join(' '),
).join(' ');

function wheel(doc: Document, gear: Gear, x: number, y: number, angle = 0) {
  const face = svg(doc, 'g', { transform: `translate(${x} ${y}) rotate(${angle})`, class: 'loop-wheel' });
  if (gear) face.dataset.variant = gear;
  const [rim, enamel, metal] = gear === 'solar' ? ['#863912', '#542212', '#ffcc68']
    : gear === 'lunar' ? ['#3e4282', '#191e49', '#bbcfff'] : ['#182634', '#101923', '#8acbfa'];
  const circle = (r: number, fill: string, stroke = 'none') => svg(doc, 'circle', { r, fill, stroke });
  face.append(
    svg(doc, 'polygon', { points: teeth, fill: rim, stroke: metal, 'stroke-width': 2, 'stroke-linejoin': 'round' }),
    circle(53, enamel, metal),
  );
  if (gear === 'solar') {
    for (let i = 0; i < 12; i++) {
      face.append(svg(doc, 'path', {
        d: 'M-5 -24 Q-1 -32 0 -48 Q3 -30 6 -24 L0 -21Z', fill: i % 2 ? '#f98938' : metal,
        transform: `rotate(${i * 30})`,
      }));
    }
  } else if (gear === 'lunar') {
    face.append(svg(doc, 'path', {
      d: 'M-6 -45 A45 45 0 0 0 -6 45 C-38 22 -38 -22 -6 -45Z', fill: metal,
    }));
    for (const [x, y, scale] of [[23, -25, 1], [34, 8, .65], [13, 35, .56], [-2, -32, .42]]) {
      face.append(svg(doc, 'path', {
        d: 'M0 -13 Q1 -1 10 0 Q1 1 0 13 Q-1 1 -10 0 Q-1 -1 0 -13Z', fill: '#fff6de',
        transform: `translate(${x} ${y}) scale(${scale})`,
      }));
    }
  } else {
    for (let i = 0; i < 6; i++) {
      face.append(svg(doc, 'circle', { cx: 33, r: 5, fill: rim, stroke: metal, transform: `rotate(${i * 60})` }));
    }
  }
  face.append(circle(17, metal), circle(10, rim), circle(5, enamel, metal));
  return face;
}

/** Pass the host root or an isolated swatch container. No timers or listeners. */
export function applyAppearance(root: HTMLElement, theme: string | null, variant: string | null): void {
  const doc = root.ownerDocument;
  const gear: Gear = variant === 'solar' || variant === 'lunar' ? variant : null;
  if (theme === 'lagoon' || theme === 'orchid' || theme === 'resin') root.dataset.loopPalette = theme;
  else delete root.dataset.loopPalette;
  if (gear) root.dataset.loopGear = gear;
  else delete root.dataset.loopGear;

  root.querySelectorAll<HTMLElement>('[data-loop-preview]').forEach(slot => {
    if (slot.firstElementChild && slot.dataset.loopPreview === (gear ?? 'original')) return;
    slot.dataset.loopPreview = gear ?? 'original';
    const pair = svg(doc, 'svg', { viewBox: '0 0 282 150', 'aria-hidden': 'true', focusable: 'false' });
    pair.append(wheel(doc, gear, 75, 75), wheel(doc, gear, 207, 75, 10));
    slot.replaceChildren(pair);
  });

  // Keep the slider, pointer capture, live pose and original VectorCraft images.
  for (const [id, x] of [['drive-gear', 226], ['driven-gear', 358]] as const) {
    const rotor = root.querySelector<SVGGElement>(`#gear-drag-surface #${id}`);
    if (!rotor) continue;
    const current = rotor.querySelector<SVGGElement>('.loop-wheel');
    if (current?.dataset.variant === gear) continue;
    current?.remove();
    if (gear) rotor.insertBefore(wheel(doc, gear, x, 178), rotor.querySelector('.gear-index'));
  }
}

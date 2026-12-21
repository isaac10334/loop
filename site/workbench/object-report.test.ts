import { expect, test } from 'bun:test';
import { resolveObjectURL } from 'node:buffer';
import { objectPanel } from './object-panel.js';
import { openReport, reportLimit } from './object-report.js';

const from = 'sha256:' + '1'.repeat(64);
const to = 'sha256:' + '2'.repeat(64);
const comparison = {
  status: 'comparison', from, to, global: [], changes: { render: ['source', 'parent'] },
  affected: ['page', 'panel', 'render'], before_via: { page: 'panel', panel: 'render' }, after_via: { page: 'render', panel: 'render' },
};
const git = { observed: 'a'.repeat(40), status: 'accepted', reason: 'target_head' };
const store = { observed: to, status: 'accepted', reason: 'receipt_and_head' };
const delivery = { plan: from, confirmed: true, git, stores: { fork: store } };
const read = (value: unknown) => openReport(new Blob([JSON.stringify(value)]));

const pin = (digit: string) => `sha256:${digit.repeat(64)}`;
const first = pin('3'), second = pin('4'), reader = pin('5');
const proposals = [{ object: 'view', id: first }, { object: 'view', id: second }, { object: 'page', id: reader }];
const good = { mask: 1, selection: pin('6'), generation: pin('7'), bytes: 10, affected: ['page', 'view'] };
const collision = { reason: 'collision', object: 'view', first, second };
const hazard = { reason: 'hazard', object: 'view', writer: first, reader };
const budget = { reason: 'budget', bytes: 11, limit: 10 };
const options = [
  { mask: 7, finding: collision }, { mask: 6, finding: { ...hazard, writer: second } },
  { mask: 5, finding: hazard }, { mask: 4, finding: budget }, { mask: 3, finding: collision },
  { ...good, mask: 2, selection: pin('8'), generation: pin('9') }, good,
];
const choices = { status: 'choices', base: from, set: to, limit: 10, proposals, options };

test('choices require complete, unique masks and strict bounded source-free records', async () => {
  for (const n of [1, 2, 3]) {
    expect((await read({ ...choices, proposals: proposals.slice(0, n), options: options.slice(1 - (1 << n)) })).kind).toBe('choices');
  }
  for (const bad of [
    { base: 'bad' }, { set: pin('A') }, { source: 'secret' }, { limit: -1 }, { limit: 2 ** 32 },
    { proposals: [] }, { proposals: [...proposals, { object: 'other', id: from }] },
    { proposals: [proposals[0], proposals[0], proposals[2]] },
    ...[{ object: 'a.b' }, { id: 'bad' }, { source: 'secret' }].map(p => ({ proposals: [{ ...proposals[0], ...p }, ...proposals.slice(1)] })),
    { options: options.slice(1) }, { options: [...options, good] },
  ]) await expect(read({ ...choices, ...bad })).rejects.toThrow();
  const replace = (mask: number, row: unknown) => read({ ...choices, options: options.map(o => o.mask === mask ? row : o) });
  for (const bad of [
    { mask: 0 }, { mask: 8 }, { mask: 1.5 }, { mask: 2 }, { selection: pin('8') }, { selection: 'bad' },
    { generation: from }, { generation: 'bad' }, { bytes: 11 }, { bytes: -1 }, { bytes: 0.5 }, { source: 'secret' },
    { affected: [] }, { affected: ['page'] }, { affected: ['view', 'view'] }, { affected: ['view', 'a.b'] },
    { affected: ['view', ...Array.from({ length: 256 }, (_, i) => `a${i}`)] }, { finding: budget },
  ]) await expect(replace(1, { ...good, ...bad })).rejects.toThrow();
  for (const finding of [
    { ...budget, bytes: 10 }, { ...budget, limit: 9 }, { ...budget, bytes: 2 ** 53 }, { ...budget, extra: 1 },
    { ...hazard, writer: second }, { ...hazard, reader: first }, { ...hazard, object: 'page' },
    { ...hazard, reason: 'unknown' }, { ...hazard, source: 'secret' }, collision,
  ]) await expect(replace(5, { mask: 5, finding })).rejects.toThrow();
  for (const finding of [{ ...collision, first: second }, { ...collision, second: reader }, { ...collision, object: 'page' }, budget]) {
    await expect(replace(3, { mask: 3, finding })).rejects.toThrow();
  }
  await expect(replace(3, { ...good, mask: 3, selection: pin('a') })).rejects.toThrow();
  const raw = JSON.stringify(choices).replace('"mask":7', '"mask":7.0000000000000001');
  await expect(openReport(new Blob([raw]))).rejects.toThrow();
});

// Exercise the actual panel handlers without a browser, global DOM or URL mocks.
test('choices follow proposal bits, retain only a labeled fallback and download current pins on demand', async () => {
  const links: ElementStub[] = [];
  class ElementStub {
    constructor(readonly tag: string) {}
    dataset = {};
    textContent = ''; type = ''; href = ''; download = '';
    checked = false; disabled = false;
    files: Blob[] = [];
    children: ElementStub[] = [];
    setAttribute() {}
    append(...items: ElementStub[]) { this.children.push(...items); }
    replaceChildren(...items: ElementStub[]) { this.children = items; }
    all(): ElementStub[] { return [this, ...this.children.flatMap(child => child.all())]; }
    text() { return this.all().map(el => el.textContent).join(' '); }
    onchange: () => void = () => {};
    onclick: () => void = () => {};
    addEventListener(event: string, callback: () => void) {
      if (event === 'change') this.onchange = callback;
      if (event === 'click') this.onclick = callback;
    }
    click() { if (this.tag === 'a') links.push(this); else this.onclick(); }
    toggle() { this.checked = !this.checked; this.onchange(); }
  }
  const doc = { createElement: (tag: string) => new ElementStub(tag) } as unknown as Document;
  const controller = new AbortController();
  const panel = objectPanel(doc, controller.signal) as unknown as ElementStub;
  const file = panel.all().find(el => el.type === 'file')!;
  file.files = [new Blob([JSON.stringify(choices)])];
  await file.onchange();
  const boxes = panel.all().filter(el => el.type === 'checkbox');
  expect(boxes).toHaveLength(3);
  boxes.forEach((box, i) => {
    const label = panel.all().find(el => el.tag === 'label' && el.children.includes(box))!;
    expect(label.text()).toContain(proposals[i]!.object);
    expect(label.text()).toContain(proposals[i]!.id);
    expect(box.checked).toBe(false);
  });
  const button = panel.all().find(el => el.textContent === 'Download choice')!;
  expect(button.disabled).toBe(true);
  expect(panel.text()).toContain('unverified');
  boxes[2]!.toggle();
  expect(panel.text()).toContain('11 bytes required, limit 10');
  expect(panel.text()).not.toContain('Last good');
  boxes[2]!.toggle(); boxes[0]!.toggle();
  expect(button.disabled).toBe(false);
  for (const text of [good.selection, good.generation, 'page, view', '10 / 10 bytes']) expect(panel.text()).toContain(text);
  boxes[1]!.toggle();
  expect(panel.text()).toContain('Collision');
  expect(panel.text()).toContain('Last good preview');
  expect(panel.text()).toContain(good.selection);
  expect(button.disabled).toBe(true);
  button.onclick();
  boxes[1]!.toggle(); boxes[2]!.toggle();
  expect(panel.text()).toContain(`${first} writes view, which ${reader} reads`);
  expect(button.disabled).toBe(true);
  boxes[0]!.toggle(); boxes[2]!.toggle();
  expect(panel.text()).not.toContain(good.selection);
  expect(button.disabled).toBe(true);
  boxes[1]!.toggle();
  expect(links).toHaveLength(0);
  expect(button.disabled).toBe(false);
  button.click();
  expect(links).toHaveLength(1);
  const link = links[0]!;
  expect(link.download).toBe('choice.json');
  const blob = resolveObjectURL(link.href)!;
  expect(blob.type.split(';')[0]).toBe('application/json');
  expect(JSON.parse(await blob.text())).toEqual({ format: 'loop-choice-v1', set: to, mask: 2, selection: pin('8'), generation: pin('9') });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(resolveObjectURL(link.href)).toBeUndefined();
  controller.abort();
  button.onclick();
  expect(links).toHaveLength(1);
  expect(panel.text()).not.toContain(first);
});

test('comparison keeps each route separate and accepts global and empty results', async () => {
  const report = await read(comparison);
  if (report.kind !== 'comparison') throw new Error('expected comparison');
  expect(report.before.get('page')).toBe('panel');
  expect(report.after.get('page')).toBe('render');
  const same = { ...comparison, to: from, affected: [], changes: {}, before_via: {}, after_via: {} };
  expect((await read(same)).kind).toBe('comparison');
  expect((await read({ ...same, to, global: ['policy'], affected: ['constructor', '__proto__'] })).kind).toBe('comparison');
});

test('unsupported, cyclic, dangling and contradictory comparisons do not render', async () => {
  for (const bad of [
    { to: from }, { from: 'current' }, { global: ['publish'] }, { affected: ['render'] },
    { affected: [...comparison.affected, 'page'] }, { source: '<img onerror=alert(1)>' },
    { changes: { render: ['source', 'removed'] } }, { changes: { render: ['added'] } },
    { after_via: { page: 'panel', panel: 'page' } }, { before_via: { page: 'panel' } },
    { after_via: { panel: 'missing' } }, { changes: {} },
  ]) await expect(read({ ...comparison, ...bad })).rejects.toThrow();
});

test('delivery status, reason, authority type and observed pin must agree', async () => {
  expect((await read(delivery)).kind).toBe('delivery');
  for (const row of [
    { status: 'unknown', reason: 'wrong_authority' },
    { status: 'rejected', reason: 'head_advanced', observed: from },
    { status: 'pending', reason: 'no_decision', observed: from },
  ]) {
    const plan = { ...delivery, stores: { second: row } };
    await expect(read(plan)).rejects.toThrow();
    expect((await read({ ...plan, confirmed: false })).kind).toBe('delivery');
  }
  for (const bad of [
    { confirmed: false }, { git: store }, { git: { ...git, observed: '0'.repeat(40) } },
    { stores: {} }, { stores: { fork: git } }, { stores: { fork: { ...store, status: 'unknown' } } },
    { stores: { fork: { ...store, reason: 'toString' } } }, { stores: { fork: { ...store, observed: undefined } } },
  ]) await expect(read({ ...delivery, ...bad })).rejects.toThrow();
});

test('reject duplicate and escaped keys, invalid UTF-8 and oversized files before display', async () => {
  const json = JSON.stringify(delivery);
  for (const raw of [
    json.replace('{', '{"confirmed":false,'), json.replace('"fork":{', '"fork":{"status":"unknown",'),
    json.replace('"plan"', '"\\u0070lan"'), new Uint8Array([0xff]), ' '.repeat(reportLimit) + json,
  ]) await expect(openReport(new Blob([raw]))).rejects.toThrow();
});

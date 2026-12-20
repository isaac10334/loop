// Node + PLAYWRIGHT_MODULE + installed Chrome. Pass a disposable output directory.
// Browser-generated mouse input, not physical input. A second rAF allows one paint opportunity;
// neither callback observes the compositor, scanout or an actual display.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch, rollPage } from './chrome.mjs';

const out = process.argv[2];
const browser = await launch(out);
const receipts = [];
const round = value => +value.toFixed(3);
function percentiles(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return Object.fromEntries([50, 95, 99].map(p => [`p${p}`, round(sorted[Math.ceil(sorted.length * p / 100) - 1])]));
}

// In-page counters surround the actual shell listener. The array probe belongs to the view
// only: it never changes the reducer input or the value serialized into IndexedDB.
async function setup(count) {
  const { mountRoll } = await import('/roll/index.js');
  const { initialRoll, applyRoll } = await import('/roll/domain.js');
  const { openDocument } = await import('/journal.js');
  const seed = initialRoll();
  const hidden = Array.from({ length: count - seed.notes.length }, (_, i) => ({
    id: `hidden${i}`, pitch: 60 + i % 8, start: 23 + i % 6 / 4, length: 0.25, velocity: 90,
  }));
  const reopen = () => openDocument('scale', { notes: [] }, applyRoll);
  const doc = await openDocument('scale', { notes: hidden.concat(seed.notes) }, applyRoll);
  let writes = 0, reads = 0;
  const transaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...args) {
    const tx = transaction.apply(this, args);
    if (tx.mode === 'readwrite') writes++;
    return tx;
  };
  const model = new Proxy(doc, { get(target, key) {
    if (key !== 'state') return target[key];
    return { notes: new Proxy(target.state.notes, { get(array, index) {
      if (typeof index === 'string' && /^\d+$/.test(index)) reads++;
      return array[index];
    } }) };
  } });
  const mount = () => mountRoll(document.querySelector('main'), { document: model });
  const start = performance.now();
  let view = mount();
  const target = document.querySelector('[data-user=A] [data-note=n1]');
  const box = target.getBoundingClientRect();
  const mountMs = performance.now() - start;
  const visible = [...document.querySelectorAll('.rr-scroll')].map(scroll => {
    const bounds = scroll.getBoundingClientRect();
    return [...scroll.querySelectorAll('[data-note]')].filter(button => {
      const r = button.getBoundingClientRect();
      return r.left < bounds.right && r.right > bounds.left;
    }).map(button => button.dataset.note).sort();
  });
  let run, began, released, acceptedMs;
  window.addEventListener('pointerup', () => { released = performance.now(); }, true);
  doc.subscribe(() => { acceptedMs = performance.now() - released; });
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.target.matches('.rr-ghost')) run.paints++;
      if (record.target.closest('aside')) run.inspector++;
      for (const node of record.addedNodes) if (node.matches?.('[data-note]')) run.mounts++;
    }
  });
  window.addEventListener('pointermove', () => { began = performance.now(); }, true);
  window.addEventListener('pointermove', e => {
    if (!run || !e.buttons) return;
    const point = { handler: performance.now() - began };
    run.samples.push(point);
    if (!e.isTrusted || !target.hasPointerCapture(e.pointerId) || document.activeElement !== target || !document.hasFocus()) run.lost++;
    requestAnimationFrame(time => {
      point.frame = time;
      point.toRaf = performance.now() - e.timeStamp;
      requestAnimationFrame(() => { point.afterFrame = performance.now() - e.timeStamp; });
    });
  });
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const state = async () => ({ head: doc.head, writes, pending: (await doc.pending()).length });
  globalThis.bench = {
    doc, state, acceptance: () => acceptedMs,
    async start() {
      const frames = [];
      for (let i = 0; i < 15; i++) frames.push(await frame());
      run = { samples: [], cadence: [], paints: 0, mounts: 0, inspector: 0, lost: 0, pressReads: reads };
      // Measure continuous rAF cadence, not gaps between Playwright commands.
      function tick(time) {
        if (!run) return;
        run.cadence.push(time);
        requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
      reads = 0;
      observer.observe(document.querySelector('.rr'), { childList: true, subtree: true });
      return frames.slice(1).map((time, i) => time - frames[i]);
    },
    async stop() {
      await frame(); await frame();
      observer.disconnect();
      const result = { ...run, moveReads: reads, beforeRelease: await state() };
      run = undefined;
      reads = 0;
      return result;
    },
    replace() { view.dispose(); view = mount(); },
    async verifyUndo() {
      view.dispose(); doc.dispose();
      const stored = await reopen();
      const note = () => stored.state.notes.find(n => n.id === 'n1');
      const accepted = { head: stored.head, count: stored.state.notes.length, start: note().start, velocity: note().velocity };
      await stored.undo('A', stored.head);
      const history = (await stored.pending()).map(change => change.fact);
      const undone = { head: stored.head, start: note().start, velocity: note().velocity };
      const again = await stored.undo('A', stored.head).catch(error => error.message);
      stored.dispose();
      return { accepted, history, undone, again };
    },
  };
  const mountReads = reads;
  reads = 0;
  return { mountMs, mountReads, mounted: document.querySelectorAll('[data-note]').length, visible,
    x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

async function trial(count, deviceScaleFactor) {
  const { page, errors, origin } = await rollPage(browser, deviceScaleFactor);
  await page.goto(origin);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
  const mounted = await page.evaluate(setup, count);
  assert.equal(mounted.mounted, 14);
  for (const ids of mounted.visible) assert.deepEqual(ids, ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7']);
  const { x, y } = mounted;
  const press = async () => { await page.mouse.move(x, y); await page.mouse.down(); };
  const idle = { head: 0, writes: 0, pending: 0 };
  const runs = [];
  for (const outcome of ['cancel', 'accept']) {
    await press();
    const period = percentiles(await page.evaluate(() => bench.start())).p50;
    const before = await metrics();
    for (let i = 0; i < 500; i++) await page.mouse.move(x + 44 + (i % 5) * 22, y);
    const { samples, cadence, ...work } = await page.evaluate(() => bench.stop());
    const after = await metrics();
    assert.equal(samples.length, 500);
    assert.equal(work.pressReads + work.moveReads + work.mounts + work.inspector + work.lost, 0);
    assert.ok(samples.every(sample => Number.isFinite(sample.afterFrame)));
    assert.ok(work.paints > 0 && work.paints < 500);
    assert.deepEqual(work.beforeRelease, idle);
    if (outcome === 'cancel') await page.keyboard.press('Escape');
    await page.mouse.up();
    if (outcome === 'accept') await page.waitForFunction(() => bench.doc.head === 1);
    const result = await page.evaluate(() => bench.state());
    assert.deepEqual(result, outcome === 'accept' ? { head: 1, writes: 1, pending: 1 } : idle);
    const trace = await page.textContent('[data-observed]');
    assert.match(trace, outcome === 'cancel' ? /500 samples · escape/ : /501 samples · release at head 0/);
    const acceptedMs = await page.evaluate(() => bench.acceptance());
    const missed = cadence.slice(1).reduce((sum, t, i) => sum + Math.max(0, Math.round((t - cadence[i]) / period) - 1), 0);
    const delta = key => round(after[key] - before[key]);
    const sampleFile = `${count}-${deviceScaleFactor}-${outcome}.json`;
    writeFileSync(join(out, sampleFile), JSON.stringify({ samples, cadence }));
    const afterFrame = percentiles(samples.map(p => p.afterFrame));
    runs.push({ outcome, sampleFile, samples: samples.length, period, frames: cadence.length, estimatedMissed: missed,
      sampleFrames: new Set(samples.map(sample => sample.frame)).size, acceptedMs,
      handler: percentiles(samples.map(p => p.handler)), toRaf: percentiles(samples.map(p => p.toRaf)),
      afterFrame, p95WithinTwoIntervals: afterFrame.p95 <= 2 * period, ...work,
      layouts: delta('LayoutCount'), layoutSeconds: delta('LayoutDuration'), heapUsedDelta: delta('JSHeapUsedSize'), result, trace });
  }
  // Simulate a host replacing the captured element, then replacing the entire mounted view.
  const capture = async () => {
    await page.mouse.move(x + 132, y);
    await page.mouse.down();
    await page.mouse.move(x + 176, y);
    assert.ok(await page.isVisible('[data-user=A] .rr-ghost'));
  };
  await capture();
  await page.locator('[data-user=A] [data-note=n1]').evaluate(el => el.replaceWith(el.cloneNode(true)));
  const replaced = await page.textContent('.rr-status');
  assert.match(replaced, /Cancelled · replaced/);
  await page.mouse.up();
  await page.evaluate(() => bench.replace());
  await capture();
  await page.evaluate(() => bench.replace());
  await page.mouse.up();
  const remounted = await page.evaluate(() => bench.state());
  assert.deepEqual(remounted, { head: 1, writes: 1, pending: 1 });
  await capture();
  await page.locator('[data-user=B] [data-note=n1]').press('Alt+ArrowUp');
  await page.waitForFunction(() => bench.doc.head === 2);
  await page.mouse.up();
  const stale = await page.textContent('.rr-status');
  assert.match(stale, /Stale n1 · base 1 draft .*head 2/);
  assert.deepEqual(await page.evaluate(() => bench.state()), { head: 2, writes: 2, pending: 2 });
  const undo = await page.evaluate(() => bench.verifyUndo());
  assert.deepEqual(undo.accepted, { head: 2, count, start: 6, velocity: 82 });
  assert.deepEqual(undo.undone, { head: 3, start: 3, velocity: 82 });
  assert.equal(undo.history[2].undoOf, 1);
  assert.equal(undo.again, 'E_NOTHING_TO_UNDO');
  assert.deepEqual(errors, []);
  await page.close();
  return { count, deviceScaleFactor, mounted, runs, replaced, remounted, stale, undo, errors };
}

try {
  for (const scale of [1, 1.5, 2]) for (const count of [1000, 100000]) {
    const receipt = await trial(count, scale);
    receipts.push(receipt);
    writeFileSync(join(out, 'scale.json'), JSON.stringify({ chrome: browser.version(), units: 'ms unless specified',
      input: 'Playwright mouse, emulated DPR, not physical', presentationProxy: 'event.timeStamp to second rAF',
      heapUsedDelta: 'net JS bytes including test probes, not allocations', receipts }, null, 2));
    console.log(count, scale, receipt.runs.map(run => [run.outcome, run.afterFrame]));
  }
} finally { await browser.close(); }

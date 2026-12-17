// Run with Node after building package roots. Bundle the local test page without a dev server.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { pathToFileURL, fileURLToPath } from 'node:url';
const source = fileURLToPath(new URL('./retained-page.ts', import.meta.url));
const content = execFileSync('bun', ['build', source, '--format=iife', '--target=browser'], { encoding: 'utf8' });
const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : { channel: 'chrome' }) });
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 720 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  await page.setContent(`<!doctype html><meta charset="utf-8"><title>Field notes</title>
    <style>
      body{margin:40px auto;width:700px;color:#132c36;background:#f7f6f2;font:16px system-ui}
      h1{font-size:32px;margin:12px 0}p{color:#465f65;margin:8px 0 24px}
      #notes{height:440px;overflow:auto;border:1px solid #b6c9c9;background:white;border-radius:8px}
      [role=listitem]{display:grid;grid-template-columns:6em 1fr 6em;align-items:center;border-bottom:1px solid #dee8e7;padding:0 12px}
      [role=listitem]:focus-within{background:#e5f5ed;outline:2px solid #237358;outline-offset:-2px}
      input{font:inherit;color:inherit;padding:4px 8px;border:1px solid transparent;background:transparent}
      input:focus{outline:2px solid #237358}span{font:14px monospace;color:#335958}span:last-child{text-align:right}
    </style><main><h1>Field notes</h1><p>10,000 records · Arrow keys to move · Tab to edit · Home or End to jump</p>
    <div id="panel"></div><div id="notes"></div></main>`);
  await page.addScriptTag({ content });
  assert.deepEqual(errors, []);
  const receipt = { browser: browser.version() };
  const evaluate = fn => page.evaluate(fn);
  const cdp = await page.context().newCDPSession(page);
  // Compare the event stream with a native input in this exact Chrome build.
  // Chrome 159 marks CDP's final compositionend untrusted even on a bare input.
  const observe = () => {
    globalThis.ime = [];
    for (const name of ['compositionstart', 'input', 'compositionend']) {
      document.activeElement.addEventListener(name, event => ime.push([event.type, event.isTrusted, event.data]));
    }
  };
  const compose = () => cdp.send('Input.imeSetComposition', { text: '東京', selectionStart: 2, selectionEnd: 2 });
  const finish = () => cdp.send('Input.insertText', { text: '東京都' });
  await evaluate(() => document.body.appendChild(document.createElement('input')).focus());
  await evaluate(observe);
  await compose();
  const preedit = await evaluate(() => ime);
  await finish();
  const native = await evaluate(() => { document.activeElement.remove(); return ime; });
  assert.deepEqual(native.map(e => e[0]), ['compositionstart', 'input', 'input', 'compositionend']);
  assert(native.slice(0, 3).every(e => e[1]));
  receipt.contracts = await evaluate(() => notesProof.contracts());
  for (const [name, setup] of [['fallback', () => notesProof.fallbackEdit()], ['shadow', () => notesProof.shadowEdit()]]) {
    const finishEdit = await page.evaluateHandle(setup);
    try {
      await page.keyboard.type('local draft');
      receipt[name] = await finishEdit.evaluate(done => done());
      assert.equal(receipt[name].draft, 'local draft');
      assert.deepEqual(receipt[name].selection, [1, 5, 'backward']);
    } finally { await finishEdit.dispose(); }
  }
  assert.deepEqual(receipt.shadow.keys, ['note-0', 'note-20', 'note-21']);
  await evaluate(() => notesProof.composeAndDisable());
  await compose();
  assert.equal(await evaluate(() => finishDisable()), 'recovered');
  receipt.initial = await evaluate(() => notesProof.bounds());
  await evaluate(() => notesProof.select());
  await page.keyboard.type('Draft');
  receipt.reorder = await evaluate(() => notesProof.reorder());
  const input = page.locator('[data-loop-key="edit-note-3"]');
  assert.equal(await input.inputValue(), 'Draft 4');
  await page.keyboard.press('Control+z');
  assert.equal(await input.inputValue(), 'Observation 4');
  await page.keyboard.press('End');
  await page.keyboard.press('Space');
  assert.equal(await input.inputValue(), 'Observation 4 ');
  await evaluate(observe);
  await compose();
  assert.equal(await evaluate(() => notesProof.pulse()), 'Observation 4 東京');
  assert.deepEqual(await evaluate(() => ime), preedit);
  await page.mouse.move(410, 335);
  await page.mouse.wheel(0, 2200);
  await page.waitForFunction(() => document.querySelector('[data-loop-key="note-50"]'));
  assert.equal(await evaluate(() => notesProof.retained()), true);
  receipt.scrolled = await evaluate(() => notesProof.bounds());
  assert.equal(receipt.scrolled.mounted, receipt.scrolled.max);
  await evaluate(() => { document.querySelector('#notes').style.height = '308px'; });
  await page.waitForFunction(() => notesProof.list.inspect().mounted === 14);
  receipt.resized = await evaluate(() => notesProof.bounds());
  assert.equal(receipt.resized.top, receipt.scrolled.top);
  assert.equal(await evaluate(() => notesProof.retained()), true);
  assert.deepEqual(await evaluate(() => ime), preedit);
  await finish();
  receipt.composition = await evaluate(() => ime);
  assert.deepEqual(receipt.composition, native);
  assert.equal(await input.inputValue(), 'Observation 4 東京都');
  const committed = await evaluate(async () => {
    const pending = notesProof.list.nextEvent();
    await notesProof.list.focus(9000);
    return Promise.race([pending, new Promise((_, reject) => setTimeout(() => reject(Error('Focus jump lost edit')), 1500))]);
  });
  assert.equal(committed.value, 'Observation 4 東京都');
  assert.equal(committed.key, 'edit-note-3');
  assert.equal(committed.type, 'change');
  await evaluate(() => notesProof.list.focus(55));
  const active = () => evaluate(() => document.activeElement.dataset.loopKey);
  // The earlier reorder moved note-3 to logical position 2, ahead of note-1.
  for (const [key, expected, position] of [['PageDown', 62, 63], ['ArrowUp', 61, 62], ['End', 9999, 10000], ['Home', 0, 1], ['ArrowDown', 3, 2], ['ArrowDown', 1, 3], ['End', 9999, 10000]]) {
    await page.keyboard.press(key);
    assert.equal(await active(), `note-${expected}`);
    assert.equal(await evaluate(() => document.activeElement.getAttribute('aria-posinset')), String(position));
  }
  await page.waitForFunction(() => !notesProof.list.inspect().pendingFrames);
  receipt.last = await evaluate(() => notesProof.bounds());
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  assert(nodes.some(n => n.role?.value === 'list' && n.name?.value === 'Field notes'));
  const rows = nodes.filter(n => n.role?.value === 'listitem');
  assert.equal(rows.length, receipt.last.mounted);
  assert(nodes.some(n => n.role?.value === 'textbox' && n.name?.value === 'Title 10000'));
  receipt.accessibleRows = rows.length;
  await page.keyboard.press('Tab');
  assert.equal(await active(), 'edit-note-9999');
  if (process.env.NOTES_SCREENSHOT) await page.screenshot({ path: process.env.NOTES_SCREENSHOT });
  await page.waitForFunction(() => !notesProof.list.inspect().pendingFrames);
  receipt.churn = await evaluate(() => notesProof.stress());
  receipt.closed = await evaluate(() => notesProof.teardown());
  assert.deepEqual(errors, []);
  console.log(JSON.stringify(receipt, null, 2));
} finally { await browser.close(); }

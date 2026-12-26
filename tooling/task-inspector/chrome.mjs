import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [url, work] = process.argv.slice(2);
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
const native = JSON.parse(await readFile(join(work, 'native.json'), 'utf8'));
const browser = await chromium.launch({channel:'chrome'});
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') console.error(message.text()); });
  await page.goto(url);
  const lines = [];
  const read = async i => {
    await page.waitForFunction(line => document.querySelector('#line').textContent === line, native.lines[i], {timeout:8000});
    lines.push(await page.locator('#line').innerText());
  };
  const click = name => page.getByRole('button',{name,exact:true}).click();
  await read(0);
  const sibling = await page.locator('#catalog').elementHandle();
  await click('ready'); await read(1);
  for (const name of ['wrong','stuck']) {
    await click(name);
    await page.waitForFunction(() => document.querySelector('#error').textContent, null, {timeout:8000});
    assert.match(await page.locator('#error').innerText(), name === 'wrong' ? /E_PANEL_WORLD/ : /timeout|deadline/i);
    await click('Refresh');
    await page.waitForFunction(() => !document.querySelector('#error').textContent);
    assert.equal(await page.locator('#line').innerText(),lines[1]);
  }
  async function replace(button) {
    const victims = page.workers();
    const stopped = victims.map(worker => worker.waitForEvent('close', {timeout:5000}));
    await click(button);
    await Promise.all(stopped);
  }
  await replace('requests'); await read(2);
  await replace('Rollback'); await read(3);
  assert.equal(await sibling.evaluate(el => el === document.querySelector('#catalog')), true);
  assert.equal(page.workers().length,1);
  const events = await page.locator('#events').textContent();
  for (const event of native.events.filter(e => !e.startsWith('refused'))) assert(events.includes(event),event);
  await page.screenshot({path:join(work,'inspector.png')});
  await replace('host');
  await page.waitForFunction(() => document.querySelector('#meta').textContent.includes('generation 5'));
  assert.equal(page.workers().length,0);
  assert.deepEqual(errors,[]);
  const receipt = {chrome:browser.version(),lines,events,workers:page.workers().length};
  await writeFile(join(work,'chrome.json'),JSON.stringify(receipt,null,2));
  console.log(receipt);
} finally { await browser.close(); }

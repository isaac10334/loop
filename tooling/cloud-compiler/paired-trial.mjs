/** Run from a clean layout store with a paired desktop worker. Input on stdin:
 * one private URL for a loopback workbench with paired access explicitly enabled. */
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {text} from 'node:stream/consumers';
import {writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const url=(await text(process.stdin)).trim();
if(!/^http:\/\/127\.0\.0\.1:\d+\/#\w{64}$/.test(url))throw Error('Private workbench URL required');
const browser=await chromium.launch({channel:'chrome',chromiumSandbox:true});
const out=process.argv[2],history=[],errors=[];
let submitted=0;
try {
  const page=await browser.newPage({viewport:{width:1420,height:1024}});
  page.setDefaultTimeout(18000);
  page.on('pageerror',e=>errors.push(e.name));
  page.on('request',r=>{if(r.method()==='POST'&&r.postDataJSON().action==='layout')submitted++;});
  const slot=page.locator('[data-panel=history]'),other=page.locator('[data-panel=source]');
  const cmd=key=>slot.locator(`[data-cmd=${key}]`);
  const idle=()=>slot.evaluate(el=>el.getAttribute('aria-busy')!=='true');
  const current=async(label)=>{
    await slot.locator('.live').filter({hasText:label}).waitFor();
    await page.waitForFunction(()=>!document.querySelector('[data-panel=history]').hasAttribute('aria-busy'));
    assert.equal(await slot.locator('.error').textContent(),'');
    assert.match(await other.locator('.live').textContent(),/Host default · 360px · generation 0/);
    history.push(await slot.locator('.live').textContent());
  };
  const begin=async()=>{
    await page.locator('#notice').filter({hasText:'Workspace ready'}).waitFor();
    await page.locator('#layout > summary').click();
  };
  const select=async(language,gain)=>{
    await slot.locator('.language').selectOption(language);
    await slot.locator('.gain').selectOption(String(gain));
    await slot.locator('.source').filter({hasText:`GAIN: ${language==='rust'?'f64':'number'} = ${gain}`}).waitFor();
  };
  async function compile(language,gain){
    await select(language,gain);assert.ok(await idle());
    await cmd('submit-paired').click();
    await slot.locator('.delivery').filter({hasText:/queued|running|succeeded/}).waitFor();
    const id=(await slot.locator('.delivery').textContent()).split(' · ')[1];
    assert.match(id,/^[a-f0-9]{32}$/);
    // A reload loses the draft UI but neither the operation nor its authority boundary.
    await page.reload();await page.locator('[data-page=cloud]').click();
    await page.locator('.wb-cloud .status').filter({hasText:`succeeded · ${id}`}).waitFor({timeout:55000});
    await page.locator('[data-page=checks]').click();await begin();await select(language,gain);
    await cmd('check-paired').click();
    await slot.locator('.delivery').filter({hasText:`succeeded · ${id}`}).waitFor();
    const digest=(await slot.locator('.delivery').textContent()).split(' · ')[2];
    assert.match(digest,/^[0-9a-f]{64}$/);
    await cmd('stage-paired').click();
    await slot.locator('.preview').filter({hasText:'Draft'}).or(slot.locator('.error:not(:empty)')).first().waitFor();
    assert.equal(await slot.locator('.error').textContent(),'');
    const preview=await slot.locator('.preview').innerText();
    assert.ok(preview.includes(`Draft ${language} ×${gain}`));
    assert.ok((await slot.locator('.pins').textContent()).includes(digest));
    history.push({id,digest,preview});
    await page.screenshot({path:join(out,language+'.png')});
    await cmd('activate').click();
  }
  await page.goto(url);await begin();await current('Host default');
  await compile('rust',1);await current('rust ×1 · 150px · generation 1');
  await cmd('plus').click();await current('rust ×1 · 160px');
  await compile('typescript',2);await current('typescript ×2 · 160px · generation 2');
  await cmd('plus').click();await current('typescript ×2 · 180px');
  await cmd('rollback').click();await slot.locator('.preview').filter({hasText:'Undo rust'}).waitFor();
  await cmd('activate').click();await current('rust ×1 · 180px · generation 3');
  await cmd('grant').click();await current('Revoked · 180px · generation 4');
  assert.ok(await cmd('plus').isDisabled());assert.ok(await cmd('submit-paired').isDisabled());
  await cmd('grant').click();await current('rust ×1 · 180px · generation 5');
  assert.equal(submitted,2);assert.deepEqual(errors,[]);
  await writeFile(join(out,'paired.json'),JSON.stringify({history,errors,submitted,version:browser.version()},null,2));
}finally{await browser.close();}

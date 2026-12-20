/** Installed Chrome, private server. Only a disposable provider store, never a user profile. */
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const out=process.argv[2];
const browser=await chromium.launch({channel:'chrome',chromiumSandbox:true});
const log=[],errors=[];
const context=await browser.newContext({viewport:{width:1380,height:1080}});
const page=await context.newPage();
const a=page.locator('[data-panel=history]'), b=page.locator('[data-panel=source]');
const cmd=(box,name)=>box.locator(`[data-cmd=${name}]`);
const live=async(box,text)=>{
  await box.locator('.live').filter({hasText:text}).waitFor({timeout:30000});
  log.push(await box.locator('.live').innerText());
};
async function begin() {
  await page.locator('#notice').filter({hasText:'Workspace ready'}).waitFor();
  await page.locator('#layout > summary').click();
}
async function compile(box,gain) {
  await box.locator('.gain').selectOption(String(gain));
  await box.locator('.source').filter({hasText:` = ${gain}`}).waitFor();
  await cmd(box,'compile').click();
  await box.locator('.preview').filter({hasText:'Draft'}).or(box.locator('.error:not(:empty)')).first().waitFor({timeout:650000});
  assert.equal(await box.locator('.error').innerText(),'');
  log.push(await box.locator('.preview').innerText());
}
async function height(name,value) {assert.equal(await page.locator('#'+name).evaluate(el=>el.getBoundingClientRect().height),value);}
page.on('pageerror',e=>errors.push(e.message));
try {
  await page.goto(process.env.WORKBENCH_URL);await begin();
  await live(a,'Host default');await live(b,'Host default');
  await compile(a,1);await cmd(a,'activate').click();await live(a,'rust ×1');
  await compile(b,1);await cmd(b,'activate').click();await live(b,'typescript ×1');
  await cmd(a,'plus').click();await live(a,'160px');await height('runs',160);
  await cmd(b,'plus').click();await live(b,'370px');await height('editor',370);
  await page.getByRole('button',{name:'Run checks',exact:true}).click();
  await page.locator('#notice').filter({hasText:'Checking frozen'}).waitFor();
  await compile(a,2);
  assert.match(log.at(-1),/170px → 180px/);
  await cmd(b,'plus').click();await live(b,'380px');
  await page.screenshot({path:join(out,'staged.png')});
  // Complete an older edit's real digest only after reopening the staged release.
  const reviewed=await a.locator('.source').textContent();
  await page.evaluate(()=>{
    const subtle=crypto.subtle, original=subtle.digest;
    subtle.digest=async function(...args) {
      subtle.digest=original;
      const result=await original.apply(this,args);
      await new Promise(resolve=>{window.resumeSource=resolve;});
      return result;
    };
  });
  await a.locator('.gain').selectOption('1');
  assert.ok(await cmd(a,'activate').isDisabled());
  await page.waitForFunction(()=>typeof window.resumeSource==='function');
  await cmd(a,'refresh').click();
  await a.locator('.preview').filter({hasText:'×2'}).waitFor();
  await page.evaluate(()=>{window.resumeSource();});
  assert.equal(await a.locator('.source').textContent(),reviewed);
  assert.equal(await a.locator('.gain').inputValue(),'2');
  assert.ok(await cmd(a,'activate').isEnabled());
  log.push('Older source completion ignored after Reopen');
  // Before commit: dropping every browser worker cannot change a saved extent.
  await page.reload();await begin();await live(a,'rust ×1 · 160px');await live(b,'380px');
  await a.locator('.preview').filter({hasText:'Draft'}).waitFor();
  assert.equal(await a.locator('.gain').inputValue(),'2');
  await cmd(a,'activate').click();await live(a,'rust ×2 · 160px · generation 2');
  await cmd(a,'plus').click();await live(a,'180px');await height('runs',180);
  await page.reload();await begin();await live(a,'rust ×2 · 180px');await live(b,'380px');
  await cmd(a,'rollback').click();await a.locator('.preview').filter({hasText:'Undo'}).waitFor();
  await cmd(a,'activate').click();await live(a,'rust ×1 · 180px · generation 3');
  await cmd(a,'minus').click();await live(a,'170px');await height('runs',170);
  // Deliberately block the download after staging. Revoke is not a queued Worker command.
  await page.evaluate(()=>{
    const fetch=window.fetch.bind(window);
    window.fetch=async (url,init)=>{
      const req=JSON.parse(init?.body??'{}');
      const response=await fetch(url,init);
      if(req.action==='download' && req.panel==='history') {
        await new Promise(resolve=>{window.resumePreview=()=>{window.fetch=fetch;resolve();};});
      }
      return response;
    };
  });
  await cmd(a,'rollback').click();
  await page.waitForFunction(()=>typeof window.resumePreview==='function');
  try {
    assert.equal(await a.getAttribute('aria-busy'),'true');
    await cmd(a,'grant').click();await live(a,'Revoked');assert.equal(await cmd(a,'plus').isDisabled(),true);
    await a.locator('.preview').filter({hasText:'orphan'}).waitFor();
  } finally {await page.evaluate(()=>window.resumePreview());}
  await page.locator('[data-panel=history]:not([aria-busy])').waitFor();
  assert.ok(await cmd(a,'activate').isDisabled());
  await cmd(b,'minus').click();await live(b,'370px');await height('editor',370);
  await cmd(a,'grant').click();await live(a,'generation 5');
  await page.locator('#diagnostic').filter({hasText:'Verified 2 fresh checks'}).waitFor({timeout:180000});
  const slider=page.locator('#height');
  await slider.focus();await slider.press('ArrowRight');await live(a,'180px');
  await cmd(a,'plus').click();await live(a,'190px');await height('runs',190);
  assert.equal(await slider.inputValue(),'190');
  await page.screenshot({path:join(out,'restored.png')});
  const pins=await page.locator('#layout .pins').allTextContents();
  assert.deepEqual(errors,[]);
  await writeFile(join(out,'layout.json'),JSON.stringify({log,version:browser.version(),errors,pins:pins.map(x=>JSON.parse(x)),diagnostic:await page.locator('#diagnostic').innerText()},null,2));
} catch(e){ console.error(log,errors,await page.locator('#layout .error').allTextContents());throw e; }
finally {await browser.close();}

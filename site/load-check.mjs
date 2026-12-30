/** Optional lab comparison. Use the same uncompressed loopback server for each build.
 * PLAYWRIGHT_MODULE, CHROME_PATH as for browser-check.mjs. Arguments: afterBase, [beforeBase], [runs].
 * No requests to public servers. Reports child document payloads separately from the top-frame CLS/LCP.
 */
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
const [after = 'http://127.0.0.1:3098/loop/', before, repeat = '3'] = process.argv.slice(2);
const runs = Number(repeat);
if (!Number.isSafeInteger(runs) || runs < 1 || runs > 10) throw Error('Choose 1–10 runs');
const speed = 500_000, latency = 100, cpu = 4;
const browser = await chromium.launch({executablePath:process.env.CHROME_PATH});
async function sample(base, width, path, control) {
  const url = new URL(path,base);
  if (!['localhost','127.0.0.1'].includes(url.hostname)) throw Error('Use a loopback origin');
  const context = await browser.newContext({viewport:{width,height:width < 600 ? 800 : 900},serviceWorkers:'block'});
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
    await cdp.send('Network.emulateNetworkConditions',{offline:false,latency,downloadThroughput:speed,uploadThroughput:speed});
    await cdp.send('Emulation.setCPUThrottlingRate',{rate:cpu});
    await page.addInitScript(() => {
      const result = window.metrics = {lcp:0, element:'', cls:0, worst:0};
      const listen = (type,fn) => new PerformanceObserver(list => list.getEntries().forEach(fn)).observe({type,buffered:true,durationThreshold:16});
      listen('largest-contentful-paint',e=>{result.lcp=e.startTime; result.element=e.element?.className || e.element?.tagName;});
      let start = -Infinity, last = 0, total = 0;
      listen('layout-shift',e=>{
        if(e.hadRecentInput) return;
        if(e.startTime-start>=5000 || e.startTime-last>=1000) { start=e.startTime; total=0; }
        last=e.startTime; total+=e.value; result.cls=Math.max(result.cls,total);
      });
      listen('event',e=>{if(e.interactionId) result.worst=Math.max(result.worst,e.duration);});
    });
    await page.goto(url.href,{waitUntil:'networkidle'});
    await page.locator(control).first().waitFor({state:'visible'});
    await page.evaluate(()=>document.fonts.ready);
    // Observe idle layout for a fixed quiet period, exclude resources fetched on interaction.
    await page.waitForTimeout(450);
    const payload = await page.evaluate(()=>[...performance.getEntriesByType('navigation'),...performance.getEntriesByType('resource')].map(r=>[new URL(r.name).pathname,r.encodedBodySize]));
    await page.locator(control).first().click();
    await page.waitForTimeout(950);
    if (control.includes('print')) {
      await page.locator('[data-loop-key=swap]').click();
      await page.waitForTimeout(1100);
    }
    const result = await page.evaluate(()=>window.metrics);
    if (!result.lcp) throw Error('No LCP entry');
    return {path,width,bytes:payload.reduce((n,r)=>n+r[1],0),...result,resources:payload.length};
  } finally { await context.close(); }
}
try {
  console.log(JSON.stringify({chrome:browser.version(),cpu,bytesPerSecond:speed,latency,runs,metric:'LCP ms, max CLS window, worst Event Timing ms (0 means no event >=16ms), initial top frame encoded bodies'}));
  for (let i=0;i<runs;i++) for (const width of [360,390,1440]) {
    for (const [build,base,path,control] of [
      ['before',before,'','#machine-step'],
      ['after',after,'','[data-loop-key=print]'],
      ['after',after,'marketplace/','button[data-loop-key="open:press"]'],
    ]) {
      if (base) console.log(JSON.stringify({run:i+1,build,...await sample(base,width,path,control)}));
    }
  }
} finally { await browser.close(); }

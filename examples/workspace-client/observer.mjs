// Only the browser performs resident requests. Node supplies an isolated page and observer token.
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [addr, generation, originPort, once, watch] = process.argv.slice(2);
const epoch = Number(generation), port = Number(originPort);
const { LOOP_OBSERVER_TOKEN: token, PLAYWRIGHT_MODULE, CHROME_EXECUTABLE } = process.env;
delete process.env.LOOP_WORKSPACE_TOKEN;
delete process.env.LOOP_OBSERVER_TOKEN;
if (!/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(addr) || Number(addr.split(':')[1]) > 65535 ||
    !Number.isSafeInteger(epoch) || epoch <= 0 || !Number.isInteger(port) || port < 1 || port > 65535 ||
    !/^[0-9a-f]{64}$/.test(token) || !once || !watch) throw Error('Invalid endpoint, observer capability or IDs');
const { chromium } = await import(PLAYWRIGHT_MODULE ? pathToFileURL(resolve(PLAYWRIGHT_MODULE)).href : 'playwright');
const origin = `http://127.0.0.1:${port}`, url = `http://${addr}/v1`;
const server = createServer((request, response) => {
  if (request.url !== '/' || request.headers.host !== `127.0.0.1:${port}`) return response.writeHead(404).end();
  response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; connect-src http://${addr}` });
  response.end('<!doctype html><title>Workspace observer</title>');
});
await new Promise((ready, fail) => server.once('error', fail).listen(port, '127.0.0.1', ready));
let browser;
try {
  browser = await chromium.launch(CHROME_EXECUTABLE ? { executablePath: CHROME_EXECUTABLE } : { channel: 'chrome' });
  const page = await browser.newPage();
  await page.goto(origin);
  const result = await page.evaluate(async ({ url, token, epoch, once, watch }) => {
    async function call(request, denied = false) {
      const response = await fetch(url, { method: 'POST', redirect: 'error', credentials: 'omit',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ epoch, ...request }), signal: AbortSignal.timeout(6000) });
      const body = await response.json();
      if (denied ? response.status !== 403 || body.error !== 'E_RESIDENT_DENIED' : response.status !== 200) {
        throw Error(`Unexpected response to ${request.op}: ${response.status}`);
      }
      return body;
    }
    const { jobs } = await call({ op: 'list' });
    const summaryOnly = summary => Object.keys(summary).sort().join() === 'epoch,id,status';
    if (!jobs.every(summaryOnly)) throw Error('Private fields in browser list');
    for (const [id, status] of [[once, 'completed'], [watch, 'running']]) {
      const { job } = await call({ op: 'observe', id });
      if (Object.keys(job).sort().join() !== 'progress,result,summary' || job.progress !== null ||
          job.result !== null || !summaryOnly(job.summary) || job.summary.id !== id ||
          job.summary.epoch !== epoch || job.summary.status !== status ||
          jobs.filter(j => j.id === id && j.status === status && j.epoch === epoch).length !== 1) {
        throw Error('Expected exactly one matching metadata-only job');
      }
    }
    const input = { profile: 'check', watch: true };
    await call({ op: 'plan', input }, true);
    await call({ op: 'execute', id: watch, input, approval: 'not-authorized' }, true);
    await call({ op: 'cancel', id: watch }, true);
    return { metadataOnly: true, denied: ['plan', 'execute', 'cancel'] };
  }, { url, token, epoch, once, watch });
  console.log(JSON.stringify({ chrome: browser.version(), ...result }));
} finally {
  server.close();
  await browser?.close();
}

// Node Playwright driver. No server or pre-existing browser profile is needed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { PLAYWRIGHT_MODULE, CHROME_EXECUTABLE } = process.env;
const { chromium } = await import(PLAYWRIGHT_MODULE ? pathToFileURL(PLAYWRIGHT_MODULE).href : 'playwright');
const { directory, ...prepared } = JSON.parse(readFileSync(0, 'utf8'));

async function exercise({ worker, workerHash, pin, queries }) {
  if (navigator.onLine || await fetch('/blocked').then(() => true, () => false)) {
    throw Error('Offline network denial failed');
  }
  const bytes = new TextEncoder().encode(worker);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2, '0')).join('');
  if ('sha256:' + hex !== workerHash) throw Error('Worker translation changed');
  const url = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));

  // One outstanding call per instance. An abort, timeout or trap invalidates
  // the entire worker, even when a queued reply races with termination.
  function open() {
    const target = new Worker(url, { type: 'module' });
    let closed = false, pending;
    function close(reason = Error('Preview disposed')) {
      if (closed) return;
      closed = true;
      target.terminate();
      pending?.reject(reason);
    }
    target.onerror = event => close(Error(event.message));
    target.onmessageerror = () => close(Error('Preview reply could not be decoded'));
    function receive(started, signal) {
      return new Promise((resolve, reject) => {
        pending = { reject };
        target.onmessage = ({ data }) => data.started ? started?.() : resolve(data);
        signal?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => close(Error('Preview timed out')), 15_000);
        pending.cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
        };
        function abort() { close(signal.reason); }
      }).finally(() => {
        pending.cleanup();
        pending = undefined;
      });
    }
    return {
      ready: receive(), close,
      async preview(query, started, signal) {
        if (closed) throw Error('Preview disposed');
        if (pending) throw Error('Preview busy');
        signal?.throwIfAborted();
        const response = receive(started, signal);
        target.postMessage({ pin, query });
        return (await response).reply;
      },
    };
  }

  try {
    const cancelled = open();
    try {
      if ((await cancelled.ready).ready !== pin) throw Error('Wrong worker pin');
      const controller = new AbortController();
      await cancelled.preview(queries[0], () => controller.abort(), controller.signal).then(
        () => { throw Error('Pending preview survived cancellation'); },
        error => { if (error.name !== 'AbortError') throw error; },
      );
      await cancelled.preview(queries[0]).then(
        () => { throw Error('Cancelled worker was reused'); },
        error => { if (error.message !== 'Preview disposed') throw error; },
      );
    } finally { cancelled.close(); }

    const fresh = open();
    try {
      if ((await fresh.ready).ready !== pin) throw Error('Wrong worker pin');
      const replies = [];
      for (const query of queries) replies.push(await fresh.preview(query));
      return replies;
    } finally { fresh.close(); }
  } finally { URL.revokeObjectURL(url); }
}

async function launch() {
  const profile = await mkdtemp(join(directory, 'preview-chrome-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      ...(CHROME_EXECUTABLE ? { executablePath: CHROME_EXECUTABLE } : { channel: 'chrome' }),
      headless: true, offline: true, serviceWorkers: 'block',
      args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
    });
    const origin = 'https://preview.invalid/';
    await context.route('**/*', route => route.request().url() === origin
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Preview</title>',
        headers: { 'Content-Security-Policy': "default-src 'none'; worker-src blob:; script-src 'wasm-unsafe-eval'" } })
      : route.abort());
    const page = await context.newPage();
    let opened = 0, stopped = 0;
    page.on('worker', worker => {
      opened++;
      worker.once('close', () => stopped++);
    });
    await page.goto(origin);
    const replies = await page.evaluate(exercise, prepared);
    assert.equal(opened, 2);
    await Promise.all(page.workers().map(worker => worker.waitForEvent('close', { timeout: 10_000 })));
    assert.equal(stopped, opened);
    assert.equal(page.workers().length, 0);
    assert.equal(replies[0]?.tag, 'planned');
    return replies;
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, maxRetries: 5, retryDelay: 200 });
  }
}

const first = await launch();
assert.deepEqual(await launch(), first, 'Offline Chrome restart changed the preview');
process.stdout.write(JSON.stringify(first));

// The site builder injects the finite list and a revision of the complete shell.
const prefix = 'loop-editor/' + self.registration.scope + '/';
const name = prefix + revision;
const shell = new URL('./', self.location).href;
const hashes = new Map(Object.entries(integrity).map(([file, hash]) => [new URL(file, shell).href, hash]));
const resources = [...hashes.keys()];
const pinned = url => new Request(url, { integrity: hashes.get(url), cache: 'reload' });

self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(name);
  try {
    await cache.addAll(resources.map(pinned));
  } catch (error) {
    await caches.delete(name);
    throw error;
  }
})()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) {
    if (key.startsWith(prefix) && key !== name) await caches.delete(key);
  }
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (request.mode === 'navigate' && url.searchParams.get('example') === 'code') {
    if (url.pathname.endsWith('/index.html')) url.pathname = url.pathname.slice(0, -10);
    url.search = '';
    url.hash = '';
  }
  if (!resources.includes(url.href)) return;
  event.respondWith((async () => {
    if (url.href !== shell && url.href.startsWith(shell)) {
      return (await (await caches.open(name)).match(url.href)) || fetch(pinned(url.href));
    }
    try { return await fetch(request); }
    catch { return (await (await caches.open(name)).match(url.href)) || Response.error(); }
  })());
});

// A registration can outlive its cache. Recheck each entry on explicit preparation.
self.addEventListener('message', event => {
  if (event.data !== 'prepare' || !event.ports[0]) return;
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(name);
      const keys = new Set((await cache.keys()).map(request => request.url));
      const missing = resources.filter(url => !keys.has(url));
      if (missing.length) await cache.addAll(missing.map(pinned));
      event.ports[0].postMessage(true);
    } catch { event.ports[0].postMessage(false); }
  })());
});

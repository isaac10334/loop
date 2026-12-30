// The trusted loopback server prepends integrity and version. Keep the previous
// shell until its last client closes. An incomplete install cannot replace it.
const prefix = 'loop-workbench-moonbit-shell-';
const cacheName = prefix + version;
const files = Object.entries(integrity).map(([path, hash]) => new Request(
  new URL(path, self.location.origin), { integrity: hash, credentials: 'omit', redirect: 'error' },
));

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(files)));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(names => Promise.all(names
    .filter(name => name.startsWith(prefix) && name !== cacheName)
    .map(name => caches.delete(name)))));
});
self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || request.headers.has('authorization')) return;
  const file = files.find(item => item.url === request.url);
  if (!file) return;
  event.respondWith(caches.open(cacheName).then(async cache =>
    await cache.match(file) ?? fetch(file)));
});

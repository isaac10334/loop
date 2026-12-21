// A public, kit-only snapshot. No storage credentials or management routes.
const kits = '/api/v1/featured-kits';
const marketplace = 'https://isaac10334.github.io';

export function reader(listing) {
  const selected = new Map(listing.kits.map(row => [`${kits}/${row.packageSha256}`, row]));
  return {
    async fetch(request, env) {
      const headers = new Headers({
        'cache-control': 'no-store', 'vary': 'Origin', 'x-content-type-options': 'nosniff',
      });
      const reject = (status = 404) => new Response(null, {status, headers});
      const origin = request.headers.get('origin');
      if (origin !== null) {
        if (origin !== marketplace) return reject();
        headers.set('access-control-allow-origin', marketplace);
      }
      if (request.method !== 'GET' || request.headers.has('cookie') ||
          request.headers.has('authorization') || request.headers.has('x-loop-admin-token') ||
          request.headers.has('range') || request.url.includes('?')) return reject();
      const path = new URL(request.url).pathname;
      if (path === '/api/v1/featured') return Response.json({schema: 1, entries: []}, {headers});
      if (path === kits) return Response.json(listing, {headers});
      const row = selected.get(path);
      if (!row) return reject();
      try {
        // Never forward client paths, headers or query parameters to the asset store.
        const asset = await env.ASSETS.fetch(new Request(`https://assets.invalid/${row.packageSha256}`));
        if (asset.status !== 200) return reject(503);
        const bytes = await asset.arrayBuffer();
        if (bytes.byteLength !== row.sizeBytes) return reject(503);
        const hash = await crypto.subtle.digest('SHA-256', bytes);
        const hex = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
        if (hex !== row.packageSha256) return reject(503);
        headers.set('content-type', 'application/octet-stream');
        return new Response(bytes, {headers});
      } catch {
        return reject(503);
      }
    },
  };
}

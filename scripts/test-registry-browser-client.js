// Bundled in memory by test-registry-browser.cjs. Run the actual Marketplace
// readers, including their request limits and nested file / Component hashes.
import { featured, openSnapshot, snapshotFile } from '../site/workbench/featured.ts';
import { kitCatalog } from '../site/workbench/kits.ts';
import { checkAlphaKit } from '../site/workbench/kit-panel.ts';

async function read(url, init) {
  if (init.method !== 'GET' || init.credentials !== 'omit' || init.redirect !== 'error' ||
      init.cache !== 'no-store' || init.referrerPolicy !== 'no-referrer' || init.headers) {
    throw new Error('Expected anonymous, uncached GET');
  }
  const response = await fetch(url, init);
  if (response.status !== 200 || response.headers.get('cache-control') !== 'no-store') {
    throw new Error('Expected HTTP 200 and no-store');
  }
  return response;
}

globalThis.review = async ({ origin, kits, entries }) => {
  const copies = [];
  const signal = new AbortController().signal;
  const catalog = await kitCatalog(origin, signal, read);
  const client = featured(origin, read);
  try {
    const rows = await client.list();
    if (catalog.kits.length !== kits.length || rows.length !== entries.length) throw new Error('Unexpected catalog size');
    for (const kit of catalog.kits) {
      const pin = kits.find(k => k.packageSha256 === kit.packageSha256);
      if (!pin || Object.keys(kit).some(key => kit[key] !== pin[key])) throw new Error('Kit pin mismatch');
      checkAlphaKit(origin, kit);
      await catalog.verify(kit, signal, pin.manifestSha256);
    }
    for (const row of rows) {
      const pin = entries.find(e => e.release_id === row.release_id);
      if (!pin || ['digest', 'source_sha256', 'target', 'license', 'revision'].some(key => row[key] !== pin[key])) {
        throw new Error('Featured pin mismatch');
      }
      const copy = snapshotFile(await client.detail(row), origin, new Date().toISOString());
      copies.push({ copy, id: row.release_id });
    }
    globalThis.checkOffline = async () => {
      for (const { copy, id } of copies) {
        const saved = await openSnapshot(copy);
        if (saved.origin !== origin || saved.detail.entry.release_id !== id) throw new Error('Offline copy mismatch');
      }
    };
  } finally { client.close(); }
};

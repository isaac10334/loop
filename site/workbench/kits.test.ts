import { expect, test } from 'bun:test';
import { kitCatalog } from './kits.js';
import { hash } from './registry.js';
import { alphaOrigin, checkAlphaKit } from './kit-panel.js';

test('the alpha checks independent manifest pins without restricting other registries', () => {
  const kit = {name:'kit-workshop', version:'1.0.0', contract:'filter:tones/palette@1.0.0',
    target:'x86_64-pc-windows-msvc', sizeBytes:265676, packageSha256:'487266a7ad4bc7335e39f2af7fbc767888d1ff53988416e9a34b06d46db78e08',
    manifestSha256:'a097c8c4eafe0c0859d1846e56f9784ff804e5985c9acbe328f97067aadeb5a7'};
  checkAlphaKit(alphaOrigin, kit);
  for (const change of [{version:'1.1.0'}, {name:'other'}, {target:'other'}, {contract:'other'}, {manifestSha256:'0'.repeat(64)}]) {
    expect(() => checkAlphaKit(alphaOrigin, {...kit,...change})).toThrow('No package was requested');
    checkAlphaKit('https://example.org', {...kit,...change});
  }
});

const bytes = (text: string) => new TextEncoder().encode(text).buffer;
const origin = 'https://example.org';
const ok = (body: string) => new Response(body, {headers:{'cache-control':'no-store'}});
async function fixture(content = 'test') {
  const labels = {name:'sample', version:'1.0.0', target:'portable', contract:'sample:demo/provider@1.0.0'};
  const pin = await hash(bytes('test'));
  const manifest = JSON.stringify({schema:1,...labels,providers:[{id:'source', kind:'cargo', files:{'src/lib.rs':pin}}]});
  const payload = JSON.stringify({schema:1,manifest:btoa(manifest),blobs:{[pin]:btoa(content)}});
  const entry = {...labels, packageSha256:await hash(bytes(payload)), manifestSha256:await hash(bytes(manifest)), sizeBytes:payload.length};
  return {entry, payload};
}
const signal = () => new AbortController().signal;

test('kit review sends only anonymous reads, verifies exact bytes and rejects stale choices', async () => {
  const {entry,payload} = await fixture();
  const session = new AbortController();
  const calls: string[] = [];
  const catalog = await kitCatalog(origin,session.signal,async (url,options) => {
    expect(options).toMatchObject({method:'GET',credentials:'omit',redirect:'error',cache:'no-store',referrerPolicy:'no-referrer'});
    calls.push(url);
    return ok(calls.length === 1 ? JSON.stringify({schema:1,kits:[entry]}) : payload);
  });
  const row = catalog.kits[0]!;
  await expect(catalog.verify({...row},signal())).rejects.toThrow();
  const result = await catalog.verify(row,signal());
  expect(result.bytes).toEqual(bytes(payload));
  expect(result.providers).toEqual(['source · cargo · 1 file']);
  session.abort();
  await expect(catalog.verify(row,signal())).rejects.toThrow();
  expect(calls).toEqual([origin+'/api/v1/featured-kits', origin+'/api/v1/featured-kits/'+entry.packageSha256]);
});

test('a recipient manifest pin blocks mismatches before fetching and never replaces byte verification', async () => {
  const {entry,payload} = await fixture();
  const calls: string[] = [];
  const catalog = await kitCatalog(origin,signal(),async url => {
    calls.push(url);
    return ok(url.endsWith('kits') ? JSON.stringify({schema:1,kits:[entry]}) : payload);
  });
  const row = catalog.kits[0]!;
  for (const invalid of [' ', entry.manifestSha256.slice(1), 'f'.repeat(65), 'z'.repeat(64)]) {
    await expect(catalog.verify(row,signal(),invalid)).rejects.toThrow('64 hexadecimal');
  }
  await expect(catalog.verify(row,signal(),entry.packageSha256)).rejects.toThrow('does not match');
  expect(calls).toEqual([origin+'/api/v1/featured-kits']);
  const result = await catalog.verify(row,signal(),entry.manifestSha256.toUpperCase());
  expect(result.bytes).toEqual(bytes(payload));
  expect(calls[1]).toBe(`${origin}/api/v1/featured-kits/${entry.packageSha256}`);

  const forged = {...entry,manifestSha256:'0'.repeat(64)};
  const other = await kitCatalog(origin,signal(),async url =>
    ok(url.endsWith('kits') ? JSON.stringify({schema:1,kits:[forged]}) : payload));
  await expect(other.verify(other.kits[0]!,signal(),forged.manifestSha256)).rejects.toThrow('Invalid kit response');
});

test('kit list and detail fail closed on duplication, oversize, withdrawal, metadata and nested content drift', async () => {
  const {entry,payload} = await fixture();
  const damaged = await fixture('bad');
  for (const entries of [[entry,entry],[{...entry,sizeBytes:2097153}],[{...entry,packageSha256:'../other'}]]) {
    await expect(kitCatalog(origin,signal(),async () => ok(JSON.stringify({schema:1,kits:entries})))).rejects.toThrow();
  }
  for (const [row,response] of [[entry,new Response('',{status:404})],[entry,new Response(payload)],
    [entry,ok(payload+' ')],[entry,ok(payload.slice(1))],[{...entry,target:'other'},ok(payload)],
    [{...entry,manifestSha256:'0'.repeat(64)},ok(payload)],[damaged.entry,ok(damaged.payload)]] as const) {
    const catalog = await kitCatalog(origin,signal(),async url => url.endsWith('kits') ? ok(JSON.stringify({schema:1,kits:[row]})) : response);
    await expect(catalog.verify(catalog.kits[0]!,signal())).rejects.toThrow();
  }
});

test('switching selection aborts review even when the response ignores cancellation', async () => {
  const {entry,payload} = await fixture();
  const selection = new AbortController();
  const catalog = await kitCatalog(origin,signal(),async url => {
    if (url.endsWith('kits')) return ok(JSON.stringify({schema:1,kits:[entry]}));
    selection.abort(); return ok(payload);
  });
  await expect(catalog.verify(catalog.kits[0]!,selection.signal)).rejects.toThrow();
});

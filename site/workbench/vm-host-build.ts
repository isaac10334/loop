// Explicit, private trial only. Never called by the Pages build.
// npm v86@0.5.553 provenance identifies the same upstream revision as the BIOS files.
import { dirname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { realpath, mkdir, writeFile, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const biosBase = 'https://raw.githubusercontent.com/copy/v86/d7a5364d4c760cd9f758a3b5fe6654180f3c1e80/bios/';
const hostFiles = {
  'package/build/libv86.mjs': '705621c6960a2380cb7f86d3cf18be661bc7f377b961b203acf61a246aeda922',
  'package/build/v86.wasm': '879a5039fde2798fc8c0709d77579e1fc73344ed42a95586098c99d2fd99a6dd',
  'seabios.bin': 'abbce549d75a0cfe9c2b920002c03a08ffa4de3a9cb76b8cd7704d29700b489b',
  'vgabios.bin': '0294200cc57bea6bcf6e5592394952561598205d726b70173c2d55c503fdaa30',
};
const guestFiles = {
  bzImage: '756724f7cf75bb271efe5714d1bd206f6f6a766cb9e1369c19db29a5a98bca98',
  initrd: '2373b658b87f87128ba46098a91ad67f2e5796cfe802eb2ad132701100b771e3',
};

async function checked(file: Blob, expected: string, name: string) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (new Bun.SHA256().update(bytes).digest('hex') !== expected) throw Error('VM asset mismatch: ' + name);
  return bytes;
}

async function fetchAsset(url: string) {
  const response = await fetch(url, { redirect: 'error', credentials: 'omit' });
  if (!response.ok) throw Error('Could not acquire ' + url);
  return response.blob();
}

async function privateRoot(path: string) {
  const expected = resolve(await realpath(tmpdir()), 'loop-code-vm');
  if (resolve(path) !== expected) throw Error('Use the private loop-code-vm temporary directory.');
  await mkdir(path, { recursive: true });
  if (await realpath(path) !== expected) throw Error('Refusing redirected VM directory.');
  return expected;
}

async function stage(path: string, bytes: Uint8Array) {
  const folder = dirname(path);
  await mkdir(folder, { recursive: true });
  if (await realpath(folder) !== folder) throw Error('Refusing redirected VM output.');
  const existing = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw Error('Refusing linked VM asset.');
  await writeFile(path, bytes);
}

async function acquire(path: string) {
  const root = await privateRoot(path);
  const tar = await checked(await fetchAsset('https://registry.npmjs.org/v86/-/v86-0.5.553.tgz'),
    '873fe6d6796e46b69533f49a0f494d92f204f554d16ecb5e08cd9c305b3e7655', 'v86@0.5.553');
  const archive = await new Bun.Archive(tar).files();
  for (const [name, expected] of Object.entries(hostFiles)) {
    const input = name.startsWith('package/') ? archive.get(name) : await fetchAsset(biosBase + name);
    if (!input) throw Error('Missing v86 asset ' + name);
    await stage(join(root, 'host', name), await checked(input, expected, name));
  }
}

// Return only relative names for the scoped, local offline cache.
export async function buildVm(root: string, privateDir: string) {
  const base = await privateRoot(privateDir);
  const dir = await realpath(root);
  const local = relative(base, dir);
  if (!local || isAbsolute(local) || local === '..' || local.startsWith('..' + sep))
    throw Error('The VM trial must stay under the private temporary directory.');
  const assets = new Map<string, Uint8Array>();
  for (const [part, files] of [['host', hostFiles], ['image', guestFiles]] as const) {
    for (const [name, expected] of Object.entries(files)) {
      const input = Bun.file(join(base, part, name));
      assets.set(name.split('/').at(-1)!, await checked(input, expected, name));
    }
  }
  assets.set('worker.js', await Bun.file(join(import.meta.dir, 'vm-host-worker.js')).bytes());
  const target = join(dir, 'playground/vm');
  for (const [name, bytes] of assets) await stage(join(target, name), bytes);
  return [...assets.keys()].map(name => 'playground/vm/' + name);
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) throw Error('Pass the private loop-code-vm temporary directory.');
  await acquire(path);
}

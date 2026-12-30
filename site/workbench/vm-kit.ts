// Opaque local file, no archive parser, executable manifest, paths or supplied imports.
// Order and sizes match vm-host-build.ts. Only the reviewed v86 module may load.
export const kitPin = '845ec8f4e2d02eb51d108a70aab331dd1bfaddb72c0c5438e599183f83bb477a';
export const kitSize = 12449564;

function store() {
  return caches.open('loop-vm-kit-v1');
}
const key = '/loop-playground-user-install/loop-i386.kit';

export async function verifyKit(file: Blob) {
  if (file.size !== kitSize) throw Error('Wrong kit size. Choose the current loop-i386.kit.');
  const bytes = await file.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(hash, byte => byte.toString(16).padStart(2,'0')).join('') !== kitPin)
    throw Error('Kit does not match the pinned build. Nothing loaded.');
  return bytes;
}

export async function installKit(file: File) {
  const verified = await verifyKit(file);
  await (await store()).put(key, new Response(verified));
}

export async function forgetKit() {
  await (await store()).delete(key);
}

export async function readKit() {
  const cached = await (await store()).match(key);
  if (cached) return verifyKit(await cached.blob());
  return undefined;
}

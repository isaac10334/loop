// Stage the verified static Playground in a fresh private directory. Pages never invokes this.
import { cp, mkdtemp, realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildOffline } from './editor-build';
import { buildVm } from './vm-host-build';

const base = resolve(await realpath(tmpdir()), 'loop-code-vm');
if (await realpath(base) !== base) throw Error('Refusing redirected trial directory.');
const root = await mkdtemp(join(base, 'trial-'));
const publication = resolve(import.meta.dir, '../../target/site');
await cp(publication, root, {recursive:true});
const assets = await buildVm(root, base);
const index = join(root, 'playground/index.html');
const shell = await Bun.file(index).text();
if (!shell.includes('class="calculator"')) throw Error('Build the current site first.');
await Bun.write(index, shell.replace('class="calculator"', 'class="calculator" data-vm'));
await buildOffline(root, assets.map(path => './' + path.slice('playground/'.length)));
console.log(root);

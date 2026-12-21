import { readFile } from 'node:fs/promises';
import { frame } from './host.mjs';

console.log(JSON.stringify(await frame(async name => WebAssembly.compile(await readFile(name)))));

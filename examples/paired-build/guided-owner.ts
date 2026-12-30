import { resolve } from 'node:path';
import { statSync } from 'node:fs';
import { controls } from './controls';
import { launch, options } from './guided';
import { execution } from './owner';
import { Builder } from './worker';

const { binary, network, test } = options();
const [, , , , relay, direct] = process.argv;
if (!relay || !direct || resolve(relay) === resolve(direct)) throw Error('Use separate owner journals');
const first = new Builder(relay);
const second = new Builder(direct);
const a = statSync(relay, { bigint: true });
const b = statSync(direct, { bigint: true });
if (a.dev === b.dev && a.ino === b.ino) {
  first.close();
  second.close();
  throw Error('Both routes point to the same journal.');
}
const app = controls(binary, network, { relay: execution(first), direct: execution(second) });
await launch(app, test);

import { resolve } from 'node:path';
import { controls } from './controls';
import { launch, options } from './guided';
import { execution } from './owner';
import { Builder } from './worker';

const { binary, network, test } = options();
const [, , , , relay, direct] = process.argv;
if (!relay || !direct || resolve(relay) === resolve(direct)) throw Error('Use separate owner journals');
const app = controls(binary, network, {
  relay: execution(new Builder(relay)),
  direct: execution(new Builder(direct)),
});
await launch(app, test);

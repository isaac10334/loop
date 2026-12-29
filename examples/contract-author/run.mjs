// Only the explicitly selected trusted sample may build consumers. The
// package resolver never imports this module or executes a bundled script.
import { readFileSync } from 'node:fs';
import { selectBinding } from '../../tooling/contract-release/selection.mjs';
import { exerciseClients } from './clients.mjs';

const { review, ...input } = JSON.parse(readFileSync(0, 'utf8'));
const result = await exerciseClients({ ...input,
  select: async (wanted, offered, adapter) => selectBinding(wanted, offered, adapter, review),
});
process.stdout.write(JSON.stringify(result));

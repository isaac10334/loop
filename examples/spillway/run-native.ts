import { readFileSync } from 'node:fs';
import { follow } from './native.js';
const [, , path, cli, project, mode, shot] = process.argv;
if (!path || !cli || !project || (mode && !['test', 'bank', 'quay', 'watch'].includes(mode)))
  throw new Error('usage: bun run-native.ts private-tickets cli project [bank|quay|watch|test] [screenshot]');
const ticket = JSON.parse(readFileSync(path, 'utf8'))[mode && mode !== 'test' ? mode : 'bank'];
if (!ticket) throw Error('Missing seat. Use a fresh invitation.');
const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
const timeout = setTimeout(() => controller.abort(), mode === 'test' ? 90_000 : 15 * 60_000);
try {
  const last = await follow(ticket, cli, project, controller.signal, {
    shot,
    control: (head) => (mode === 'test' && head.revision === 0 ? 64 : undefined),
    presented(data) {
      console.log(JSON.stringify({ type: 'presented', ...data }));
      if (mode === 'test' && data.revision >= 8) controller.abort();
    },
    committed(result) {
      console.log(JSON.stringify({ type: 'committed', ...result }));
    },
    submitting({ id, base }) {
      console.log(JSON.stringify({ type: 'submitting', id, base }));
    },
  });
  console.log(JSON.stringify({ type: 'closed', last }));
} finally {
  clearTimeout(timeout);
}

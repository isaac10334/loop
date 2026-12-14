import { Journal } from './journal';
const [db, phase, run, execute, cli, root] = Bun.argv.slice(2) as string[];
const j = new Journal(db);
if (phase === 'output') {
  const plan = j.view(run, execute).plan;
  const lease = j.lease(run, execute, 60_000); j.dispatch(lease, execute);
  const p = Bun.spawnSync([cli, 'task', 'run', 'inspect', '--root', root, '--json', '--expect', plan.digest], { stdout: 'pipe', stderr: 'pipe' });
  if (p.exitCode !== 0) throw Error(p.stderr.toString());
  j.output(lease, execute, JSON.parse(p.stdout.toString()));
  // Fault injection: terminate without ACK and without closing the connection.
  process.exit(73);
} else if (phase === 'ack') {
  j.promote(run, execute, 'ack-1'); j.close();
} else throw Error('invalid phase');

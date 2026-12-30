import { createInterface } from 'node:readline';
import { createManager, type View } from './manager';

function session(approve: (summary: string) => boolean) {
  const values = new Map<string, string>();
  return createManager({
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
  }, approve);
}

export function terminal(ask: (question: string) => string | null, print: (text: string) => void) {
  const manager = session(summary => ask(summary + '\nType APPROVE to allow this change:') === 'APPROVE');
  let view = manager.inspect();
  for (;;) {
    print([
      `Generation ${view.generation} · ${view.active} · ${manager.step()} px · ${view.phase}`,
      ...view.details, ...view.audit, view.message,
    ].join('\n'));
    const action = ask([...view.actions, 'quit'].join(' / '));
    if (action === null || action === 'quit') return;
    view = manager.run({ action, revision: view.revision });
  }
}

async function agent() {
  // The request stream never doubles as an owner confirmation channel.
  const manager = session(() => false);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    let request: unknown;
    try {
      request = JSON.parse(line);
    } catch {
      console.log(JSON.stringify({ error: 'Invalid JSON' }));
      continue;
    }
    const view: View = manager.run(request);
    console.log(JSON.stringify({ ...view, step: manager.step() }));
  }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length === 1 && args[0] === '--jsonl') await agent();
  else if (!args.length && process.stdin.isTTY && process.stdout.isTTY) terminal(prompt, console.log);
  else {
    console.error('Use an interactive terminal or pass --jsonl for agent requests.');
    process.exitCode = 2;
  }
}

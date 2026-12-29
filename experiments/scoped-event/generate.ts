import { join } from 'node:path';
import { createHash } from 'node:crypto';

// A closed projection. Admit exactly these two members, including nullability,
// union arms and default arguments. Any grammar change needs a mapping review.
const pin = '422db5a01a898f4fc20fa35ad2abd5a85e672ebe0fc27d0e339f6659d39323cc';
const errors = ['denied', 'unsupported-overload', 'busy', 'revoked', 'unsupported-no-dom'];
const deliveries = ['empty', 'click', 'revoked', 'disposed'];
const union = (values: string[]) => values.map(value => JSON.stringify(value)).join(' | ');

export function generate(input: string) {
  const source = input.replaceAll('\r\n', '\n');
  if (createHash('sha256').update(source).digest('hex') !== pin) {
    throw Error('Unreviewed EventTarget signature or overload');
  }
  const members = source.trim().split('\n').slice(1, -1).map(line => {
    const signature = line.trim();
    switch (signature) {
      case 'undefined addEventListener(DOMString type, EventListener? callback, optional (AddEventListenerOptions or boolean) options = {});':
        return { signature, wit: 'subscribe', rule: 'The host supplies a non-null listener. Only omitted options map to default.' };
      case 'undefined removeEventListener(DOMString type, EventListener? callback, optional (EventListenerOptions or boolean) options = {});':
        return { signature, wit: 'dispose', rule: 'The host removes the same callback on dispose or revocation.' };
      default: throw Error('Unmapped member ' + signature);
    }
  });
  const [add, remove] = members;
  if (members.length !== 2 || add?.wit !== 'subscribe' || remove?.wit !== 'dispose') {
    throw Error('Expected one listener pair');
  }
  const coverage = {
    source: 'https://dom.spec.whatwg.org/#interface-eventtarget', sha256: pin, mappings: members,
    handwritten: 'host.ts', browser: 'One trusted button click pending per host. Poll consumes it.',
    denied: ['other event or target', 'null callback', 'boolean capture', 'options dictionary', 'extra arguments'],
    native: 'unsupported-no-dom', errors, deliveries,
  };
  const banner = '// Generated from event.webidl (SHA-256 ' + pin + ')\n';
  return {
    'coverage.json': JSON.stringify(coverage, null, 2) + '\n',
    'events.wit': banner + `package example:scoped-event@0.1.0;

interface events {
  enum failure { ${errors.join(', ')} }
  enum delivery { ${deliveries.join(', ')} }
  resource subscription {
    poll: func() -> delivery;
    ${remove.wit}: func();
  }
  ${add.wit}: func(target: string, event: string, options: string) -> result<subscription, failure>;
}

world consumer {
  import events;
}
`,
    'binding.ts': banner + `export interface Subscription {
  poll(): ${union(deliveries)};
  ${remove.wit}(): void;
}
export interface Host {
  ${add.wit}(target: string, event: string, options: string): Subscription | ${union(errors)};
}
`,
    'coverage.md': `# EventTarget projection

Generated from [event.webidl](event.webidl) at SHA-256 \`${pin}\`.
See the [DOM source](${coverage.source}) and [handwritten adapter](host.ts).

${members.map(m => '- \`' + m.signature + '\` → \`' + m.wit + '\`. ' + m.rule).join('\n')}

${coverage.browser} Native returns \`${coverage.native}\`.
Excluded cases include ${coverage.denied.join(', ')}.
`,
  };
}

export const readSource = () => Bun.file(join(import.meta.dir, 'event.webidl')).text();
if (import.meta.main) {
  for (const [name, contents] of Object.entries(generate(await readSource()))) {
    await Bun.write(join(import.meta.dir, name), contents);
  }
}

import { createInterface } from 'node:readline';
import { mode, transport } from './iroh';
import { execution } from './owner';
import { review, splitCode } from './profile';
import { Builder } from './worker';

const [, , selected, binary, journal] = process.argv;
if (!journal || process.argv.length !== 5) throw Error('Expected route, paired_build binary and private journal');
const route = mode(selected);
const resource = execution(new Builder(journal));
const input = createInterface({ input: process.stdin });
console.error(review);
console.error('Confirm the laptop code, then enter relay CODE or direct CODE. Commands: status, revoke, retry, stop.');
let link: Awaited<ReturnType<typeof transport>> | undefined;
try {
  for await (const line of input) {
    if (line === 'stop') break;
    try {
      if (line === 'status') console.log(JSON.stringify(resource.status()));
      else if (line === 'retry') console.log(JSON.stringify(resource.retry()));
      else if (line === 'revoke') {
        console.log(JSON.stringify(resource.revoke()));
        await link?.close();
      } else {
        const match = /^(relay|direct) (\S+)$/.exec(line);
        if (!match || (route !== 'loopback' && route !== match[1])) throw Error('Wrong route');
        const { pin, ticket } = splitCode(match[2]);
        await link?.close();
        const current = link = await transport('owner', binary, route);
        const grant = await resource.pair(match[1] === 'relay' ? 'relay' : 'direct', pin);
        console.log(JSON.stringify({ pin: current.ticket + '|' + grant.pin }));
        current.serve(ticket, resource.receive).catch(async () => {
          console.error('Link ended. Use status and pair again to recover.');
          await current.close();
        });
      }
    } catch { console.error('Denied. Check the route, pins and job status.'); }
  }
} finally {
  input.close();
  await link?.close();
  await resource.close();
}

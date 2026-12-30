import { join } from 'node:path';
import { serveDesk, browserScript } from './desk';
import { promptDirect } from './direct';
import { mode, transport } from './iroh';
import { peer } from './peer';
import { splitCode } from './profile';

const [, , selected, client, binary] = process.argv;
const route = mode(selected);
if (!['browser', 'native'].includes(client) || (route === 'relay' && client !== 'browser') ||
    (route === 'direct' && client !== 'native')) throw Error('Wrong route');
const link = await transport('client', binary ?? join(import.meta.dir, 'paired_build.exe'), route);
try {
  if (client === 'native') {
    let remote = '';
    const local = await peer('direct', wire => link.exchange(wire, remote));
    await promptDirect({
      pin: link.ticket + '|' + local.pin,
      connect(code) {
        const { ticket, pin } = splitCode(code);
        remote = ticket;
        return local.connect(pin);
      },
    });
  } else {
    const script = binary ? await browserScript() : await Bun.file(join(import.meta.dir, 'browser.js')).text();
    const desk = serveDesk(script, link.exchange, link.ticket);
    console.log(JSON.stringify({ url: desk.url.href }));
    try { await link.done; } finally { await desk.stop(true); }
  }
} finally { await link.close(); }

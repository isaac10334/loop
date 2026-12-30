import { createInterface } from 'node:readline';
import { peer } from './peer';
import { review } from './profile';

export function direct(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Expected local owner port');
  return peer('direct', async body => {
    const response = await fetch('http://127.0.0.1:' + port + '/rpc', {
      method: 'POST', body, headers: { 'Accept-Encoding': 'identity' }, decompress: false, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    const size = Number(response.headers.get('content-length'));
    if (!response.ok || response.headers.has('content-encoding') || !size || size > 65536) {
      await response.body?.cancel();
      throw Error('Direct request denied');
    }
    return response.text();
  });
}

export async function promptDirect(local: Pick<Awaited<ReturnType<typeof peer>>, 'connect' | 'pin'>) {
  console.log('Give the owner this command over a trusted channel: direct ' + local.pin);
  console.log(review);
  console.log('Enter approve OWNER_PIN to submit or inspect OWNER_PIN RUN_ID to recover.');
  const lines = createInterface({ input: process.stdin });
  try {
    for await (const line of lines) {
      const [action, pin, run, ...extra] = line.split(' ');
      if (extra.length || !(action === 'approve' && !run || action === 'inspect' && run)) {
        throw Error('Review required');
      }
      const session = await local.connect(pin);
      const id = run || await session.submit();
      console.log(JSON.stringify({ id }));
      for (let i = 0; i < 20; i++) {
        const receipt = await session.inspect(id);
        if (!['queued', 'running'].includes(receipt.status)) {
          console.log(JSON.stringify(receipt));
          break;
        }
        await Bun.sleep(100);
        if (i === 19) throw Error('Still pending. Inspect with a fresh pair.');
      }
      break;
    }
  } finally { lines.close(); }
}

if (import.meta.main) await promptDirect(await direct(Number(process.argv[2])));

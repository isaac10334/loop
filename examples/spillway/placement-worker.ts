// A private message port transfers one-use invitations to the benchmark only.
// No credentials in arguments, logs, or persistent files.
import { listen } from './server.js';

let running: Awaited<ReturnType<typeof listen>> | undefined;
self.onmessage = async ({ data }: MessageEvent<{ path: string } | null>) => {
  try {
    if (!data) {
      await running?.close();
      postMessage({ stopped: true });
      return;
    }
    if (running) throw Error('Already allocated');
    const owner = (running = await listen({ path: data.path, previous: 0 }));
    const tickets = {
      bank: await owner.invite('bank'),
      quay: await owner.invite('quay'),
      watch: await owner.invite('watch'),
    };
    postMessage({ tickets });
  } catch {
    postMessage({ failed: true });
  }
};

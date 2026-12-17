import { expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { runBrowserLive } from '../../crates/loop-cli/host-tools/browser-live';

// Control the interval without installing a DOM or replacing global fetch in other tests.
for (const polling of [false, true]) {
  test(`stopping readiness drains the browser without further polls (pending poll: ${polling})`, async () => {
    const ready = Promise.withResolvers<Response>();
    const state = Promise.withResolvers<Response>();
    const status = { textContent: '', setAttribute() {} };
    const calls: string[] = [];
    let poll: (() => void) | undefined;
    let disposed = 0;
    const run: typeof runBrowserLive = runInNewContext(`(${runBrowserLive.toString()})`, {
      crypto, AbortController,
      document: { createElement: () => status, body: { prepend() {} } },
      setInterval(callback: () => void) { poll = callback; return 1; },
      clearInterval() { poll = undefined; },
      async fetch(path: string) {
        const route = path.slice('/__loop/'.length);
        calls.push(route);
        if (route === 'client') return Response.json({ generation: 0 });
        if (route === 'ready') return ready.promise;
        if (route === 'state') return state.promise;
        if (route === 'disposed') return Response.json({});
        throw Error('Unexpected request: ' + path);
      },
    });
    await run(async () => ({ async activate() { return { async dispose() { disposed++; } }; } }));
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    await flush();
    const queued = poll!;
    if (polling) queued();
    ready.resolve(Response.json({ state: 'stopping' }));
    await flush();
    if (polling) {
      // A read started before the stop cannot promote a successor after it.
      expect(calls).not.toContain('disposed');
      state.resolve(Response.json({ state: 'awaiting-browser', generation: 1 }));
      await flush();
    }
    queued();
    await flush();
    expect(calls).toEqual(['client', 'ready', ...(polling ? ['state'] : []), 'disposed']);
    expect(disposed).toBe(1);
    expect(poll).toBeUndefined();
    expect(status.textContent).toBe('Browser cleanup acknowledged');
  });
}

import { expect, test } from 'bun:test';
import { model } from './model';
import { Sessions } from './session';

const signal = () => new AbortController().signal;
const collect = async (stream: AsyncIterable<unknown>) => { const events = []; for await (const event of stream) events.push(event); return events; };
async function withServer(handler: (request: Request) => Response | Promise<Response>, run: (origin: string) => Promise<void>) {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler });
  try { await run(`http://127.0.0.1:${server.port}`); } finally { server.stop(true); }
}
const chunks = (...parts: (string | Uint8Array)[]) => new Response(new ReadableStream({ start(controller) { for (const part of parts) controller.enqueue(typeof part === 'string' ? new TextEncoder().encode(part) : part); controller.close(); } }));

test('replay is deterministic and configuration is explicit', async () => {
  const replay = model();
  expect(await collect(replay.stream('one', signal()))).toEqual(await collect(replay.stream('different', signal())));
  expect(() => model('http://localhost:11434', 'x')).toThrow();
  expect(() => model('http://127.0.0.1:0', 'x')).toThrow();
  expect(() => model(undefined, 'x')).toThrow();
  const controller = new AbortController(); controller.abort();
  expect(await collect(replay.stream('x', controller.signal))).toEqual([]);
});

test('real adapter posts only the prompt and decodes split UTF-8 and NDJSON', async () => {
  let requests = 0;
  await withServer(async request => {
    requests++;
    expect(new URL(request.url).pathname).toBe('/api/chat'); expect(request.method).toBe('POST');
    expect(await request.json()).toEqual({model:'test-model',stream:true,messages:[{role:'user',content:'hello'}]});
    const bytes = new TextEncoder().encode('{"message":{"content":"hé"}}\n{"message":{"content":"llo"},"done":true,"eval_count":2}');
    const split = bytes.indexOf(0xc3) + 1;
    return chunks(bytes.slice(0, split), bytes.slice(split, split + 4), bytes.slice(split + 4));
  }, async origin => {
    expect(await collect(model(origin, 'test-model').stream('hello', signal()))).toEqual([{type:'delta',text:'hé'},{type:'delta',text:'llo'},{type:'usage',text:'2 output tokens'}]);
    expect(requests).toBe(1);
  });
});

test('malformed, interrupted, provider errors and HTTP failures never fall back', async () => {
  for (const response of [() => chunks('{bad}\n'), () => chunks('{"message":{"content":42}}\n'), () => chunks('{"message":{"content":"partial"}}\n'), () => chunks('{"error":"private provider details"}\n'), () => new Response('no', {status:503})]) {
    await withServer(() => response(), async origin => {
      const events: unknown[] = [];
      await expect((async () => { for await (const event of model(origin,'x').stream('p',signal())) events.push(event); })()).rejects.toThrow();
      expect(events).not.toContainEqual({type:'delta',text:'Replay fixture. '});
    });
  }
});

test('hostile oversized output and excessive tiny frames are bounded', async () => {
  for (const payload of ['x'.repeat(512 * 1024 + 1), '{}\n'.repeat(4097)]) {
    await withServer(() => chunks(payload), async origin => {
      await expect(collect(model(origin,'x').stream('p',signal()))).rejects.toThrow('Local output limit reached');
    });
  }
});

test('tool calls are displayed inertly by sessions and never execute', async () => {
  let runs = 0, requests = 0;
  await withServer(() => { requests++; return chunks(JSON.stringify({message:{tool_calls:[{function:{name:'delete',arguments:{path:'everything'}}}]},done:true})+'\n'); }, async origin => {
    const adapter = model(origin,'x');
    const sessions = new Sessions({stream:adapter.stream,plan:async()=>({}),run:async()=>{runs++;}}, undefined);
    try {
      const thread = sessions.threads[0]!; sessions.submit(thread,'hello'); await sessions.join(thread);
      expect(thread.entries.some(e => e.kind === 'tool' && e.text.includes('not executed') && e.text.includes('delete'))).toBe(true);
      expect(runs).toBe(0); expect(requests).toBe(1);
    } finally { await sessions.dispose(); }
  });
});

test('abort interrupts an outstanding real stream and session join settles', async () => {
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  await withServer(() => new Response(new ReadableStream({start(controller) { controller.enqueue(new TextEncoder().encode('{"message":{"content":"first"}}\n')); ready(); }})), async origin => {
    const adapter = model(origin,'x');
    const sessions = new Sessions({stream:adapter.stream,plan:async()=>({}),run:async()=>({})}, undefined);
    try {
      const thread = sessions.threads[0]!; sessions.submit(thread,'hello'); await started;
      sessions.cancel(thread);
      await Promise.race([sessions.join(thread).catch(() => {}), Bun.sleep(2000).then(() => { throw Error('join timed out'); })]);
      expect(thread.status).toBe('interrupted');
      expect(thread.entries.some(e => e.kind === 'error')).toBe(false);
    } finally { await sessions.dispose(); }
  });
});

import type { Event } from './ports';

// Only the submitted message goes to an explicitly configured local Ollama.
// No discovery probes, pulling, tool execution, source upload or DSH access.
export function model(endpoint?: string, name?: string) {
  if (!endpoint && !name) return {
    provider: 'Deterministic replay',
    async *stream(_prompt: string, signal: AbortSignal): AsyncIterable<Event> {
      for (const text of ['Replay fixture. ', 'Ask “why did dev fail?” ', 'to inspect the selected workspace.']) {
        await Bun.sleep(100);
        if (signal.aborted) return;
        yield {type:'delta', text};
      }
    }
  };
  if (!endpoint || !name || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(endpoint)) throw Error('Set both LOOP_OLLAMA_ORIGIN=http://127.0.0.1:<port> and LOOP_OLLAMA_MODEL');
  return {
    provider: `Ollama · ${name} · ${endpoint}`,
    async *stream(prompt: string, signal: AbortSignal): AsyncIterable<Event> {
      const res = await fetch(endpoint+'/api/chat', {method:'POST',signal,redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:name,stream:true,messages:[{role:'user',content:prompt}]})});
      if (!res.ok || !res.body) throw Error(`Local provider returned ${res.status}`);
      let tail='', size=0;
      for await (const part of res.body.pipeThrough(new TextDecoderStream())) {
        if ((size+=part.length)>512*1024) throw Error('Local output limit reached');
        const lines=(tail+part).split('\n'); tail=lines.pop()!;
        for (const line of lines) {
          const turn=JSON.parse(line);
          if (turn.error) throw Error('Local inference failed');
          if (turn.message?.content) yield {type:'delta',text:turn.message.content};
          if (turn.done) { yield {type:'usage',text:`${turn.eval_count ?? '?'} output tokens`}; return; }
        }
      }
      throw Error('Local stream interrupted');
    }
  };
}

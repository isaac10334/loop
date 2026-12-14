import type { Event } from './ports';

const MAX_OUTPUT = 512 * 1024;
const MAX_EVENTS = 4096;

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
  if (!endpoint || !name || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(endpoint) || Number(endpoint.split(':').at(-1)) < 1 || Number(endpoint.split(':').at(-1)) > 65535) throw Error('Set both LOOP_OLLAMA_ORIGIN=http://127.0.0.1:<port> and LOOP_OLLAMA_MODEL');
  return {
    provider: `Ollama · ${name} · ${endpoint}`,
    async *stream(prompt: string, signal: AbortSignal): AsyncIterable<Event> {
      const res = await fetch(endpoint+'/api/chat', {method:'POST',signal,redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:name,stream:true,messages:[{role:'user',content:prompt}]})});
      if (!res.ok || !res.body) throw Error(`Local provider returned ${res.status}`);
      let tail='', size=0, events=0;
      const decoder = new TextDecoder();
      const parse = (line: string): Event[] => {
        if (++events > MAX_EVENTS) throw Error('Local output limit reached');
        let turn: any;
        try { turn = JSON.parse(line); } catch { throw Error('Malformed local stream'); }
        if (!turn || typeof turn !== 'object' || Array.isArray(turn) || (turn.done !== undefined && typeof turn.done !== 'boolean') || (turn.message !== undefined && (!turn.message || typeof turn.message !== 'object' || Array.isArray(turn.message))) || (turn.message?.content !== undefined && typeof turn.message.content !== 'string') || (turn.message?.tool_calls !== undefined && !Array.isArray(turn.message.tool_calls))) throw Error('Malformed local stream');
        if (turn.error) throw Error('Local inference failed');
        const result: Event[] = [];
        if (turn.message?.content) result.push({type:'delta',text:turn.message.content});
        // Tool calls are untrusted display data, never authority to execute anything.
        if (turn.message?.tool_calls?.length) result.push({type:'tool',text:JSON.stringify(turn.message.tool_calls)});
        if (turn.done) result.push({type:'usage',text:`${typeof turn.eval_count === 'number' && Number.isSafeInteger(turn.eval_count) && turn.eval_count >= 0 ? turn.eval_count : '?'} output tokens`});
        return result;
      };
      for await (const part of res.body) {
        if ((size+=part.byteLength)>MAX_OUTPUT) throw Error('Local output limit reached');
        tail += decoder.decode(part, {stream:true});
        const lines=tail.split('\n'); tail=lines.pop()!;
        for (const line of lines) {
          for (const event of parse(line)) { yield event; if (event.type === 'usage') return; }
        }
      }
      tail += decoder.decode();
      if (tail) for (const event of parse(tail)) { yield event; if (event.type === 'usage') return; }
      throw Error('Local stream interrupted');
    }
  };
}

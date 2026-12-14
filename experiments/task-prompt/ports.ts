// The browser has no shell, path selector, or arbitrary model endpoint.
export type Event = {type:'delta'|'tool'|'usage'|'error'|'cancel',text:string};
const config = JSON.parse(document.querySelector('meta[name=loop]')!.getAttribute('content')!);
export const workspace: string = config.workspace;
export const provider: string = config.provider;
async function request(route: string, body: unknown, signal: AbortSignal) {
  const res = await fetch('/'+route,{method:'POST',headers:{'Content-Type':'application/json','X-Loop-View':config.view},body:JSON.stringify(body),signal});
  if(!res.ok) throw Error(await res.text());
  return res;
}
export type Task = {id:string; provider:string; provenance:string; target:string; cost:string; requested:string[]; grants:string[]; unavailable:string|null};
export async function list(signal: AbortSignal): Promise<{tasks:Task[]}> { return (await request('list',{},signal)).json(); }
export async function plan(signal: AbortSignal, id = 'inspect') { return (await request('plan',{id},signal)).json(); }
export async function run(proposal: unknown,signal: AbortSignal) { return (await request('run',proposal,signal)).json(); }
export async function* stream(prompt:string, signal:AbortSignal): AsyncIterable<Event> {
  const response = await request('stream',{prompt},signal);
  let tail='';
  for await(const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    const lines = (tail+chunk).split('\n'); tail = lines.pop()!;
    for(const line of lines) yield JSON.parse(line);
  }
  if(tail) throw Error('Incomplete stream');
}

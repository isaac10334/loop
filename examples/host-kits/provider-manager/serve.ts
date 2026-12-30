import { join } from 'node:path';

const styles = `
  * { box-sizing: border-box }
  body { --accent: #106158; --tint: #e3f4ef; font: 16px/1.5 system-ui; color: #162e33;
    margin: 0; background: #f3f5f5; overflow-wrap: anywhere }
  body.history { --accent: #503988; --tint: #efeafd }
  main { max-width: 66rem; margin: auto; padding: 4vw; display: grid; gap: 1.5rem; align-items: start }
  @media (min-width: 820px) { main { grid-template-columns: 2fr 3fr } }
  section { background: white; border: 1px solid #d5dfdf; border-radius: 14px; padding: clamp(1rem,3vw,2rem); min-width: 0 }
  h1,h2 { margin: 0 0 1rem; font-size: 1.4rem }
  a { color: var(--accent); display: block; margin-top: 1.4rem }
  button { font: inherit; font-weight: 600; background: var(--accent); color: white; border: 0;
    border-radius: 7px; padding: .6rem 1rem; cursor: pointer }
  button:disabled { background: #dee4e6; color: #516166; cursor: default }
  :focus-visible { outline: 3px solid #ab4503; outline-offset: 3px }
  textarea,ol { display: block; margin: 0 0 1rem; padding: .8rem 1.7rem; width: 100%; height: 120px;
    border: 1px solid #b5c5c7; border-radius: 6px; overflow: auto }
  [data-layout=column] { display: grid; gap: .55rem }
  [data-layout=row] { display: flex; flex-wrap: wrap; gap: .5rem }
  [data-loop-key=active] { font-weight: 650 }
  [data-loop-key=phase] { justify-self: start; color: var(--accent); background: var(--tint);
    border-radius: 4px; padding: .2rem .6rem; text-transform: capitalize }
  [data-loop-key=details] { margin-top: .5rem; font-size: .94rem }
  [data-loop-key=message], output { display: block; color: var(--accent); font-weight: 550; margin: .5rem 0 }
  [data-loop-key=logTitle] { border-top: 1px solid #dee4e6; padding-top: 1rem; margin-top: 1rem; font-weight: 650 }
  [data-loop-key=audit] { font: .84rem/1.55 monospace; color: #405359 }
`;
function page(host: string, content: string, entry: string) {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Loop · ${host}</title><style>${styles}</style><body class="${host}">
    <main>${content}</main><script type="module" src="/${entry}"></script></body></html>`,
    { headers: { 'Content-Type': 'text/html' } });
}

const hosts = {
  editor: '<textarea aria-label="Source">export const step = 20;</textarea>',
  history: '<ol><li>Checks passed</li><li>Source saved</li><li>Draft created</li></ol>',
};
function application(host: keyof typeof hosts) {
  return page(host, `<section><h1>${host === 'editor' ? 'Source editor' : 'Run history'}</h1>
    ${hosts[host]}<button id="expand" disabled>Expand ${host}</button>
    <a href="/recover">Offline recovery</a></section>
    <section><h2>Layout provider</h2><div id="manager" aria-live="polite"></div></section>`, 'app.ts');
}

// Build separately and on demand so recovery still works if the manager cannot build.
async function script(entry: string) {
  const build = await Bun.build({ entrypoints: [join(import.meta.dir, entry)], target: 'browser' });
  if (!build.success) throw new AggregateError(build.logs);
  return new Response(build.outputs[0], { headers: { 'Content-Type': 'text/javascript' } });
}
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch({ url }) {
  switch (new URL(url).pathname) {
    case '/editor': return application('editor');
    case '/history': return application('history');
    case '/app.ts': return script('app.ts');
    case '/recovery-app.ts': return script('recovery-app.ts');
    case '/recover': return page('recovery', `<section><h1>Offline recovery</h1>
      <p>Reset the local layout provider in this tab. You will need to configure and authorize it again.</p>
      <button>Reset provider</button><output></output>
      <a href="/editor">Source editor</a><a href="/history">Run history</a></section>`, 'recovery-app.ts');
    default: return new Response(null, { status: 404 });
  }
} });
console.log(server.url.href);
if (Bun.argv.includes('--check')) {
  try {
    const child = Bun.spawn(['node', join(import.meta.dir, 'browser-check.mjs'), server.url.href],
      { stdout: 'inherit', stderr: 'inherit' });
    process.exitCode = await child.exited;
  } finally { server.stop(true); }
}

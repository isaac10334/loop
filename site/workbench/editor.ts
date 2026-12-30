import { forgetKit, installKit, kitPin, readKit } from './vm-kit';
import { Runner, examples, sampleTests, vectors, type Language } from './calculator';

const markup = `
  <div class="desk-head"><div><h2>One function, many languages</h2>
  <p>Turn a signed 32-bit integer into another. Try the same tests in each language.</p></div>
  <button data-install>Prepare offline tools</button></div>
  <p role="status" data-cache></p>
  <details class="kit-drawer">
    <summary>Install an offline x86 VM · WAT, Lua and GNU dc</summary>
    <p>Choose a 12.45 MB local kit to run a fresh Linux guest with 128 MiB RAM.
    The editor checks the exact file before saving it on this device and again before each run.
    Use Prepare offline tools to save the editor too.</p>
    <p><a href="https://github.com/isaac10334/loop/blob/main/site/README.md#local-browser-proof" rel="noreferrer">Build the pinned kit locally</a>
    from v86 0.5.553, Wanix Linux and Debian i386 tools. No uploads.</p>
    <p class="kit-pin">SHA-256 <code>${kitPin}</code></p>
    <div class="desk-bar"><label>Choose loop-i386.kit <input type="file" accept=".kit" data-kit></label>
      <button data-remove-kit>Forget VM kit</button></div>
    <p data-kit-status role="status"></p>
  </details>
  <div class="desk-grid">
    <div>
      <div class="desk-bar">
        <label>Language <select data-language>
          <option value="wat">WebAssembly text</option><option value="js">JavaScript</option>
          <option value="ts">TypeScript</option></select></label>
        <label hidden data-route>Build with <select><option value="direct">Direct browser</option><option value="vm">Linux · x86 VM</option></select></label>
        <button data-clear>New draft</button><button data-example-code>Load example</button>
        <button data-extra hidden>Load challenge</button>
        <button data-undo disabled>Undo replace</button>
      </div>
      <label class="filename" for="desk-source">main.wat</label>
      <textarea id="desk-source" spellcheck="false" autocapitalize="off" autocomplete="off" maxlength="16384"></textarea>
      <p data-guide></p>
    </div>
    <div>
      <label for="desk-tests">tests.txt · input → expected</label>
      <textarea id="desk-tests" spellcheck="false" maxlength="4096"></textarea>
      <div class="desk-bar"><button data-run>Build &amp; run</button><button data-stop disabled>Cancel</button>
        <small>Ctrl / ⌘ + Enter</small></div>
      <p role="status" data-status></p>
      <pre data-report hidden></pre>
      <div class="desk-bar" data-files></div>
    </div>
  </div>
  <details hidden data-details><summary>Disassembly and WIT binding</summary><pre></pre></details>
  <div class="desk-head"><span data-save>Drafts save in this browser</span><a href="./tool-notices.txt">Tool licenses and notices</a><button data-forget>Forget local draft</button></div>
  <details><summary>Where does my code run?</summary>
    <p>Run grants one local job up to five seconds on the direct route or one minute in a local VM. Cancel or edit to revoke it. Only numbers cross the function boundary.
    No file access, network, shell or uploads. This site has no paired Node or Cloud builder for this project.</p>
    <p>Download the project for source, tests and tool versions. For WAT, save the Component too.
    With Wasmtime installed, try <code>wasmtime run --invoke 'transform(4)' calculator.wasm</code>.</p>
  </details>`;

async function prepare() {
  if (!navigator.serviceWorker) throw Error('Use HTTPS or localhost to prepare offline tools.');
  const registration = await navigator.serviceWorker.register('./offline.js', { scope: './' });
  const worker = registration.installing ?? registration.waiting ?? registration.active;
  if (!worker) throw Error('No offline worker available.');
  if (worker.state !== 'activated') await new Promise<void>((resolve, reject) => {
    function check() {
      if (worker!.state === 'activated') resolve();
      else if (worker!.state === 'installed' && registration.active && registration.active !== worker) reject(Error('Close other Playground tabs and reopen to finish the update.'));
      else if (worker!.state === 'redundant') reject(Error('Could not cache every tool. Reconnect and retry.'));
    }
    worker.addEventListener('statechange', check);

    check();
  });
  await new Promise<void>((resolve, reject) => {
    const channel = new MessageChannel();
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      channel.port1.close();
      if (ok) resolve();
      else reject(Error('Could not cache every tool. Reconnect and retry.'));
    };
    const timer = setTimeout(() => finish(false), 30000);
    channel.port1.onmessage = event => finish(event.data === true);
    worker.postMessage('prepare', [channel.port2]);
  });
}

export function mountEditor(root: HTMLElement) {
  root.innerHTML = markup;
  const get = <T extends HTMLElement = HTMLElement>(key: string) => root.querySelector<T>(key)!;
  const language = get<HTMLSelectElement>('[data-language]');
  let vmAvailable = false;
  const pins = JSON.parse(decodeURIComponent(root.dataset.toolPins!));
  const route = get<HTMLSelectElement>('[data-route] select');
  const source = get<HTMLTextAreaElement>('#desk-source');
  const tests = get<HTMLTextAreaElement>('#desk-tests');
  const run = get<HTMLButtonElement>('[data-run]');
  const stop = get<HTMLButtonElement>('[data-stop]');
  const undo = get<HTMLButtonElement>('[data-undo]');
  const status = get('[data-status]');
  const save = get('[data-save]');
  const files = get('[data-files]');
  const details = get('[data-details]');
  const report = get('[data-report]');
  const runner = new Runner(Object.keys(pins));
  const urls: string[] = [];
  const storage = 'loop.playground.calculator.v1';
  let lang: Language = 'wat';
  let restore: Language | undefined;
  const drafts = { ...examples };
  tests.value = sampleTests;
  try {
    const saved = JSON.parse(localStorage.getItem(storage) ?? 'null');
    if (saved && Object.hasOwn(examples, saved.lang) && typeof saved.tests === 'string' && saved.tests.length <= 4096) {
      for (const key of Object.keys(examples) as Language[]) {
        if (typeof saved.drafts?.[key] === 'string' && saved.drafts[key].length <= 16384) drafts[key] = saved.drafts[key];
      }
      if (saved.lang === 'lua' || saved.lang === 'dc') restore = saved.lang;
      else lang = saved.lang;
      tests.value = saved.tests;
      save.textContent = 'Reopened local draft';
    }
  } catch { save.textContent = 'Local storage unavailable'; }
  function persist() {
    restore = undefined;
    drafts[lang] = source.value;
    try {
      localStorage.setItem(storage, JSON.stringify({ lang, drafts, tests: tests.value }));
      save.textContent = 'Saved in this browser';
    } catch { save.textContent = 'Save failed. Keep a copy before leaving.'; }
  }
  function reset(message: string) {
    if (!stop.disabled) runner.stop();
    stop.disabled = true;
    run.disabled = false;
    files.replaceChildren();
    urls.splice(0).forEach(url => URL.revokeObjectURL(url));
    report.hidden = details.hidden = true;
    status.textContent = message;
  }
  function load() {
    language.value = lang;
    get('[data-route]').hidden = !vmAvailable || lang !== 'wat';
    route.value = (lang === 'lua' || lang === 'dc') ? 'vm' : 'direct';
    source.value = drafts[lang];
    get('.filename').textContent = 'main.' + lang;
    get('[data-guide]').textContent = lang === 'wat'
      ? 'Export transform (i32 → i32). Run the core and assemble a typed Component. No imports, memory or startup code.'
      : lang === 'dc' ? 'Reverse Polish arithmetic. Each input starts on the stack. Try 2 * 1 + to double it and add one.'
      : lang === 'lua' ? 'Lua in a fresh Linux VM. Define transform(x) using integer arithmetic. Use loops, tables and math.abs, min, max, floor, ceil or sqrt.'
      : 'Arithmetic preview only. Use integer literals, local const, arithmetic, comparisons, ternaries and bitwise operators. No calls or globals.';
    run.textContent = lang === 'wat' ? 'Build & run' : 'Run preview';
    get('[data-extra]').hidden = !['js','ts','lua'].includes(lang);
    undo.disabled = true;
    reset('Ready for up to 64 tests.');
  }
  load();
  const picker = get<HTMLInputElement>('[data-kit]');
  const remove = get<HTMLButtonElement>('[data-remove-kit]');
  const kitStatus = get('[data-kit-status]');
  function available(active: boolean) {
    vmAvailable = active;
    if (active && !language.querySelector('option[value=lua]')) {
      language.add(new Option('Lua · x86 VM', 'lua'));
      language.add(new Option('GNU dc · x86 VM', 'dc'));
      if (restore && stop.disabled) { lang = restore; load(); }
    }
    restore = undefined;
    if (!active) {
      language.querySelectorAll('option[value=lua],option[value=dc]').forEach(option => option.remove());
      if (route.value === 'vm') { lang = 'wat'; load(); }
    }
    get('[data-route]').hidden = !active || lang !== 'wat';
    root.querySelector('summary')!.textContent = active
      ? 'x86 VM installed · WAT, Lua and GNU dc' : 'Install an offline x86 VM · WAT, Lua and GNU dc';
    kitStatus.textContent = active ? 'Verified. Select Lua, GNU dc or the VM route for WAT.' : 'No kit installed.';
  }
  async function updateKit(action: () => Promise<boolean>) {
    picker.disabled = remove.disabled = true;
    kitStatus.textContent = 'Checking local kit…';
    try { available(await action()); }
    catch (error) { kitStatus.textContent = String(error); }
    finally { picker.disabled = remove.disabled = false; }
  }
  if ('caches' in window) void updateKit(async () => Boolean(await readKit()));
  else kitStatus.textContent = 'Local VM storage needs HTTPS or localhost.';
  picker.onchange = () => {
    const file = picker.files?.[0];
    picker.value = '';
    if (file) void updateKit(async () => { await installKit(file); return true; });
  };
  remove.onclick = () => {
    reset('VM access revoked.');
    available(false);
    void updateKit(async () => { await forgetKit(); return false; });
  };
  route.onchange = () => reset('Route changed. Run to compare.');
  language.onchange = () => { lang = language.value as Language; load(); persist(); };
  source.oninput = tests.oninput = () => { reset('Edited. Run to check changes.'); persist(); };
  let previous = '';
  function replace(text: string) {
    previous = source.value;
    source.value = text;
    undo.disabled = false;
    reset('Draft replaced. Tests kept.');
    persist();
    source.focus();
  }
  get('[data-clear]').onclick = () => replace('');
  get('[data-example-code]').onclick = () => replace(examples[lang]);
  get('[data-extra]').onclick = () => {
    if (lang === 'js') replace(`function transform(x) {
  const low = x < 0 ? 0 : x;
  return low > 5 ? 5 : low;
}`);
    if (lang === 'ts') replace(`function transform(score: number): number {
  const passed: boolean = score >= 60;
  return passed ? (score >= 90 ? 3 : score >= 75 ? 2 : 1) : 0;
}`);
    if (lang === 'lua') replace(`function transform(x)
  local total = 0
  for n = 1, math.min(10, math.abs(x)) do
    total = total + n
  end
  return total
end`);
  };
  undo.onclick = () => { replace(previous); undo.disabled = true; };
  get('[data-forget]').onclick = () => {
    try {
      localStorage.removeItem(storage);
      save.textContent = 'Saved copy removed. Editing saves again.';
    } catch { save.textContent = 'Could not remove the saved copy.'; }
  };
  function download(name: string, data: string | Uint8Array) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([typeof data === 'string' ? data : new Uint8Array(data)]));
    urls.push(link.href);
    link.download = name;
    link.textContent = name;
    files.append(link);
  }
  stop.onclick = () => reset('Cancelled. Worker terminated.');
  run.onclick = () => {
    const vm = route.value === 'vm';
    restore = undefined;
    reset(vm ? 'Starting a fresh x86 VM…' : 'Running locally…');
    let cases;
    try { cases = vectors(tests.value); }
    catch (error) { status.textContent = String(error); return; }
    const start = performance.now();
    stop.disabled = false;
    run.disabled = true;
    runner.run({ vm, language: lang, source: source.value, inputs: cases.map(c => c.input) }, result => {
      stop.disabled = true;
      run.disabled = false;
      if (result instanceof Error) { status.textContent = result.message; return; }
      const elapsed = (performance.now() - start).toFixed(1);
      const passed = cases.filter((c, i) => c.expected === result.outputs[i]).length;
      report.textContent = cases.map(({input, expected}, i) =>
        `${input} → ${result.outputs[i]}  ${result.outputs[i] === expected ? '✓' : 'expected ' + expected}`).join('\n');
      report.hidden = false;
      const kind = result.component ? 'Core tested · Component assembled' : 'Preview only';
      status.textContent = `${passed}/${cases.length} passed · ${elapsed} ms · ${vm ? "x86 VM" : "Direct"} · ${kind}`;
      download('project.json', JSON.stringify({ format: 'loop-playground-v1', tool: result.tool,
        route: vm ? 'linux-i386' : 'direct', language: lang,
        pins: { ...Object.fromEntries(Object.entries(pins).filter(([name]) =>
          name.endsWith('/vm-host.js') ? vm : (lang === 'wat' ? name.endsWith('/assemble.js') : !vm && name.endsWith('/preview.js')))),
          'loop-i386.kit': vm ? kitPin : undefined },
        files: { ['main.' + lang]: source.value, 'tests.txt': tests.value, 'world.wit': result.contract },
        binding: 'transform', outputs: result.outputs }, null, 2));
      if (result.component && result.core) {
        download('calculator.wasm', result.component);
        download('core.wasm', result.core);
        details.hidden = false;
        details.querySelector('pre')!.textContent = result.contract + '\n\n' + result.listing;
      }
    });
  };
  root.onkeydown = event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); run.click(); }
    if (event.key === 'Escape') stop.click();
  };
  const install = get<HTMLButtonElement>('[data-install]');
  const cache = get('[data-cache]');
  install.onclick = async () => {
    install.disabled = true;
    cache.textContent = 'Saving the editor and tools…';
    try { await prepare(); cache.textContent = 'Offline tools ready. Bookmark this page.'; }
    catch (error) { cache.textContent = String(error); }
    finally { install.disabled = false; }
  };
  function suspend() {
    if (!stop.disabled) reset('Run cancelled while leaving the page.');
    runner.stop();
  }
  window.addEventListener('pagehide', suspend);
  return () => {
    window.removeEventListener('pagehide', suspend);
    runner.stop();
    reset('');
    root.replaceChildren();
  };
}

import { registry, RegistryError, type Release } from './registry.js';

// Browser-owned password and file controls. Never copy a token or file into
// a semantic frame, a draft, a URL, browser storage or a preview receipt.
export function connection(doc: Document, signal: AbortSignal, onChange: () => void) {
  const root = doc.createElement('div');
  root.className = 'registry-controls';
  root.innerHTML = `
    <div class="registry-fields">
      <label>Registry origin<input type="url" placeholder="http://127.0.0.1:8787" autocomplete="off"></label>
      <label>Scoped token (optional)<input type="password" autocomplete="off" spellcheck="false"></label>
    </div>
    <small>Use a trusted registry. A token stays in memory until disconnect. Leave it blank for public reads.</small>
    <fieldset hidden><legend>Write destination</legend>
      <div class="registry-fields">
        <label>Organization<input autocomplete="off"></label>
        <label>Project<input value="default" autocomplete="off"></label>
      </div>
      <details><summary>Publish a Wasm release</summary>
        <div class="registry-fields">
          <label>Name<input autocomplete="off"></label>
          <label>Version<input value="0.1.0"></label>
          <label>WIT world<input placeholder="invoke-v1"></label>
          <label>Requested capabilities (comma-separated)<input></label>
          <label>Wasm file (up to 1 MiB)<input type="file" accept=".wasm"></label>
        </div>
        <small>Publishing stores these bytes and metadata in the destination project. It does not execute them.</small>
        <button type="button">Publish to registry</button>
      </details>
    </fieldset>`;
  const fields = root.querySelector('fieldset')!;
  const [url, password, org, project, name, version, world, caps, file] = Array.from(root.querySelectorAll('input')) as [HTMLInputElement, HTMLInputElement, HTMLInputElement, HTMLInputElement, HTMLInputElement, HTMLInputElement, HTMLInputElement, HTMLInputElement, HTMLInputElement];
  const publish = root.querySelector('button')!;
  let client: ReturnType<typeof registry> | undefined;
  const clear = () => {
    client?.close();
    client = undefined;
    password.value = '';
    fields.hidden = true;
    fields.querySelector('details')!.open = false;
    file.value = org.value = name.value = world.value = caps.value = '';
    project.value = 'default';
    version.value = '0.1.0';
  };
  signal.addEventListener('abort', clear, { once: true });
  url.addEventListener('input', () => { clear(); onChange(); }, { signal });
  password.addEventListener('input', () => {
    if (client) {
      const next = password.value;
      clear();
      password.value = next;
      onChange();
    }
  }, { signal });
  return {
    root, publish, clear,
    connect() {
      client?.close();
      client = registry(url.value.trim(), password.value.trim());
      password.value = '';
      url.value = client.origin;
      return client;
    },
    get client() { return client; },
    setBusy(busy: boolean) {
      url.disabled = password.disabled = fields.disabled = busy;
      fields.hidden = !client?.authenticated;
    },
    target(): [string, string] {
      if (!org.value.trim() || !project.value.trim()) throw new RegistryError('Enter a destination organization and project.');
      return [org.value.trim(), project.value.trim()];
    },
    async publishFile(): Promise<Release> {
      const wasm = file.files?.[0];
      if (!client || !wasm || !name.value.trim() || !version.value.trim() || !world.value.trim()) {
        throw new RegistryError('Choose a Wasm file and complete the release fields.');
      }
      return client.publish(wasm, ...this.target(), name.value.trim(), version.value.trim(), world.value.trim(),
        [...new Set(caps.value.split(',').map(value => value.trim()).filter(Boolean))]);
    },
  };
}

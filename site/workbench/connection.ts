import { registry, RegistryError, validWorld, worldHint, type Release } from './registry.js';

// Trusted browser-owned URL, password and file controls. A name recalls an
// origin, never a credential, search, release, draft, grant or open connection.
export function connection(doc: Document, signal: AbortSignal, onChange: () => void) {
  const root = doc.createElement('details');
  root.className = 'market-registry';
  root.hidden = true;
  root.open = true;
  root.innerHTML = `
    <summary>Connection and publishing</summary>
    <div class="market-fields">
      <label hidden>Choose registry<select aria-label="Choose registry"><option value="">New registry</option></select></label>
      <label>Registry name<input maxlength="32" placeholder="My registry" autocomplete="off"></label>
      <label>Registry origin<input type="url" placeholder="http://127.0.0.1:8787" maxlength="512" autocomplete="off"></label>
      <label>Scoped token (optional)<input type="password" autocomplete="off" spellcheck="false"></label>
    </div>
    <small>Check the origin before connecting. Leave the token blank for public releases. Never use an admin secret. Switching sources clears the token. Names last until you leave this page.</small>
    <fieldset hidden><legend>Write destination</legend>
      <div class="market-fields">
        <label>Organization<input autocomplete="off"></label>
        <label>Project<input value="default" autocomplete="off"></label>
      </div>
      <details><summary>Publish a Wasm release</summary>
        <div class="market-fields">
          <label>Name<input autocomplete="off"></label>
          <label>Version<input value="0.1.0"></label>
          <label>WIT world<input placeholder="invoke-v1"></label>
          <label>Requested capabilities (comma-separated)<input></label>
          <label>Wasm file (up to 1 MiB)<input type="file" accept=".wasm"></label>
        </div>
        <small>Publish stores these bytes and metadata in the destination project. It does not run them.</small>
        <button type="button">Publish to registry</button>
      </details>
    </fieldset>`;
  const fields = root.querySelector('fieldset')!;
  const picker = root.querySelector('select')!;
  const [alias, url, password, org, project, name, version, world, caps, file] = Array.from(root.querySelectorAll('input')) as
    [HTMLInputElement, HTMLInputElement, HTMLInputElement, HTMLInputElement, HTMLInputElement,
      HTMLInputElement, HTMLInputElement, HTMLInputElement, HTMLInputElement, HTMLInputElement];
  const publish = root.querySelector('button')!;
  world.addEventListener('input', () => world.setCustomValidity(''), { signal });
  const saved = new Map<string, string>();
  let client: ReturnType<typeof registry> | undefined;
  const clear = () => {
    client?.close();
    client = undefined;
    root.open = true;
    password.value = '';
    fields.hidden = true;
    fields.querySelector('details')!.open = false;
    file.value = org.value = name.value = world.value = caps.value = '';
    project.value = 'default';
    version.value = '0.1.0';
  };
  signal.addEventListener('abort', clear, { once: true });
  picker.addEventListener('change', () => {
    clear();
    url.value = picker.value;
    alias.value = saved.get(picker.value) ?? '';
    onChange();
  }, { signal });
  for (const field of [url, alias]) field.addEventListener('input', () => {
    picker.value = '';
    clear();
    onChange();
  }, { signal });
  password.addEventListener('input', () => {
    if (client) {
      const next = password.value;
      clear();
      password.value = next;
      onChange();
    }
  }, { signal });
  function target(): [string, string] {
    if (!org.value.trim() || !project.value.trim()) throw new RegistryError('Enter a destination organization and project.');
    return [org.value.trim(), project.value.trim()];
  }
  return {
    root, publish, clear, target,
    checkWorld() {
      world.setCustomValidity(validWorld(world.value.trim()) ? '' : worldHint);
      return world.reportValidity();
    },
    connect() {
      client?.close();
      client = registry(url.value.trim(), password.value.trim());
      password.value = '';
      url.value = client.origin;
      return client;
    },
    remember() {
      if (!client) return;
      saved.set(client.origin, alias.value.trim());
      const option = Array.from(picker.options).find(o => o.value === client!.origin) ?? doc.createElement('option');
      option.value = client.origin;
      option.textContent = `${alias.value.trim() || 'My registry'} · ${client.origin}`;
      picker.append(option);
      picker.value = client.origin;
      picker.parentElement!.hidden = false;
    },
    get client() { return client; },
    setBusy(busy: boolean) {
      fields.disabled = busy;
      fields.hidden = !client?.authenticated;
    },
    hasDestination() {
      const missing = !org.value.trim() ? org : !project.value.trim() ? project : null;
      if (!missing) return true;
      root.open = true;
      missing.focus();
      return false;
    },
    async publishFile(): Promise<Release> {
      const wasm = file.files?.[0];
      if (!client || !wasm || !name.value.trim() || !version.value.trim() || !world.value.trim()) {
        throw new RegistryError('Choose a Wasm file and complete the release fields.');
      }
      return client.publish(wasm, ...target(), name.value.trim(), version.value.trim(), world.value.trim(),
        [...new Set(caps.value.split(',').map(value => value.trim()).filter(Boolean))]);
    },
  };
}

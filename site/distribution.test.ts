import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { distribution } from './distribution';

const { windows, npm, crates } = distribution;
const read = (path: string) => readFileSync(resolve(import.meta.dir, '..', path), 'utf8');
const installation = read('docs/public/installation.md');

test('installation identifies the exact release, its source, checksum and independent package versions', () => {
  expect(installation).toContain(`[Loop ${windows.tag}](${windows.release})`);
  for (const url of [windows.zip, windows.checksum, windows.installer, windows.source]) {
    expect(installation).toContain(`](${url})`);
  }
  expect(installation).toContain(`.\\install.ps1 -Version ${windows.version}`);
  for (const [packages, base] of [[npm, 'https://registry.npmjs.org'], [crates, 'https://crates.io/crates']] as const) {
    for (const [name, version] of Object.entries(packages)) {
      expect(installation).toContain(`| \`${name}\` | [${version}](${base}/${name}/${version}) |`);
    }
  }
  expect(installation).toContain('The crate named `loop-cli` is unrelated.');
  expect(installation).toContain('not the `authored-game` world');
});

test('the first PowerShell block works from an empty directory; review and portable routes stand alone', () => {
  const command = 'powershell -c "irm https://isaac10334.github.io/loop/install.ps1 | iex"';
  expect(windows.installCommand).toBe(command);
  for (const guide of [installation, read('README.md'), read('crates/loop-cli/WINDOWS.md')]) {
    expect(guide.match(/```powershell\r?\n([\s\S]*?)\r?\n```/i)?.[1]).toBe(command);
  }
  const [primary, options] = installation.split('### Save and review the installer');
  expect(primary).toMatch(/iex"[\s\S]+new terminal[\s\S]+loop doctor/);
  const [review, portable] = options!.split('### Portable ZIP');
  expect(review).toContain(`-Uri ${windows.installer} -OutFile .\\install.ps1`);
  expect(review).toMatch(/Invoke-WebRequest[\s\S]+notepad .*install.ps1[\s\S]+\.\\install.ps1 -Version/);
  expect(portable).toContain(windows.zip);
  expect(portable).toContain(windows.checksum);
  expect(portable).toMatch(/Get-FileHash[\s\S]+throw[\s\S]+Expand-Archive[\s\S]+\.\\loop-bin\\loop.exe --version/);
});

test('first-run instructions use shipped artifacts, not candidate or local build instructions', () => {
  for (const path of ['README.md', 'RELEASING.md', 'docs/public/quickstart.md', 'docs/public/cli.md']) {
    const guide = read(path);
    expect(guide).toContain(windows.tag);
    expect(guide).not.toContain(`${windows.tag} candidate`);
  }
  expect(installation).not.toContain('once published');
  expect(read('docs/public/quickstart.md')).not.toContain('target/debug/loop.exe');
  expect(read('docs/public/cli.md')).not.toContain('source preview');
  for (const guide of [installation, read('README.md')]) {
    expect(guide).toContain(`@loop-kit/host@${npm['@loop-kit/host']} @loop-kit/capabilities@${npm['@loop-kit/capabilities']}`);
  }
});

// Explicit, read-only network audit. Normal tests and site builds never require a registry.
if (process.env.LOOP_CHECK_PUBLIC_RELEASE === '1') {
  async function get(url: string) {
    const response = await fetch(url, { headers: { 'User-Agent': 'Loop-Docs (https://github.com/isaac10334/loop)' } });
    if (!response.ok) throw new Error(`${response.status} ${url}`);
    return response;
  }
  test('the actual Pages installer matches the reviewed source', async () => {
    const live = await (await get(windows.installer)).text();
    expect(live.replaceAll('\r\n','\n')).toBe(read('scripts/manage.ps1').replaceAll('\r\n','\n'));
  }, 15_000);
  test('public GitHub release, tag and archive checksum agree', async () => {
    const api = 'https://api.github.com/repos/isaac10334/loop';
    const latest = await (await get(`${api}/releases/latest`)).json();
    expect(latest.html_url).toBe(windows.release);
    const tag = await (await get(`${api}/commits/${windows.tag}`)).json();
    expect(tag.sha).toBe(windows.commit);
    expect(latest.assets).toContainEqual(expect.objectContaining({
      browser_download_url: windows.zip, digest: `sha256:${windows.sha256}`,
    }));
    expect((await (await get(windows.checksum)).text()).trim().split(/\s+/)).toEqual([windows.sha256, 'loop-windows-x64.zip']);
  }, 30_000);
  for (const [name, version] of Object.entries(npm)) {
    test(`public npm latest: ${name}`, async () => {
      const info = await (await get(`https://registry.npmjs.org/${name.replace('/', '%2f')}`)).json();
      expect(info['dist-tags'].latest).toBe(version);
      expect(info.versions[version].dist.integrity).toMatch(/^sha512-/);
    }, 15_000);
  }
  for (const [name, version] of Object.entries(crates)) {
    test(`public crates.io: ${name}`, async () => {
      const info = await (await get(`https://crates.io/api/v1/crates/${name}`)).json();
      expect(info.crate.max_stable_version).toBe(version);
      expect(info.versions).toContainEqual(expect.objectContaining({ num: version, yanked: false }));
    }, 15_000);
  }
}

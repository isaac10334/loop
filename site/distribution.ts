/** Public observations, not workspace versions. Recheck each channel before updating (RELEASING.md). */
const repository = 'https://github.com/isaac10334/loop';
const version = '0.3.0';
const tag = `v${version}`;
const installer = 'https://isaac10334.github.io/loop/install.ps1';
const zip = `${repository}/releases/download/${tag}/loop-windows-x64.zip`;

export const distribution = {
  checkedAt: '2026-12-21', // UTC
  windows: {
    version, tag,
    commit: '8ad4e2e96aad8bd7f1d2689f30d79170bb91f3cb',
    release: `${repository}/releases/tag/${tag}`,
    source: `${repository}/tree/${tag}`,
    zip,
    checksum: `${zip}.sha256`,
    sha256: '2b6fbebaabbb9dec2175b27f426f5ed77a6b8b2e0916d2cb807b7ba9c48b8a15',
    installer,
    installCommand: `powershell -c "irm ${installer} | iex"`,
  },
  npm: {
    '@loop-kit/capabilities': '0.1.3',
    '@loop-kit/host': '0.1.3',
    '@loop-kit/ui': '0.2.0',
    '@loop-kit/host-browser': '0.3.0',
    '@loop-kit/component-polyengine': '0.1.3',
  },
  crates: {
    'loop-host': '0.3.0',
    'loop-core': '0.2.0',
    'loop-captp': '0.1.1',
  },
} as const;

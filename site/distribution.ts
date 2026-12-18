/** Public observations, not workspace versions. Recheck each channel before updating (RELEASING.md). */
const repository = 'https://github.com/isaac10334/loop';
const version = '0.2.0';
const tag = `v${version}`;
const installer = 'https://isaac10334.github.io/loop/install.ps1';
const zip = `${repository}/releases/download/${tag}/loop-windows-x64.zip`;

export const distribution = {
  checkedAt: '2026-12-18', // UTC
  windows: {
    version, tag,
    commit: '9712687312c0b4d786d55f0f9d55bd3b13c831be',
    release: `${repository}/releases/tag/${tag}`,
    source: `${repository}/tree/${tag}`,
    zip,
    checksum: `${zip}.sha256`,
    sha256: '47bdc9bdbc3e69cb8424a073770a65cf87e383f6e3f5eec4ce319fa5a873584f',
    installer,
    installCommand: `powershell -c "irm ${installer} | iex"`,
  },
  npm: {
    '@loop-kit/capabilities': '0.1.2',
    '@loop-kit/host': '0.1.2',
    '@loop-kit/ui': '0.1.2',
    '@loop-kit/host-browser': '0.2.0',
    '@loop-kit/component-polyengine': '0.1.2',
  },
  crates: {
    'loop-host': '0.2.0',
    'loop-core': '0.1.1',
    'loop-captp': '0.1.1',
  },
} as const;

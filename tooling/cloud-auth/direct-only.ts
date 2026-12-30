// Bun resolves ambient proxies even for literal loopback. Refuse before dispatch;
// an empty fetch proxy setting does not reliably disable this behavior.
export function directOnly() {
  // Direct lookup also catches values assigned after Bun initialized process.env.
  if (['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'BUN_VERBOSE_FETCH'].some(key => process.env[key] || process.env[key.toLowerCase()])) {
    throw Error('Start the private desk without proxy or verbose fetch settings');
  }
}

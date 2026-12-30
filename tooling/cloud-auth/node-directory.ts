import type { Invitation } from './contracts';

export interface NodeListing {
  owner: number[];
  peer: number[];
  services: {
    key: { id: string; version: string };
    generation: number;
    expires_at: number; // Unix milliseconds
  }[];
}

/** One host-selected pair for one invited account. The host checks live consent
 * on each lookup. A listing neither authenticates a transport nor grants calls. */
export interface NodeDirectory {
  account: Invitation;
  lookup(): NodeListing | undefined;
}

function endpoint(bytes: number[]) {
  if (!Array.isArray(bytes) || bytes.length !== 32) throw Error('Invalid Node identity');
  return Array.from(bytes, byte => {
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw Error('Invalid Node identity');
    return byte;
  });
}

// Project only public metadata. Never serialize host state, addresses or handles.
function metadata(listing: NodeListing, now: number) {
  const owner = endpoint(listing.owner), peer = endpoint(listing.peer);
  if (owner.every((byte, i) => byte === peer[i]) ||
      !Array.isArray(listing.services) || listing.services.length > 2) throw Error('Invalid Node listing');
  const seen = new Set<string>();
  const services = Array.from(listing.services, ({ key: { id, version }, generation, expires_at }) => {
    if ((id !== 'loop:node/execution-profile' && id !== 'loop:node/clock') ||
        seen.has(id) || version !== '1.0.0' || !Number.isSafeInteger(generation) || generation < 1 ||
        !Number.isSafeInteger(expires_at)) throw Error('Invalid Node service');
    seen.add(id);
    return { key: { id, version }, generation, expires_at };
  }).filter(service => service.expires_at > now);
  return { owner, peer, services };
}

export function bindDirectory({ account, lookup }: NodeDirectory, grants: ReadonlySet<Invitation>) {
  // Pin the actual grant. Re-inviting even the same principal cannot restore discovery.
  const grant = [...grants].find(g => g.tenant === account.tenant && g.principal === account.principal &&
    g.issuer === account.issuer && g.subject === account.subject && g.organizationId === account.organizationId);
  if (!grant) throw Error('Node directory requires an invited account');
  return (invitation: Invitation, now: number) => {
    const listing = invitation === grant && grants.has(grant) && lookup();
    if (!listing) return new Response(null, { status: 403 });
    const view = metadata(listing, now);
    return view.services.length ? Response.json(view) : new Response(null, { status: 403 });
  };
}

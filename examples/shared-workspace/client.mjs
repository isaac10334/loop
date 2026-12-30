// Private state never enters a request. Only a named draft can be shared.
export function saveDraft(state, text, pin = state.pin) {
  const draft = { id: crypto.randomUUID(), pin, text };
  return { ...state, drafts: [...state.drafts, draft], selected: draft.id };
}

export function layout(state, name) {
  if (!['stack', 'split'].includes(name)) throw Error('Choose stack or split');
  return { ...state, layout: name };
}

export function connect(url, token) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(url) || !token) {
    throw Error('Use a trusted loopback URL and a session token');
  }
  const endpoint = new URL('/sync', url);
  async function send(body, previous) {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    const snapshot = await response.json();
    if (!response.ok) throw Error(snapshot.error || 'Sync failed');
    if (previous && (previous.session !== snapshot.session || previous.project !== snapshot.project ||
        previous.user !== snapshot.user)) {
      throw Error('Use a different local desk for this session, project or member');
    }
    return {
      ...snapshot, origin: endpoint.origin, drafts: previous?.drafts ?? [], selected: previous?.selected ?? '',
      layout: previous?.layout ?? 'split',
    };
  }

  return async (state, op, id) => {
    if (state && state.origin !== endpoint.origin) throw Error('Use a new local desk for another host');
    if (op === 'read' || op === 'presence') return send({ op }, state);
    if (!state) throw Error('Read the project first');
    if (op === 'share') {
      const draft = state.drafts.find(d => d.id === (id ?? state.selected));
      if (!draft) throw Error('Save and select a private draft first');
      // A fresh CLI invocation can supply a different session. Check before disclosure.
      await send({ op: 'read' }, state);
      return send({ op, id: draft.id, pin: draft.pin, text: draft.text }, state);
    }
    if (op === 'accept') {
      if (!state.owner || !state.variants.some(v => v.id === id)) {
        throw Error('Read and inspect the exact shared review as owner first');
      }
      return send({ op, id }, state);
    }
    throw Error('Unknown operation');
  };
}

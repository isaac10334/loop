/** Browser journal. The outbox is durable intent, never permission to run an effect. */
import { createDocument, type Apply, type Change, type LocalDocument } from './document.js';

type Options<C> = { authorize?: (actor: string, command: C) => boolean };
export interface StoredDocument<S, C> extends LocalDocument<S, C> {
  pending(): Promise<Change<C>[]>;
  acknowledge(head: number): Promise<void>;
}

/** Use one database per document; separate storage names for layout and profiles. */
export async function openDocument<S, C>(id: string, seed: S, apply: Apply<S, C>, options: Options<C> = {}): Promise<StoredDocument<S, C>> {
  if (!id.trim()) throw Error('E_DOCUMENT_ID');
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(`loop-workbench:v1:${id}`, 1);
    request.onupgradeneeded = () => {
      for (const store of ['current', 'events', 'outbox']) request.result.createObjectStore(store);
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  let writing: IDBTransaction | undefined;
  function close() {
    try { writing?.abort(); } catch { /* already committed */ }
    db.close();
  }
  db.onversionchange = close;
  function transact<T>(stores: string[], mode: IDBTransactionMode, work: (tx: IDBTransaction, fail: (reason: unknown) => void) => () => T) {
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(stores, mode, { durability: 'strict' });
      if (stores.includes('current') && mode === 'readwrite') writing = tx;
      let error: unknown;
      function finish() { if (writing === tx) writing = undefined; }
      tx.onabort = () => { finish(); reject(error ?? tx.error ?? Error('E_ABORTED')); };
      const fail = (reason: unknown) => { error = reason; tx.abort(); };
      try {
        const read = work(tx, fail);
        tx.oncomplete = () => { finish(); try { resolve(read()); } catch (e) { reject(e); } };
      } catch (e) { fail(e); }
    });
  }
  try {
    const { current, history } = await transact(['current','events'], 'readonly', tx => {
      const state = tx.objectStore('current').get(0);
      const events = tx.objectStore('events').getAll();
      return () => ({ current: state.result as {head:number; state:S} | undefined, history: events.result as Change<C>[] });
    });
    if ((current?.head ?? 0) !== history.length) throw Error('E_HISTORY');
    const document = createDocument(current ? current.state : seed, apply, {
      ...options, history,
      journal: {
        close,
        append(state, change, guard) {
          return transact(['current','events','outbox'], 'readwrite', (tx, fail) => {
            const record = tx.objectStore('current');
            const before = record.get(0);
            before.onsuccess = () => {
              try {
                const head = change.fact.head;
                if ((before.result?.head ?? 0) !== head - 1) throw Error('E_STALE_HEAD');
                guard();
                record.put({ head, state }, 0);
                tx.objectStore('events').add(change, head);
                tx.objectStore('outbox').add(change, head);
              } catch (e) { fail(e); }
            };
            return () => undefined;
          });
        },
      },
    });
    return Object.assign(document, {
      pending: () => transact(['outbox'], 'readonly', tx => {
        const pending = tx.objectStore('outbox').getAll();
        return () => pending.result as Change<C>[];
      }),
      acknowledge: (head: number) => transact(['outbox'], 'readwrite', tx => {
        tx.objectStore('outbox').delete(head);
        return () => undefined;
      }),
    });
  } catch (e) { close(); throw e; }
}

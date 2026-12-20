/** Domain commands and bounded presentation state. No rendering, clocks or storage here. */
import type { Apply, LocalDocument } from '../document.js';

export interface Note { readonly id: string; readonly title: string; readonly body: string }
export interface Notes { readonly notes: readonly Note[] }
export type NoteCommand =
  | { type: 'edit'; id: string; before: string; body: string }
  | { type: 'remove' | 'restore'; note: Note; index: number };
export type NoteDocument = LocalDocument<Notes, NoteCommand>;
export const maxBody = 65_536;

export function initialNotes(): Notes {
  return { notes: [
    { id: 'field', title: 'Field recording', body: 'Start with a minute of room tone.\nLeave the window open.' },
    { id: 'bridge', title: 'Bridge variations', body: 'Try half time before the final chorus.' },
    { id: 'session', title: 'Session checklist', body: 'Check the input level.\nLabel each take.' },
  ] };
}

export const applyNote: Apply<Notes, NoteCommand> = (state, command) => {
  const notes = [...state.notes];
  if (command.type === 'edit') {
    const index = notes.findIndex(note => note.id === command.id);
    const note = notes[index];
    if (!note || note.body !== command.before) throw Error('E_CONFLICT');
    if (typeof command.body !== 'string' || command.body.length > maxBody) throw Error('E_BODY');
    notes[index] = { ...note, body: command.body };
    return { state: { notes }, inverse: { ...command, before: command.body, body: note.body } };
  }
  const { note, index } = command;
  if (!Number.isInteger(index) || index < 0 || index > notes.length) throw Error('E_INDEX');
  if (command.type === 'remove') {
    const old = notes[index];
    if (notes.length <= 1 || !old || old.id !== note.id || old.title !== note.title || old.body !== note.body) throw Error('E_CONFLICT');
    notes.splice(index, 1);
  } else if (command.type === 'restore') {
    if (!/^[a-z][a-z0-9-]{0,60}$/.test(note.id) || notes.some(item => item.id === note.id) ||
        !note.title.trim() || note.title.length > 120 || typeof note.body !== 'string' || note.body.length > maxBody || notes.length >= 64) throw Error('E_NOTE');
    notes.splice(index, 0, { ...note });
  } else throw Error('E_COMMAND');
  return { state: { notes }, inverse: { type: command.type === 'remove' ? 'restore' : 'remove', note, index } };
};

export interface Draft { id: string; before: string; body: string }
export interface TraceStep {
  sequence: number; cause: number; head: number; step: string;
  lengths?: readonly [number, number];
}
export type Action = 'save' | 'remove' | 'undo' | 'redo';
export type Result = 'completed' | 'denied' | 'stale' | 'cancelled';
export interface Request { cause: number; action: Action; head: number; draftVersion: number }

/** In-memory draft and effect log. Only lengths, counters and fixed vocabulary cross the trace boundary. */
export function createSession() {
  let version = 0, sequence = 0, closed = false;
  let editCause: number | undefined;
  let draft: Draft | undefined, pending: Request | undefined;
  const events: TraceStep[] = [];
  function record(head: number, step: string, cause = sequence + 1, lengths?: [number, number]) {
    events.push({ sequence: ++sequence, cause, head, step, ...(lengths ? { lengths } : {}) });
    if (events.length > 96) events.shift();
    return cause;
  }
  return {
    get draft() { return draft; }, get pending() { return pending; },
    trace: () => structuredClone(events),
    edit(note: Note, body: string, head: number) {
      if (closed || (draft && draft.id !== note.id)) throw Error('E_DRAFT');
      if (body.length > maxBody) throw Error('E_BODY');
      const cause = record(head, 'edit');
      editCause = cause;
      const before = draft?.before ?? note.body;
      record(head, 'draft.body', cause, [draft?.body.length ?? before.length, body.length]);
      draft = body === before && !pending ? undefined : { id: note.id, before, body };
      version++;
      record(head, 'invalidate:body', cause);
      record(head, 'derive:characters,status', cause);
    },
    discard(head: number) {
      if (closed || pending) return;
      draft = undefined;
      version++;
      record(head, 'discard:draft');
    },
    request(action: Action, head: number): Request {
      if (closed || pending || (action === 'save') !== !!draft) throw Error('E_BUSY');
      const cause = record(head, action, action === 'save' ? editCause : undefined);
      pending = { cause, action, head, draftVersion: version };
      record(head, 'request:document.' + (action === 'undo' ? 'undo' : 'submit'), cause);
      return pending;
    },
    finish(request: Request, result: Result, head: number, saved?: string) {
      if (closed || pending !== request) return false;
      pending = undefined;
      const current = request.draftVersion === version;
      if (result === 'completed' && request.action === 'save') {
        // A successful older save advances the comparison base, never the newer text.
        if (current || draft?.body === saved) draft = undefined;
        else if (draft && saved !== undefined) draft = { ...draft, before: saved };
      }
      record(head, current ? result : `superseded:${result}`, request.cause);
      return current;
    },
    accepted(head: number, command: NoteCommand, own: boolean) {
      if (closed) return;
      const cause = (own ? pending?.cause : undefined) ?? sequence + 1;
      if (command.type === 'edit') record(head, 'notes.body', cause, [command.before.length, command.body.length]);
      else record(head, `notes.${command.type}`, cause);
      record(head, 'invalidate:document', cause);
      record(head, 'derive:selection,editor,toolbar', cause);
    },
    dispose(head: number) {
      if (pending) record(head, 'cancelled', pending.cause);
      closed = true;
      pending = undefined;
    },
  };
}

/** Latest sample wins within one frame. The host owns the clock and source subscription. */
export function burst(schedule: (flush: () => void) => () => void, publish: (sample: number) => void) {
  let newest = -1, coalesced = 0, stale = 0, applied = 0, closed = false;
  let cancel: (() => void) | undefined;
  return {
    push(sample: number) {
      if (closed) return;
      if (!Number.isSafeInteger(sample) || sample <= newest) { stale++; return; }
      newest = sample;
      if (cancel) { coalesced++; return; }
      cancel = schedule(() => {
        cancel = undefined;
        if (!closed) { applied++; publish(newest); }
      });
    },
    inspect: () => ({ newest, buffered: Number(!!cancel), coalesced, stale, applied, closed }),
    dispose() { closed = true; cancel?.(); cancel = undefined; },
  };
}

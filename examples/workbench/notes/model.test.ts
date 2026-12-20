import { strict as assert } from 'node:assert';
import { test } from 'bun:test';
import { createDocument } from '../document.js';
import { applyNote, burst, createSession, initialNotes, type NoteCommand, type Request, type Result } from './model.js';

test('checked undo and redo preserve unrelated edits and refuse overwritten text', async () => {
  const doc = createDocument(initialNotes(), applyNote);
  const [a, b] = doc.state.notes;
  const edit = { type: 'edit', id: a!.id, before: a!.body, body: 'Change' } as const;
  await doc.submit('notes', edit, 0);
  await doc.submit('other', { type: 'edit', id: b!.id, before: b!.body, body: 'Independent' }, 1);
  await doc.undo('notes', 2);
  assert.equal(doc.state.notes[0]!.body, a!.body);
  assert.equal(doc.state.notes[1]!.body, 'Independent');
  await doc.submit('notes', edit, 3);
  await doc.submit('other', { ...edit, before: edit.body, body: 'Replacement' }, 4);
  await assert.rejects(doc.undo('notes', 5), /E_CONFLICT/);
  await assert.rejects(doc.submit('notes', edit, 1), /E_STALE_HEAD/);
  assert.equal(doc.state.notes[0]!.body, 'Replacement');
  await doc.submit('notes', { type: 'remove', note: doc.state.notes[0]!, index: 0 }, 5);
  await doc.undo('notes', 6);
  assert.equal(doc.state.notes[0]!.body, 'Replacement');
  doc.dispose();
});

test('a recorded effect schedule replays without invoking the host; trace excludes text', async () => {
  let calls = 0;
  const doc = createDocument(initialNotes(), applyNote, { authorize: () => calls !== 1 });
  async function run(recording?: Result[]) {
    const session = createSession();
    const requests: Request[] = [], results: Result[] = [];
    let state = initialNotes(), head = 0;
    for (const body of ['private one', 'private two']) {
      session.edit(state.notes[0]!, body, head);
      const command: NoteCommand = { type: 'edit', ...session.draft! };
      const request = session.request('save', head);
      requests.push(request);
      let result: Result;
      if (recording) result = recording[results.length]!;
      else {
        calls++;
        try { await doc.submit('notes', command, head); result = 'completed'; }
        catch (error) { assert.match(String(error), /E_DENIED/); result = 'denied'; }
      }
      results.push(result);
      if (result === 'completed') {
        state = applyNote(state, command).state;
        session.accepted(++head, command, true);
      }
      session.finish(request, result, head, body);
      if (result === 'denied') assert.equal(session.draft?.body, body);
    }
    return { state, requests, results, trace: session.trace() };
  }
  const first = await run();
  assert.deepEqual(first.results, ['denied', 'completed']);
  assert.deepEqual(first.state, doc.state);
  assert.deepEqual(await run(first.results), first);
  assert.equal(calls, 2);
  assert(!JSON.stringify(first.trace).includes('private'));
  assert.deepEqual(first.trace.filter(event => event.cause === first.requests[1]!.cause).map(e => e.step), [
    'edit', 'draft.body', 'invalidate:body', 'derive:characters,status', 'save', 'request:document.submit',
    'notes.body', 'invalidate:document', 'derive:selection,editor,toolbar', 'completed',
  ]);
  doc.dispose();
});

test('superseded completion advances only the base, cancelled and late effects do nothing', () => {
  const session = createSession(), note = initialNotes().notes[0]!;
  session.edit(note, 'first', 0);
  const request = session.request('save', 0);
  session.edit(note, 'newer', 0);
  assert.equal(session.finish(request, 'completed', 1, 'first'), false);
  assert.deepEqual(session.draft, { id: note.id, before: 'first', body: 'newer' });
  const retry = session.request('save', 1);
  assert.equal(session.finish(request, 'denied', 1), false);
  assert.equal(session.pending, retry);
  session.dispose(1);
  const events = session.trace();
  assert.equal(events.at(-1)?.step, 'cancelled');
  session.finish(retry, 'completed', 2, 'newer');
  assert.equal(session.draft?.body, 'newer');
  assert.deepEqual(session.trace(), events);
});

test('seeded frame clock: ordered maxima, bounded coalescing, stale rejection and cancellation', () => {
  const frames: (() => void)[] = [], output: number[] = [], reference: number[] = [];
  let cancelled = 0, seed = 71;
  const stream = burst(flush => { frames.push(flush); return () => { cancelled++; }; }, n => output.push(n));
  const session = createSession(), note = initialNotes().notes[0]!;
  for (let frame = 1; frame <= 100; frame++) {
    const input = Array.from({ length: 100 }, () => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return frame * 100 + seed % 150;
    });
    input.forEach(stream.push);
    session.edit(note, '' + frame, 0);
    assert.equal(frames.length, 1);
    assert.equal(stream.inspect().buffered, 1);
    reference.push(Math.max(...input));
    frames.shift()!();
  }
  assert.equal(session.trace().length, 96);
  assert.deepEqual(output, reference);
  const { applied, stale, coalesced } = stream.inspect();
  assert.equal(applied + stale + coalesced, 10_000);
  stream.push(20_000); stream.dispose(); frames.shift()!(); stream.push(30_000);
  assert.equal(cancelled, 1);
  assert.equal(stream.inspect().buffered, 0);
  assert.deepEqual(output, reference);
});

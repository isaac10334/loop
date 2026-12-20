/** Isolated browser trial entry. Never loaded by the workbench. */
import { createDocument } from '../document.js';
import { applyNote, initialNotes, mountNotes } from './index.js';

let denied = false, stops = 0, push: (n: number) => void;
const documentPort = createDocument(initialNotes(), applyNote, { authorize: () => !denied });
const mount = () => mountNotes(document.querySelector('main')!, {
  document: documentPort, stream(receive) { push = receive; return () => { stops++; }; },
});
let panel = mount();
Object.assign(globalThis, { trial: {
  inspect: () => ({ ...panel.inspect(), stops }),
  burst() { for (let n = 0; n < 10000; n++) push(n); push(8); return panel.inspect().stream; },
  deny(value: boolean) { denied = value; },
  remount() { panel.dispose(); panel = mount(); },
  dispose() { panel.dispose(); panel.dispose(); push(10001); },
  unrelated() {
    const { id, body } = documentPort.state.notes.at(-1)!;
    return documentPort.submit('other', { type: 'edit', id, before: body, body: body + '.' }, documentPort.head);
  },
} });

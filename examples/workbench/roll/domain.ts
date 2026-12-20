/** A compact eight-key phrase. Positions are one-based; the end is exclusive. */
export const end = 25;
export const pitches = [67, 66, 65, 64, 63, 62, 61, 60];
export const labels = ["G4", "F♯4", "F4", "E4", "D♯4", "D4", "C♯4", "C4"];
export type RollNote = { id: string; start: number; length: number; pitch: number; velocity: number };
export type RollDocument = { notes: readonly RollNote[] };
export type Field = Exclude<keyof RollNote, "id">;
type Change = { field: Field; from: number; to: number };
export type RollCommand =
  | { type: "add"; note: RollNote }
  | { type: "remove"; note: RollNote }
  | { type: "edit"; id: string; changes: readonly Change[] };

export function initialRoll(): RollDocument {
  return { notes: [
    { id: "n1", pitch: 60, start: 3, length: 2, velocity: 81 },
    { id: "n2", pitch: 64, start: 9, length: 2, velocity: 90 },
    { id: "n3", pitch: 67, start: 5, length: 1, velocity: 74 },
    { id: "n4", pitch: 62, start: 7, length: 0.25, velocity: 82 },
    { id: "n5", pitch: 64, start: 12, length: 2, velocity: 94 },
    { id: "n6", pitch: 65, start: 15, length: 1, velocity: 76 },
    { id: "n7", pitch: 60, start: 17, length: 3, velocity: 96 },
  ] };
}

const fields: Field[] = ["start", "length", "pitch", "velocity"];
function check(note: RollNote) {
  if (typeof note.id !== "string" || !note.id.trim() || !pitches.includes(note.pitch) ||
      !Number.isInteger(note.velocity) || note.velocity < 1 || note.velocity > 127 ||
      !Number.isInteger(note.start * 4) || !Number.isInteger(note.length * 4) ||
      note.start < 1 || note.length < 0.25 || note.start + note.length > end)
    throw new Error("Outside the phrase, key range or quarter-step grid");
}

/** Precondition only the touched fields. An inverse never rewinds a colleague's unrelated edit. */
export function applyRoll(doc: RollDocument, cmd: RollCommand): { state: RollDocument; inverse: RollCommand } {
  const id = cmd.type === "edit" ? cmd.id : cmd.note.id;
  const index = doc.notes.findIndex(note => note.id === id);
  const current = doc.notes[index];
  const notes = [...doc.notes];
  if (cmd.type === "add") {
    if (current) throw new Error("Note already exists");
    check(cmd.note);
    notes.push({ ...cmd.note });
    return { state: { notes }, inverse: { type: "remove", note: { ...cmd.note } } };
  }
  if (!current) throw new Error("Note was removed");
  if (cmd.type === "remove") {
    if (fields.some(field => current[field] !== cmd.note[field])) throw new Error("Note changed before removal");
    notes.splice(index, 1);
    return { state: { notes }, inverse: { type: "add", note: { ...current } } };
  }
  if (cmd.type !== "edit" || !cmd.changes.length) throw new Error("Expected note edit");
  const updated = { ...current };
  const seen = new Set<Field>();
  const changes = cmd.changes.map(({ field, from, to }) => {
    if (!fields.includes(field) || seen.has(field) || current[field] !== from || from === to)
      throw new Error("Edit no longer matches the accepted note");
    seen.add(field);
    updated[field] = to;
    return { field, from: to, to: from };
  });
  check(updated);
  notes[index] = updated;
  return { state: { notes }, inverse: { type: "edit", id, changes } };
}

export function editNote(note: RollNote, patch: Partial<Record<Field, number>>): RollCommand | undefined {
  const changes = fields.flatMap(field => {
    const to = patch[field];
    return to === undefined || to === note[field] ? [] : [{ field, from: note[field], to }];
  });
  if (changes.length) return { type: "edit", id: note.id, changes };
}

export function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max));
}

/** Translate a gesture into the same bounded values accepted from the keyboard. */
export function interpret(note: RollNote, intent: string, value: number): RollNote {
  const step = Math.round(value * 4) / 4;
  switch (intent) {
    case "velocity": return { ...note, velocity: clamp(Math.round(value), 1, 127) };
    case "move": return { ...note, start: clamp(step, 1, end - note.length) };
    case "resize": return { ...note, length: clamp(step, 0.25, end - note.start) };
    case "trim": {
      const right = note.start + note.length;
      const start = clamp(step, 1, right - 0.25);
      return { ...note, start, length: right - start };
    }
    default: throw new Error("Unknown note gesture");
  }
}

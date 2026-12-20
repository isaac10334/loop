import type { RollNote } from "./domain.js";

/** One read-only projection per accepted phrase, shared by both editors and transport.
 * There are 96 quarter steps, so even an overlapping chord costs one span test offscreen. */
export function indexNotes(notes: readonly RollNote[]) {
  const byId = new Map<string, RollNote>();
  const starts = new Map<number, RollNote[]>();
  const spans = new Map<string, RollNote[]>();
  for (const note of notes) {
    byId.set(note.id, note);
    const key = `${note.start}:${note.length}`;
    if (!spans.has(key)) spans.set(key, []);
    spans.get(key)!.push(note);
    if (!starts.has(note.start)) starts.set(note.start, []);
    starts.get(note.start)!.push(note);
  }
  return {
    first: notes[0],
    find: (id: string) => byId.get(id),
    starting: (step: number): readonly RollNote[] => starts.get(step) ?? [],
    visible(left: number, right: number) {
      const result = new Map<string, RollNote>();
      if (right <= left) return result;
      for (const group of spans.values()) {
        const { start, length } = group[0];
        if (start < right && start + length > left) {
          for (const note of group) result.set(note.id, note);
        }
      }
      return result;
    },
  };
}
export type NoteIndex = ReturnType<typeof indexNotes>;

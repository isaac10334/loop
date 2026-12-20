/** Local, opt-in Web Audio. One audition voice, separate bounded transport voices. */
import { end, type RollDocument, type RollNote } from "./domain.js";

export function sound(read: () => RollDocument, tick: (step: number | null) => void) {
  let context: AudioContext | undefined;
  let timer: number | undefined;
  const playing = new Set<OscillatorNode>();
  let voice: { oscillator: OscillatorNode; gain: GainNode } | undefined;

  function enable() {
    context ??= new AudioContext();
    if (context.state === "suspended") void context.resume();
    return context;
  }

  function tune(source: NonNullable<typeof voice>, note: RollNote) {
    const now = source.gain.context.currentTime;
    source.oscillator.frequency.setTargetAtTime(440 * 2 ** ((note.pitch - 69) / 12), now, 0.006);
    source.gain.gain.setTargetAtTime(note.velocity / 1600, now, 0.006);
  }

  function create(ctx: AudioContext, note: RollNote) {
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 0;
    oscillator.connect(gain).connect(ctx.destination);
    oscillator.onended = () => { playing.delete(oscillator); oscillator.disconnect(); gain.disconnect(); };
    tune({ oscillator, gain }, note);
    oscillator.start();
    return { oscillator, gain };
  }

  function quiet() {
    if (!voice) return;
    const now = voice.gain.context.currentTime;
    voice.gain.gain.setTargetAtTime(0, now, 0.005);
    voice.oscillator.stop(now + 0.03);
    voice = undefined;
  }

  function stop() {
    window.clearInterval(timer);
    timer = undefined;
    for (const oscillator of playing) oscillator.stop();
    playing.clear();
    tick(null);
  }

  return {
    preview(note: RollNote) {
      if (voice) tune(voice, note);
      else voice = create(enable(), note);
    },
    quiet,
    toggle() {
      if (timer !== undefined) return stop();
      const ctx = enable();
      let step = 1;
      const advance = () => {
        tick(step);
        for (const note of read().notes) {
          if (playing.size >= 12) break;
          if (note.start !== step) continue;
          const source = create(ctx, note);
          playing.add(source.oscillator);
          const until = ctx.currentTime + note.length * 0.25;
          source.gain.gain.setTargetAtTime(0, until - 0.02, 0.006);
          source.oscillator.stop(until + 0.02);
        }
        step = step + 0.25 >= end ? 1 : step + 0.25;
      };
      advance();
      timer = window.setInterval(advance, 62.5);
    },
    stop,
    dispose() { quiet(); stop(); void context?.close(); },
  };
}

// Trusted implementation of the Jco palette import. State is per instance.
export function palette(lookup) {
  let drops = 0;
  class Preset {
    constructor(key) { this.key = key; }
    resolve() {
      const level = lookup(this.key);
      if (level === undefined) throw { tag: 'unavailable', val: 'not granted' };
      if (level > 255) throw { tag: 'out-of-range', val: level };
      return { red: level, green: level >> 1, blue: 0 };
    }
    [Symbol.dispose ?? Symbol.for('dispose')]() { drops++; }
  }
  return { Preset, retired: () => drops };
}

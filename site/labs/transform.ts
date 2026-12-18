import { createAttenuatedGrant, createCheckpointStore } from "@loop-kit/host";

export type Dial = { lobes: number; twist: number };
export const initial: Dial = { lobes: 9, twist: 2 };

export function parseDial(text: string): Dial {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new Error('Use JSON, for example {"lobes":7,"twist":3}.'); }
  return checkedDial(value);
}

export function checkedDial(value: unknown): Dial {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !("lobes" in value) || !("twist" in value) || !Object.hasOwn(value, "lobes") ||
      !Object.hasOwn(value, "twist") || Object.keys(value).length !== 2) {
    throw new Error("Supply just two fields: lobes and twist.");
  }
  const { lobes, twist } = value;
  if (typeof lobes !== "number" || !Number.isInteger(lobes) || lobes < 3 || lobes > 18)
    throw new Error("lobes must be an integer from 3 to 18.");
  if (typeof twist !== "number" || !Number.isInteger(twist) || twist < -6 || twist > 6)
    throw new Error("twist must be an integer from −6 to 6.");
  return { lobes, twist };
}

// A polar equation traced 32 times, with a small phase shift between passes.
export function plot({ lobes, twist }: Dial) {
  return Array.from({ length: 32 }, (_, pass) => {
    const turn = pass / 31;
    return Array.from({ length: 360 }, (_, degree) => {
      const angle = degree * Math.PI / 180;
      const wave = lobes * angle + twist * turn;
      const radius = 60 + 23 * Math.cos(wave) + 9 * Math.cos(2 * wave - 5 * turn) + 14 * turn;
      return [radius * Math.cos(angle), radius * Math.sin(angle)] as const;
    });
  });
}

export type Plates = { active: Dial; previous?: Dial };

export function createPlotter(base: Dial = initial) {
  const grant = createAttenuatedGrant("plotter", ["promote"]);
  const store = createCheckpointStore<Plates>(1, { active: checkedDial(base) });
  return {
    get dial() { return store.state.active; },
    get plates() { return store.state; },
    get generation() { return store.generation; },
    activate(text: string) {
      const draft = store.beginDraft();
      draft.candidateState = { active: parseDial(text), previous: store.state.active };
      return store.promote(draft, grant);
    },
    rollback: () => store.rollback(),
    dispose: () => grant.revoke(),
  };
}

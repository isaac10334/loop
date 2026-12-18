/** Local exhibition host. The screen is a trusted TS service, not an isolated Component. */
import { defineCapability } from '@loop-kit/capabilities';
import { createHost, type CapabilityHandle } from '@loop-kit/host';
import type { Screen } from './art';

export type Recipe = Readonly<{ screen: Screen; register: number }>;
export type Plate = 'key' | 'spot' | 'both';
export const specimen = 'nocturne:02';
export const defaults: Recipe = { screen: 'halftone', register: 0 };
export const other = (screen: Screen): Screen => screen === 'halftone' ? 'engraving' : 'halftone';
export const title = (screen: Screen) => screen === 'halftone' ? 'Halftone' : 'Engraving';
export function parseRecipe(params: URLSearchParams): Recipe {
  const screens = params.getAll('screen'), values = params.getAll('register');
  const screen = screens[0] ?? defaults.screen, value = values[0] ?? '0';
  if (screens.length > 1 || values.length > 1 || (screen !== 'halftone' && screen !== 'engraving') || !/^(?:0|-?[1-6])$/.test(value)) return defaults;
  return { screen, register: Number(value) };
}
/** Rebuild rather than cloning the current URL. No host grants, fragments or other parameters. */
export function recipeQuery({ screen, register }: Recipe): string {
  const safe = parseRecipe(new URLSearchParams({ screen, register: String(register) }));
  return `screen=${safe.screen}&register=${safe.register}`;
}

export type Impression<T> = Readonly<{ image: T; recipe: Recipe; number: number; input: string }>;
type Print<T> = (recipe: Recipe, plate: Plate, signal: AbortSignal) => T | Promise<T>;
interface ScreenService<T> {
  expose(register: number, plate: Plate): T | Promise<T>;
  readDetail(): Readonly<{ id: string; x: number; y: number; width: number; height: number }>;
}
export const socket = { id: 'exhibit:optics/screen', version: '1.0.0' } as const;
export const incompatible = { id: 'exhibit:optics/screen', version: '2.0.0' } as const;
export const registration = (value: number) => Number.isInteger(value) && Math.abs(value) <= 6;

/** One private job per exhibit. Only the host can commit a staged result or authorize a read. */
export async function createJob<T>(initial: Recipe, print: Print<T>) {
  const host = createHost();
  const scope = host.scope({ name: 'Nocturne' });
  const contract = defineCapability<ScreenService<T>>(socket);
  const wrong = defineCapability<ScreenService<T>>(incompatible);
  // These coordinates are a second input to the module: the host's inspection slide.
  // They never authorize access to a local file or the network.
  let permit: Screen | undefined;
  let recipe = initial, epoch = 0, sequence = 0;
  let last = 'Waiting for a screen';
  let proofs: Impression<T>[] = [];
  let active: CapabilityHandle<ScreenService<T>>;
  for (const screen of ['halftone', 'engraving'] as const) {
    host.provide(contract, {
      create({ signal }) {
        return {
          expose: (register, plate) => {
            if (signal.aborted) throw Error('Screen detached');
            return print({ screen, register }, plate, signal);
          },
          readDetail() {
            if (signal.aborted || permit !== screen) throw Error('Read denied');
            return { id: 'wing:01', x: 132, y: 194, width: 290, height: 232 };
          },
        };
      },
    }, { serviceId: screen });
  }
  try {
    active = await scope.acquire(contract, { serviceId: recipe.screen });
    last = `Attached ${recipe.screen} · ${specimen}`;
  } catch (error) {
    await host.dispose();
    throw error;
  }
  const live = (ticket: number) => !scope.signal.aborted && ticket === epoch;
  function alive() { if (scope.signal.aborted) throw Error('Press disposed'); }
  return {
    get state() { return { recipe, last, proofs: proofs as readonly Impression<T>[], granted: permit === recipe.screen }; },
    inspect: () => host.inspect(),
    async swap(next: Screen | 'incompatible', prepare?: Plate) {
      alive();
      const ticket = ++epoch;
      if (next === recipe.screen) return false;
      let candidate: typeof active;
      try {
        candidate = next === 'incompatible' ? await scope.acquire(wrong) : await scope.acquire(contract, { serviceId: next });
      } catch (error) {
        if (live(ticket)) last = next === 'incompatible' ? 'Refused screen@2.0.0 · no matching provider. Current screen retained.' : 'Acquisition failed · current screen retained.';
        if (next !== 'incompatible' && live(ticket)) throw error;
        return false;
      }
      if (!live(ticket) || next === 'incompatible') { await candidate.release(); return false; }
      if (prepare) {
        try {
          // Check the actual operator against this input before retiring the live service.
          await candidate.value.expose(recipe.register, prepare);
        } catch (error) {
          await candidate.release();
          if (!live(ticket)) return false;
          last = 'New screen failed · current screen retained.';
          throw error;
        }
        if (!live(ticket)) { await candidate.release(); return false; }
      }
      const old = active;
      permit = undefined;
      active = candidate;
      recipe = { ...recipe, screen: next };
      last = `Attached ${next} · ${specimen} retained`;
      await old.release();
      return true;
    },
    register(value: number) {
      alive();
      if (!registration(value)) throw RangeError('Register must be a whole number from −6 to 6');
      ++epoch;
      recipe = { ...recipe, register: value };
      last = `Spot plate · ${value} px`;
    },
    grant(allow: boolean) {
      alive();
      permit = allow ? recipe.screen : undefined;
      last = `${allow ? 'Granted' : 'Revoked'} wing:01 read · ${recipe.screen}`;
    },
    readDetail() {
      alive();
      try {
        const slide = active.value.readDetail();
        last = `Read ${slide.id} · ${recipe.screen}`;
        return slide;
      } catch {
        last = `Denied wing:01 read · ${recipe.screen}. Printed sheets stay in the drawer.`;
        return undefined;
      }
    },
    async expose(plate: Plate = 'both', commit = false): Promise<Impression<T> | undefined> {
      alive();
      if (commit && plate !== 'both') throw Error('A finished proof needs both plates');
      const ticket = ++epoch, job = recipe;
      try {
        const image = await active.value.expose(job.register, plate);
        if (!live(ticket)) return;
        const result = { image, recipe: job, number: commit ? ++sequence : 0, input: specimen };
        if (commit) proofs = [result, ...proofs.slice(0, 3)];
        last = `${commit ? `Printed #${sequence}` : `Preview · ${plate}`} · ${specimen} → ${job.screen} · ${job.register} px`;
        return result;
      } catch (error) {
        if (!live(ticket)) return;
        last = 'Exposure failed · earlier proofs retained';
        throw error;
      }
    },
    clear() {
      alive(); ++epoch; proofs = []; sequence = 0;
      last = 'Proof drawer cleared.';
    },
    dispose() {
      ++epoch;
      permit = undefined;
      return host.dispose('Press closed');
    },
  };
}
export type Job<T> = Awaited<ReturnType<typeof createJob<T>>>;

import { test, expect } from 'bun:test';
import { RecordingSurface, type UiEvent } from '@loop-kit/ui';
import { bind, controls } from './controls';
import { createJob, defaults, parseRecipe, recipeQuery, specimen, type Recipe } from './job';
import { readDrawer } from './drawer';
import { crank, pull, feedSheet } from './travel';

const ink = ({ screen, register }: Recipe) => `${screen}:${register}`;
test('two named services, one host-owned job; no ambient access or permission resurrection', async () => {
  const job = await createJob(defaults,ink);
  job.register(4);
  const a = await job.expose('both',true);
  expect(job.readDetail()).toBeUndefined();
  job.grant(true);
  expect(job.readDetail()?.id).toBe('wing:01');
  expect(await job.swap('incompatible')).toBeFalse();
  expect(job.state.last).toContain('Refused');
  expect(job.state.granted).toBeTrue();
  expect((await job.expose())?.image).toBe(a?.image);
  await job.swap('engraving');
  const b = await job.expose('both',true);
  expect(job.readDetail()).toBeUndefined();
  await job.swap('halftone');
  expect(job.readDetail()).toBeUndefined();
  job.grant(true); job.grant(false);
  expect(job.readDetail()).toBeUndefined();
  const c = await job.expose('both',true);
  expect(c?.image).toBe(a?.image);
  expect(c?.image).not.toBe(b?.image);
  expect(job.state.proofs).toEqual([c!,b!,a!]);
  expect(job.state.proofs.every(p=>p.input===specimen && p.recipe.register===4)).toBeTrue();
  expect(() => job.register(6.5)).toThrow();
  await expect(job.expose('spot',true)).rejects.toThrow();
  for (let n = 0; n < 3; n++) await job.expose('both',true);
  expect(job.state.proofs.map(p=>p.number)).toEqual([6,5,4,3]);
  job.clear(); expect(job.state.proofs).toEqual([]);
  await job.dispose();
  expect(() => job.grant(true)).toThrow(/disposed/);
  await expect(job.expose()).rejects.toThrow(/disposed/);
});

test('reject a broken replacement before retiring the original, discard late success and failure',async () => {
  const pending = Promise.withResolvers<string>();
  const closing = Promise.withResolvers<string>();
  const signals:AbortSignal[] = [];
  const job = await createJob(defaults,(recipe,plate,signal) => {
    signals.push(signal);
    if (recipe.screen === 'engraving' && recipe.register === 0) throw Error('Broken plate');
    if (recipe.register === 1 && recipe.screen === 'halftone') return pending.promise;
    if (recipe.register === 3) return closing.promise;
    return ink(recipe);
  });
  const original = await job.expose('both',true);
  await expect(job.swap('engraving','both')).rejects.toThrow('Broken plate');
  expect(job.state.recipe).toEqual(defaults);
  expect(signals[0]!.aborted).toBeFalse();
  expect(signals[1]!.aborted).toBeTrue();
  job.register(1);
  const late = job.expose('both',true);
  await job.swap('engraving','both');
  expect(signals[0]!.aborted).toBeTrue();
  pending.resolve('late'); expect(await late).toBeUndefined();
  expect(job.state.proofs).toEqual([original!]);
  job.register(3);
  const after = job.expose('both',true);
  await job.dispose();
  closing.reject(Error('late')); expect(await after).toBeUndefined();
  expect(signals.every(s=>s.aborted)).toBeTrue();
  expect(job.state.proofs).toEqual([original!]);
});

test('validated links and tab replays contain only bounded instructions, never a grant', () => {
  for (const query of ['screen=engraving&register=7','screen=engraving&register=2.5','screen=__proto__&register=-2','screen=engraving&screen=halftone','register=2&register=2']) {
    expect(parseRecipe(new URLSearchParams(query))).toEqual(defaults);
  }
  const a = parseRecipe(new URLSearchParams('screen=engraving&register=-6&grant=yes&token=abc'));
  const key = recipeQuery(a);
  expect(key).toBe('screen=engraving&register=-6');
  expect(readDrawer(`${key}|key|${key}`,a)).toEqual({plate:'key',sheets:[a]});
  expect(readDrawer(`${key}|key|${key}`,defaults).plate).toBe('both');
  for (const value of [`${key}|key|${key}&grant=true`,`${key}|both${('|'+key).repeat(5)}`,`${key}|admin|${key}`]) {
    expect(readDrawer(value,a).sheets).toHaveLength(0);
  }
});

test('one recorded control trace operates a job or a pair of independent article jobs', async () => {
  const trace:UiEvent[] = [
    {key:'register', type:'change', value:4, sequence:1, revision:0},
    {key:'key', type:'activate', sequence:2, revision:1},
    {key:'align', type:'activate', sequence:3, revision:2},
  ];
  for (const part of ['panel','figure'] as const) {
    const jobs = [await createJob(defaults,ink)];
    if (part === 'figure') jobs.push(await createJob({...defaults,screen:'engraving'},ink));
    const surface = new RecordingSurface(); let count = 0;
    const binding = bind(surface,(key,value) => {
      if (key === 'register' || key === 'align') jobs.forEach(j=>j.register(value??0));
      count++;
    });
    for (const event of trace) {
      await binding.render(controls({ ...jobs[0]!.state, open:false, plate:'both', count:0 },part));
      surface.event(event);
      await Promise.resolve(); await Promise.resolve();
      expect(count).toBe(event.sequence);
      expect(jobs.map(j=>j.state.recipe.register)).toEqual(jobs.map(()=>count===3?0:4));
    }
    await binding.dispose();
    await Promise.all(jobs.map(j=>j.dispose()));
  }
});

test('release, nip pause and delivery reach the projected stops',() => {
  expect(pull(0)).toBe(0); expect(pull(.5)).toBe(1); expect(pull(1)).toBe(0);
  expect(feedSheet(.38)).toBe(feedSheet(.50)); expect(feedSheet(1)).toBe(1);
  expect(crank(0)).not.toEqual(crank(1));
  for (let i=0;i<=100;i++) expect(crank(i/100).arm).not.toContain('NaN');
});

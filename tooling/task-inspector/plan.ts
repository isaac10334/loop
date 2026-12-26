/** Resolve the installed set with HK1. Plan order and references do not issue live grants. */
import { canonicalHostJson, resolveHostPlan, verifyHostPlan, type ResolvedHostPlan } from '@loop-kit/host';
import type { Contribution } from './inspector';

type Entry = Pick<Contribution, 'name' | 'sha256' | 'children'>;
const profile = {id:'loop:profile/task-inspector', version:'1.0.0'};
export function resolvePanels(entries: readonly Entry[], kind: 'headless' | 'browser', sources: {inspector: string; kit: string; config: string}) {
  const coordinator = {specifier:'./kit.ts', export:'readKit', sha256:sources.kit};
  const application = {specifier:'./inspector.ts', export:'inspect', sha256:sources.inspector};
  const plugins = entries.map(({name, sha256, children}) => ({
    apiVersion: 1 as const, identity: {id:'loop:panel/' + name, version:'1.0.0'}, key:name, targets:[kind], hooks:[],
    runtime:[{key:name, host:'diagnostics', requires:[], provides:[{kind:'provider' as const, host:'diagnostics',
      id: children ? 'loop:task-inspector/parent' : 'loop:task-inspector/panel', version:'1.0.0', serviceId:name}],
      entry:{specifier:`./${name}.wasm`, export:children ? 'mount' : 'diagnose', sha256}, options:{children:children ?? null}}],
  }));
  const modules = [coordinator, application, ...plugins.map(p => p.runtime[0]!.entry)];
  const target = {id:'inspector', application, kit:{apiVersion:1 as const, identity:{id:'loop:kit/task-inspector',version:'1.0.0'}, kind,
    profile, options:{}, hosts:[{key:'diagnostics', realm:'guest-worker' as const, profile}], coordinator, plugins}};
  const source = new Bun.CryptoHasher('sha256').update(canonicalHostJson(modules)).digest('hex');
  return resolveHostPlan({schemaVersion:1, source:{manifest:'./kit.json'}, targets:[target]},
    {modules, configDigest:sources.config, sourceSnapshotDigest:'sha256:' + source, lockDigests:[], toolchain:[], provenance:{}});
}

/** Cross-check detached pins against the plan before any worker or process can open. */
export function bindPlan(plan: ResolvedHostPlan, entries: Contribution[], kind: 'headless' | 'browser') {
  const verified = verifyHostPlan(plan);
  if (verified.kind !== kind || verified.plugins.length !== entries.length) throw Error('E_PANEL_PLAN');
  return verified.plugins.map(plugin => {
    const entry = entries.find(p => p.name === plugin.key);
    const [binding] = plugin.contributions;
    if (!entry || !binding || plugin.contributions.length !== 1 || binding.entry.sha256 !== entry.sha256 ||
        canonicalHostJson(binding.options) !== canonicalHostJson({children:entry.children ?? null})) throw Error('E_PANEL_PLAN');
    return entry;
  });
}

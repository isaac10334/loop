/** Pure HK1 validation and ordering. Never imports modules, invokes hooks, or reads getters. */
import type { HostKit, HostPlugin, InertConfig, Json, LoopConfig, RegistrationKey, ResolutionInputs, ResolvedHostPlan, TargetKind, VersionedId } from "./contracts.js";
export class HostPlanError extends Error { constructor(readonly code: string, message: string) { super(message); this.name = "HostPlanError"; } }
const fail = (code: string, text: string): never => { throw new HostPlanError(code, text); };
/** Copies bounded, finite, accessor-free plain data. Does not call toJSON or getters. */
export function hostPlanData(value: unknown): Json {
  let nodes = 0; const seen = new Set<object>();
  function copy(v: unknown, depth: number): Json {
    if (++nodes > 100000 || depth > 64) fail("E_DATA_BUDGET", "Data exceeds HK1 depth/node budget");
    if (typeof v === "string") return scalarString(v);
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v !== "object" || !v) return fail("E_NONPORTABLE_CALLBACK", "Only finite JSON data is portable; use a module export for runtime code");
    if (seen.has(v)) fail("E_DATA_CYCLE", "Cyclic data");
    const proto = Object.getPrototypeOf(v); if (proto !== Object.prototype && proto !== null && !(Array.isArray(v) && proto === Array.prototype)) fail("E_DATA_PROTOTYPE", "Expected plain data");
    seen.add(v); const descriptors = Object.getOwnPropertyDescriptors(v);
    if (Object.getOwnPropertySymbols(v).length) fail("E_DATA", "Symbol keys are not JSON");
    const result: any = Array.isArray(v) ? [] : {};
    for (const key of Object.keys(descriptors)) { if (Array.isArray(v) && key === "length") continue; const d = descriptors[key]!; if (!d.enumerable || !('value' in d)) fail("E_DATA_ACCESSOR", "Accessors/nonenumerable data are forbidden"); Object.defineProperty(result, scalarString(key), { value: copy(d.value, depth + 1), enumerable: true, writable: true, configurable: true }); }
    if (Array.isArray(v) && (result.length !== v.length || Object.keys(descriptors).length !== v.length + 1 || Array.from({length:v.length},(_,i)=>String(i)).some(k=>!Object.hasOwn(descriptors,k)))) fail("E_DATA", "Sparse arrays forbidden");
    seen.delete(v); return result;
  }
  return copy(value, 0);
}
function scalarString(text: string): string {
  if (/[\uD800-\uDFFF]/u.test(text)) fail("E_DATA", "Unpaired surrogate in HK1 string");
  return text;
}

// UTF-8 byte order equals scalar order. JS compares UTF-16 units instead.
function scalarOrder(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const left = a.codePointAt(i)!;
    const right = b.codePointAt(i)!;
    if (left !== right) return left - right;
    if (left > 0xffff) i++;
  }
  return a.length - b.length;
}

/** HK1 encodes the JSON seen by the released Rust verifier, not JS property order. */
export function canonicalHostJson(value: unknown): string {
  function encode(v: Json): string {
    if (Array.isArray(v)) return `[${v.map(encode).join(",")}]`;
    if (v !== null && typeof v === "object") {
      const fields = Object.keys(v).sort(scalarOrder).map(k => `${JSON.stringify(k)}:${encode((v as Record<string, Json>)[k]!)}`);
      return `{${fields.join(",")}}`;
    }
    // The verifier parses integral JSON tokens as i64/u64 and the rest as f64.
    if (typeof v === "number" && v !== 0 && (Math.abs(v) < 1e-5 || v >= 2 ** 64 || v <= -(2 ** 63)))
      return v.toExponential();
    return JSON.stringify(v);
  }
  return encode(hostPlanData(value));
}
const fields = (v: any, allowed: string[], required = allowed): void => { if (!v || typeof v !== "object" || Array.isArray(v)) fail("E_SCHEMA", "Expected object"); for (const k of Object.keys(v)) if (!allowed.includes(k)) fail("E_SCHEMA", `Unknown field ${k}`); for (const k of required) if (!(k in v)) fail("E_SCHEMA", `Missing ${k}`); };
const key = (v: any): void => { if (typeof v !== "string" || !/^[a-z][a-z0-9.-]{0,63}$/.test(v)) fail("E_ID", `Invalid local key ${v}`); };
const text = (v: any): void => { if (typeof v !== "string" || !v.length) fail("E_SCHEMA", "Expected nonempty string"); };
const identity = (v: VersionedId): void => { fields(v,["id","version"]); if (!/^[a-z][a-z0-9.-]*:[a-z0-9./-]+$/.test(v.id) || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(v.version)) fail("E_VERSION", "Expected namespaced identity and exact semver"); };
const moduleRef = (m: any): void => { fields(m,["specifier","export","sha256"],["specifier","export"]); text(m.specifier); text(m.export); if (!m.specifier.startsWith("./") && !/^(@[a-z0-9-]+\/)?[a-z0-9-]+$/.test(m.specifier)) fail("E_MODULE", `Use local relative module or installed public root: ${m.specifier}`); if (m.specifier.includes("..") || m.specifier.includes("\\")) fail("E_MODULE", "Module traversal forbidden"); };
function validate(config: any): void {
 fields(config,["schemaVersion","source","targets"]); if (config.schemaVersion !== 1) fail("E_SCHEMA_VERSION","Expected schema 1"); fields(config.source,["manifest"]); text(config.source.manifest); if (!Array.isArray(config.targets) || !config.targets.length) fail("E_TARGET","No targets"); const ids = new Set<string>();
 for (const t of config.targets) { fields(t,["id","kit","application","plugins"],["id","kit","application"]); key(t.id); if(ids.has(t.id)) fail("E_DUPLICATE",t.id); ids.add(t.id); moduleRef(t.application); const k=t.kit; fields(k,["apiVersion","identity","kind","profile","options","hosts","coordinator","plugins"]); if(k.apiVersion!==1 || !["browser","desktop","headless"].includes(k.kind)) fail("E_COMPATIBILITY","Unsupported kit API/kind"); identity(k.identity); identity(k.profile); moduleRef(k.coordinator); const hosts=new Set<string>(); for(const h of k.hosts) { fields(h,["key","realm","profile"]); key(h.key); if(hosts.has(h.key)) fail("E_DUPLICATE",h.key); hosts.add(h.key); if(!["application","coordinator","guest-worker"].includes(h.realm)) fail("E_HOST","Unknown realm"); identity(h.profile); }
 const uses = new Set<string>(); for(const p of [...k.plugins,...(t.plugins??[])]) { fields(p,["apiVersion","identity","key","targets","before","after","runtime","hooks"],["apiVersion","identity","key","targets","runtime","hooks"]); if(p.apiVersion!==1 || !p.targets.includes(k.kind)) fail("E_COMPATIBILITY",`Plugin ${p.key} incompatible`); key(p.key); identity(p.identity); if(uses.has(p.key)) fail("E_DUPLICATE",p.key); uses.add(p.key); if(!p.hooks.every((h:string)=>["prepare","ready","quiesce"].includes(h))) fail("E_SCHEMA","Unknown hook"); const contributions=new Set<string>(); for(const r of p.runtime) { fields(r,["key","host","requires","provides","entry","options"]); key(r.key); if(contributions.has(r.key)) fail("E_DUPLICATE",r.key); contributions.add(r.key); if(!hosts.has(r.host)) fail("E_HOST",r.host); moduleRef(r.entry); for(const reg of [...r.requires,...r.provides]) { const extra=reg.kind==="provider"?["serviceId"]:reg.kind==="renderer"?["surfaceProfile"]:reg.kind==="hook"?["phase"]:fail("E_SCHEMA","Unknown registration kind"); fields(reg,["kind","host","id","version",...extra],["kind","host","id","version",...(reg.kind==="provider"?[]:extra)]); text(reg.id); text(reg.version); if(reg.host!==r.host) fail("E_HOST","Registration host mismatch"); if(reg.kind==="renderer") identity(reg.surfaceProfile); if(reg.serviceId!==undefined) text(reg.serviceId); } } }
 }
}
/** Factories validate plain structure but retain trusted coordinator callbacks; no activation occurs. */
export function defineConfig<const C extends LoopConfig>(config:C):C { extractHostConfig(config); return config; }
export function defineHostPlugin<K extends TargetKind>(plugin:HostPlugin<K>):HostPlugin<K> { extractPlugin(plugin); return plugin; }
export function defineHostKit<K extends TargetKind>(kit:HostKit<K>):HostKit<K> { const d=Object.getOwnPropertyDescriptor(kit,"plugins"); if(!d || !("value" in d)) fail("E_DATA_ACCESSOR","kit.plugins must be data"); for(const p of d!.value) extractPlugin(p); extractHostConfig({schemaVersion:1,source:{manifest:'./loop.package.json'},targets:[{id:'validation',kit,application:{specifier:'./app.ts',export:'start'}}]}); return kit; }
function plainRecord(value:unknown):void {if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))||Object.getOwnPropertySymbols(value).length)fail('E_DATA_PROTOTYPE','Expected plain record');for(const [key,d]of Object.entries(Object.getOwnPropertyDescriptors(value)))if(!d.enumerable||!('value'in d))fail('E_DATA_ACCESSOR',key);}
function extractPlugin(p:any):any { plainRecord(p);const out:any={}; const hooks:string[]=[]; for(const [k,d] of Object.entries(Object.getOwnPropertyDescriptors(p))) { if(!('value' in d)) fail("E_DATA_ACCESSOR",k); if(["prepare","ready","quiesce"].includes(k)) { if(typeof d.value!=="function") fail("E_SCHEMA",k); hooks.push(k); } else Object.defineProperty(out,k,{value:d.value,enumerable:true}); } return {...hostPlanData(out) as object,hooks}; }
/** Extract hook names only. Trusted evaluator retains functions independently; resolver receives this inert copy. */
export function extractHostConfig(config:LoopConfig):InertConfig { plainRecord(config);const shell:any={}; for(const [k,d] of Object.entries(Object.getOwnPropertyDescriptors(config))) { if(!('value' in d)) fail("E_DATA_ACCESSOR",k); shell[k]=d.value; } if(!Array.isArray(shell.targets)) fail("E_SCHEMA","targets must be array"); shell.targets=shell.targets.map((t:any)=> { plainRecord(t);const td=Object.getOwnPropertyDescriptors(t); for(const d of Object.values(td)) if(!('value' in d)) fail("E_DATA_ACCESSOR","target accessor"); plainRecord(td.kit?.value);const kd=Object.getOwnPropertyDescriptors(td.kit!.value); for(const d of Object.values(kd)) if(!('value' in d)) fail("E_DATA_ACCESSOR","kit accessor"); const kit=Object.fromEntries(Object.entries(kd).map(([k,d])=>[k,d.value])); return {...t,kit:{...kit,plugins:kit.plugins.map(extractPlugin)},...(t.plugins?{plugins:t.plugins.map(extractPlugin)}:{})}; }); const data=hostPlanData(shell) as unknown as InertConfig; validate(data); return data; }
function conflict(r:RegistrationKey):string { return canonicalHostJson(r.kind==="provider" ? [r.host,r.kind,r.id,r.serviceId??null] : r.kind==="renderer" ? [r.host,r.kind,r.id,r.version,r.surfaceProfile] : [r.host,r.kind,r.id,r.phase]); }
/** Resolve inert config with caller-pinned inputs and injected synchronous SHA-256; no ambient I/O. */
export function resolveHostPlan(config:InertConfig, inputs:ResolutionInputs, sha256:(canonical:string)=>string):ResolvedHostPlan {
 const c=hostPlanData(config) as unknown as InertConfig; validate(c); hostPlanData(inputs); const t=inputs.target?c.targets.find(t=>t.id===inputs.target):c.targets.length===1?c.targets[0]:fail("E_TARGET_REQUIRED",`Choose: ${c.targets.map(t=>t.id).join(", ")}`); if(!t) return fail("E_TARGET","Unknown target"); const plugins=[...t.kit.plugins,...(t.plugins??[])]; const nodes=plugins.flatMap(p=>p.runtime.map(r=>({key:`${p.key}/${r.key}`,p,r}))); const edges:{from:string;to:string}[]=[]; const add=(from:string,to:string)=> { if(!edges.some(e=>e.from===from&&e.to===to)) edges.push({from,to}); };
 const owners=new Map<string,typeof nodes[number]>(); for(const n of nodes) for(const r of n.r.provides) { const id=conflict(r); if(owners.has(id)) fail("E_REGISTRATION_CONFLICT",`${n.key} conflicts with ${owners.get(id)!.key}`); owners.set(id,n); }
 const phaseEdges:{from:string;to:string}[]=[]; for(const p of plugins) { for(const [refs,before] of [[p.before??[],true],[p.after??[],false]] as const) for(const ref of refs) { if(!plugins.some(x=>x.key===ref)) fail("E_ORDER_REFERENCE",ref); const from=before?p.key:ref,to=before?ref:p.key; phaseEdges.push({from,to}); for(const a of nodes.filter(n=>n.p.key===from)) for(const b of nodes.filter(n=>n.p.key===to)) add(a.key,b.key); } }
 for(const n of nodes) for(const req of n.r.requires) { const owner=owners.get(conflict(req)); if(!owner || !owner.r.provides.some(p=>canonicalHostJson(p)===canonicalHostJson(req))) fail("E_REQUIREMENT",`${n.key}: missing exact ${req.id}@${req.version}`); add(owner!.key,n.key); if(owner!.p.key!==n.p.key) phaseEdges.push({from:owner!.p.key,to:n.p.key}); }
 function order(keys:string[], es:readonly {from:string;to:string}[]):string[] { const result:string[]=[]; const visiting=new Set<string>(); const done=new Set<string>(); function visit(k:string,path:string[]) { if(visiting.has(k)) fail("E_DEPENDENCY_CYCLE",[...path,k].join(" -> ")); if(done.has(k)) return; visiting.add(k); for(const e of es.filter(e=>e.to===k)) visit(e.from,[...path,k]); visiting.delete(k); done.add(k); result.push(k); } keys.forEach(k=>visit(k,[])); return result; }
 function stable(keys:string[],es:readonly {from:string;to:string}[]):string[]{order(keys,es);const result:string[]=[];while(result.length<keys.length){const next=keys.find(k=>!result.includes(k)&&es.filter(e=>e.to===k).every(e=>result.includes(e.from)));if(!next)fail('E_DEPENDENCY_CYCLE','Cycle');result.push(next!);}return result;}
 const pluginOrder=stable(plugins.map(p=>p.key),phaseEdges); const runtimeOrder=stable(nodes.map(n=>n.key),edges); const pin=(m:any)=> { const found=inputs.modules.find(x=>x.specifier===m.specifier&&x.export===m.export); if(!found || !/^[a-f0-9]{64}$/.test(found.sha256) || (m.sha256&&m.sha256!==found.sha256)) return fail("E_MODULE_PIN",m.specifier); return found; };
 const plan:ResolvedHostPlan={schemaVersion:1,protocolVersion:1,planId:"",features:[],targetId:t.id,kind:t.kit.kind,kit:t.kit.identity,profile:t.kit.profile,coordinator:pin(t.kit.coordinator),kitOptions:t.kit.options,hosts:t.kit.hosts,toolchain:inputs.toolchain,inputs:{sourceSnapshotDigest:inputs.sourceSnapshotDigest,configDigest:inputs.configDigest,lockDigests:inputs.lockDigests,modules:inputs.modules},plugins:pluginOrder.map(k=> {const p=plugins.find(p=>p.key===k)!;return {key:p.key,identity:p.identity,hooks:p.hooks,contributions:runtimeOrder.filter(k=>k.startsWith(`${p.key}/`)).map(k=>{const n=nodes.find(n=>n.key===k)!;return {...n.r,key:n.key,entry:pin(n.r.entry)};})};}),application:pin(t.application),dependencyEdges:edges,buildRecipes:inputs.buildRecipes??[],descriptors:inputs.descriptors??{},cache:"disabled",provenance:inputs.provenance}; const {planId:_,provenance:__,...projection}=plan; return {...plan,planId:sha256(canonicalHostJson(projection))};
}

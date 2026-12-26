import {test,expect} from 'bun:test';
import {defineConfig,defineHostKit,extractHostConfig,resolveHostPlan,verifyHostPlan,canonicalHostJson,hostPlanData,type LoopConfig} from '../src/index.js';
const hash=(s:string)=>new Bun.CryptoHasher('sha256').update(s).digest('hex');
function fixture():LoopConfig{return {schemaVersion:1,source:{manifest:'./loop.package.json'},targets:[{id:'web',kit:{apiVersion:1,identity:{id:'loop:kit/browser',version:'0.1.0'},kind:'browser',profile:{id:'loop:profile/browser-ts',version:'0.1.0'},options:{},hosts:[{key:'application',realm:'application',profile:{id:'loop:profile/browser-ts',version:'0.1.0'}}],coordinator:{specifier:'./runtime.ts',export:'bootstrap'},plugins:[]},application:{specifier:'./app.ts',export:'start'},plugins:[]}]};}
function resolve(c:LoopConfig){return resolveHostPlan(extractHostConfig(c),{modules:[{specifier:'./runtime.ts',export:'bootstrap',sha256:'a'.repeat(64)},{specifier:'./app.ts',export:'start',sha256:'b'.repeat(64)}],sourceSnapshotDigest:'sha256:'+'c'.repeat(64),configDigest:'d'.repeat(64),lockDigests:[],toolchain:[],provenance:{}},hash);}
test('factories keep callbacks but inert plan never carries them',()=>{const c=fixture();let called=0;(c.targets[0] as any).plugins=[{apiVersion:1,identity:{id:'example:plugin/test',version:'1.0.0'},key:'p',targets:['browser'],runtime:[],prepare(){called++;}}];defineConfig(c);const p=resolve(c);expect(called).toBe(0);expect(p.plugins[0]?.hooks).toEqual(['prepare']);expect(JSON.stringify(p)).not.toContain('function');expect(resolve(c).planId).toBe(p.planId);});
test('accessors/prototypes/functions/cycles/sparse arrays reject without execution',()=>{let called=0;expect(()=>hostPlanData({get x(){called++;return 1;}})).toThrow();expect(called).toBe(0);expect(()=>hostPlanData(new Date())).toThrow();expect(()=>hostPlanData({x:()=>1})).toThrow();const c:any={};c.self=c;expect(()=>hostPlanData(c)).toThrow();const a:number[]=[];a[1]=1;expect(()=>canonicalHostJson(a)).toThrow();expect(()=>defineHostKit({plugins:[],apiVersion:99} as any)).toThrow();expect(()=>defineConfig(Object.setPrototypeOf(fixture(),{custom:true}))).toThrow();});
test('HK1 producer agrees with the released Windows 0.3.0 verifier', () => {
  for (const [options, expected] of [
    [{a: 1, b: 2}, '76fa97ca5f6f3d00b632e28797049394ab14e049903ff7a116b75d7abd1af33a'],
    [{'\u{10000}': 2, '\uE000': 1}, '0713eb575fe31e7390ae9a96414232aadea87dd663be6ff7f9e29a622055bc29'],
    [{n: 1e-6}, '1d4059e08b674e4155d189fdffbcec4141d6ffd256c6375aba3a0cee5e007306'],
    [{n: 1e20}, 'c57d37395277eba212eb0294057362a0770a2e89dfc5579a947c0ccb02eef405'],
  ] as const) {
    const c = fixture();
    Object.assign(c.targets[0]!.kit, {options});
    expect(resolve(c).planId).toBe(expected);
  }
});

test('HK1 rejects the old wrong scalar ordering and a false digest witness', () => {
  const c = fixture();
  Object.assign(c.targets[0]!.kit, {options: {'\u{10000}': 2, '\uE000': 1}});
  const plan = resolve(c);
  const wrong = '9ef603bc39e9c599c138a03dc38827dc808df8cfe4b0c48c3e10b6857326b8cd';
  expect(() => verifyHostPlan({...plan, planId: wrong})).toThrow('differs');
  expect(() => resolveHostPlan(extractHostConfig(c), {...plan.inputs, toolchain: [], provenance: {}}, () => wrong)).toThrow('mismatch');
  expect(canonicalHostJson(0.10191082802547771)).toBe('0.10191082802547771');
});

test('target and plugin arrays cannot run accessors before Rust validation', () => {
  for (const select of [(c: LoopConfig) => c.targets, (c: LoopConfig) => c.targets[0]!.kit.plugins]) {
    const c = fixture();
    let calls = 0;
    Object.defineProperty(select(c), '0', { enumerable: true, get() { calls++; } });
    expect(() => extractHostConfig(c)).toThrow('Accessors');
    expect(calls).toBe(0);
  }
});

test('wire order, escaping and number boundaries are independent of JS enumeration', () => {
  expect(canonicalHostJson({'2': 1, '10': 2, '𐀀a': '\0', '𐀀': '🪶', '\uE000': true}))
    .toBe('{"10":2,"2":1,"\uE000":true,"𐀀":"🪶","𐀀a":"\\u0000"}');
  expect(canonicalHostJson([-0, 1e-5, -1e-6, 1e19, -1e19, 1e20, Number.MIN_VALUE]))
    .toBe('[0,0.00001,-1e-6,10000000000000000000,-1e+19,1e+20,5e-324]');
  for (const value of ['\uD800', {'\uDC00': 1}, NaN, Infinity, 1n])
    expect(() => canonicalHostJson(value)).toThrow();
});

const provider=(version:string,serviceId?:string)=>({kind:'provider',host:'application',id:'example:service/test',version,...(serviceId?{serviceId}:{})});
const plugin=(key:string,provides:any[]=[],requires:any[]=[])=>({apiVersion:1,identity:{id:'example:plugin/test',version:'1.0.0'},key,targets:['browser'],runtime:[{key:'setup',host:'application',requires,provides,entry:{specifier:'./app.ts',export:'start'},options:{}}]});
test('opaque exact capability versions and conflict keys',()=>{const c=fixture();(c.targets[0]as any).plugins=[plugin('a',[provider('1')]),plugin('b',[],[provider('1')])];expect(resolve(c).dependencyEdges).toEqual([{from:'a/setup',to:'b/setup'}]);(c.targets[0]as any).plugins[1].runtime[0].requires=[provider('1.0.0')];expect(()=>resolve(c)).toThrow('missing exact');(c.targets[0]as any).plugins=[plugin('a',[provider('1')]),plugin('b',[provider('2')])];expect(()=>resolve(c)).toThrow('conflicts');});
test('cross-host mismatch, cycles, unknown ordering and target ambiguity fail',()=>{const c=fixture();(c.targets[0]as any).plugins=[{...plugin('a'),before:['b']},{...plugin('b'),before:['a']}];expect(()=>resolve(c)).toThrow(' -> ');(c.targets[0]as any).plugins=[{...plugin('a'),before:['missing']}];expect(()=>resolve(c)).toThrow();(c.targets[0]as any).plugins=[plugin('a',[{...provider('1'),host:'other'}])];expect(()=>resolve(c)).toThrow('host mismatch');(c.targets[0]as any).plugins=[];(c.targets as any).push({...c.targets[0],id:'other'});expect(()=>resolve(c)).toThrow('Choose');});

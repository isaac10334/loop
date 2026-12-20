/** Offline review only. These observations are supplied by the operator, not attestations.
 * Never executes a checkout, changes a tag, grants approval or makes a registry request. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export interface Candidate {
  revision:string; version:string;
  channels:Record<'npm'|'host'|'windows',Record<string,string>>;
}
interface Observation {
  plan:string; revision:string; name:string; digest:string;
  result:'qualified'|'public-verified'|'uncertain'|'absent'|'failed';
  observed:number; expires:number; url:string;
}
const sha=(value:string|Uint8Array)=>`sha256:${createHash('sha256').update(value).digest('hex')}`;
const hex=/^sha256:[a-f0-9]{64}$/;
const channels=['npm','host','windows'] as const;

export function identity(input:Candidate) {
  if (!/^[a-f0-9]{40}$/.test(input.revision) || !/^\d+\.\d+\.\d+$/.test(input.version)) throw Error('E_CANDIDATE_SOURCE');
  const seen=new Set<string>();
  const ordered=channels.map(channel=>{
    const entries=Object.entries(input.channels[channel]).sort(([a],[b])=>a<b?-1:a>b?1:0);
    if (!entries.length) throw Error('E_CANDIDATE_EMPTY');
    for(const [name,digest] of entries) {
      if (!name || seen.has(name) || !hex.test(digest)) throw Error('E_CANDIDATE_ARTIFACT');
      seen.add(name);
    }
    return [channel,entries];
  });
  return sha(JSON.stringify(['loop-candidate-v1',input.revision,input.version,ordered]));
}

export function explain(input:Candidate,records:Observation[],now=Date.now()) {
  const plan=identity(input);
  const nodes=channels.flatMap(channel=>Object.entries(input.channels[channel]).map(([name,digest])=>{
    const relevant=records.filter(row=>row.name===name);
    let reason='missing evidence', verified=false, last=-1;
    for(const row of relevant) {
      if (row.plan!==plan || row.revision!==input.revision || row.digest!==digest) throw Error('E_STALE_EVIDENCE');
      if (!Number.isSafeInteger(row.observed) || row.observed<=last || row.observed>now ||
          !Number.isSafeInteger(row.expires) || row.expires<=row.observed || !/^https:\/\//.test(row.url)) throw Error('E_OBSERVATION');
      last=row.observed;
      verified=false;
      if (row.result==='uncertain' || reason.startsWith('uncertain') && row.result!=='public-verified') {
        reason='uncertain: inspect public bytes; never repeat the write';
      } else if (row.expires<=now) reason='expired: recheck evidence';
      else if (row.result==='public-verified') {verified=true;reason='matching public bytes observed';}
      else if (row.result==='qualified') reason='qualified only: review required';
      else reason='not verified: inspect channel';
    }
    return {channel,name,digest,reason,verified,evidence:relevant.at(-1)?.url};
  }));
  if(records.some(row=>!nodes.some(node=>node.name===row.name))) throw Error('E_UNKNOWN_ARTIFACT');
  const blocked=nodes.filter(node=>!node.verified);
  const next=blocked.find(n=>n.reason.startsWith('uncertain'))??blocked[0];
  return {plan,revision:input.revision,version:input.version,readOnly:true,
    next:next?`${next.name}: ${next.reason}`:'All named public observations match. No action requested.',
    nodes,windowsRequires:nodes.filter(node=>node.channel!=='windows' && !node.verified).map(node=>node.name)};
}

export async function checkBundle(input:Candidate,root:string) {
  identity(input);
  for (const [name,digest] of Object.entries(input.channels.windows)) {
    if (!['loop-windows-x64.zip','release-notes.md'].includes(name) || sha(await Bun.file(join(root,name)).bytes())!==digest) throw Error('E_WINDOWS_BYTES');
  }
  if (Object.keys(input.channels.windows).length!==2) throw Error('E_INCOMPLETE_BUNDLE');
}

if (import.meta.main) {
  const [, ,file,observations,assets]=Bun.argv;
  if (!file || file==='--help') console.log('bun tooling/candidate.ts PLAN.json [OBSERVATIONS.json [WINDOWS_ASSETS]] · read only');
  else {
    const input=await Bun.file(file).json() as Candidate;
    if (assets) await checkBundle(input,assets);
    console.log(JSON.stringify(explain(input,observations?await Bun.file(observations).json():[]),null,2));
  }
}

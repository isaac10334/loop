// Disposable, trusted single-writer fixture. No workspace path or model service is involved.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Consumer, digest, type Candidate, type Check, type Gate, type ReadRequest, type Variant } from './consumer';

const initial = '{"greeting":"hello","punctuation":"!","untouched":42}\n';
type State = { dir:string; consumer:Consumer; gate:Gate; request:ReadRequest; stage:'read'|'propose'|'check'|'promote'; variant:Variant; before?:string; candidate?:Candidate; result?:Check; requestId:string };
export class FixtureFlow {
  private state?: State;
  private epoch = 0;
  async stop() { this.epoch++; const old = this.state; this.state = undefined; if (old) { await old.consumer.close(); rmSync(old.dir, {recursive:true, force:true}); } }
  async start(variant:Variant) {
    if (!['whole','greeting','punctuation'].includes(variant)) throw Error('Invalid variant');
    const stopping = this.stop(); const epoch = this.epoch; await stopping;
    if (epoch !== this.epoch) throw Error('Stopped');
    const dir = mkdtempSync(join(tmpdir(), 'loop-prompt-fixture-'));
    const path = join(dir, 'fixture.json'); writeFileSync(path, initial);
    const consumer = new Consumer(path), request:ReadRequest = {kind:'read-object',object:'fixture',base:digest(initial)};
    const gate = consumer.request('read', request);
    this.state = { dir, consumer, request, gate, stage:'read', variant, requestId:crypto.randomUUID() };
    return this.view(this.state);
  }
  private view(s:State) { return {stage:s.stage, gate:s.gate, variant:s.variant, before:s.before, candidate:s.candidate, result:s.result, requestId:s.requestId, roles:'Deterministic local proposer and independent deterministic checker; no external model.'}; }
  async approve(gate:Gate) {
    const s = this.state;
    if (!s || JSON.stringify(s.gate) !== JSON.stringify(gate)) throw Error('Stale approval');
    s.consumer.approve(gate);
    if (s.stage === 'read') {
      const before = await s.consumer.read(gate,s.request);
      if (this.state !== s) throw Error('Stopped');
      s.before = before; s.stage = 'propose'; s.gate = s.consumer.request('propose', {base:digest(before),variant:s.variant});
    } else if (s.stage === 'propose') {
      s.candidate = s.consumer.propose(gate,s.before!,s.variant); s.stage = 'check'; s.gate = s.consumer.request('check',s.candidate);
    } else if (s.stage === 'check') {
      s.result = s.consumer.inspect(gate,s.candidate!);
      if (!s.result.ok) { await this.stop(); return {stage:'rejected',result:s.result}; }
      s.stage = 'promote'; s.gate = s.consumer.request('promote',{requestId:s.requestId,candidate:s.candidate,result:s.result});
    } else {
      const disposition = s.consumer.promote(gate,s.requestId,s.candidate!,s.result!);
      const result = {stage:'done',disposition,candidate:s.candidate,result:s.result,generation:s.consumer.generation};
      await this.stop(); return result;
    }
    return this.view(s);
  }
}

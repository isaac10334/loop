/** One browser worker per opened result. Closing it never cancels the durable job. */
import { createPureByteComponentSession } from '@loop-kit/component-polyengine';
import type { CloudCommand, CloudPanel } from '../../../tooling/cloud-compiler/contract.js';
import type { GuestArtifact } from '../../../tooling/workbench-guests/contract.js';

const decode=(value:string)=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
export function cloudPort(call:(command:CloudCommand,signal?:AbortSignal)=>Promise<any>):CloudPanel {
  return {
    starter:()=>call({action:'starter'}),
    list:()=>call({action:'list'}),
    read:(id,after)=>call({action:'read',id,after}),
    submit:(key,source)=>call({action:'submit',key,source}),
    cancel:id=>call({action:'cancel',id}),
    async open(id,digest,signal) {
      signal.throwIfAborted();
      const result:Pick<GuestArtifact,'bytesBase64'|'sha256'|'worldDigest'|'translationSha256'|'plan'|'adapters'>=await call({action:'open',id,digest},signal);
      signal.throwIfAborted();
      if (result.sha256!==digest || result.plan.imports.length) throw Error('Unexpected compiler output or grant');
      const session=await createPureByteComponentSession({
        signal,workerUrl:new URL('/guest-worker.js',location.href),componentBytes:decode(result.bytesBase64),
        artifact:{sha256:digest,worldDigest:result.worldDigest,translationSha256:result.translationSha256},
        translation:{plan:result.plan,adapters:new Map(result.adapters.map(([name,code])=>[name,decode(code)]))},
        exports:['invokeV1'],callTimeoutMs:2500,maxPayloadBytes:256,
      });
      return {invoke:input=>session.call('invokeV1',input),dispose:session.dispose};
    },
  };
}

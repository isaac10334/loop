/** Rehearsal DTOs. No credential, command line or arbitrary server chosen by a page. */
export interface WatPins { wasmtime:string; parser:string; driver:string }
export interface LayoutPins { profile:'layout-v1'; recipes:readonly {language:string; gain:number; sourceSha256:string; sha256:string}[] }
export type CompilerPins = WatPins | LayoutPins;
export interface Lease {
  id:string; generation:number; proof:string; source:string; source_sha256:string;
  renew_ms:number; pins:CompilerPins;
}
export interface AttemptRef { id:string; generation:number; proof:string }
export interface Diagnostic { code:string; line?:number; column?:number }
export interface Event { seq:number; generation:number; kind:string; at_ms:number; worker?:string }
export interface Build {
  id:string; project:string; source_sha256:string; status:'queued'|'running'|'uploaded'|'succeeded'|'failed'|'cancelled';
  generation:number; created_ms:number; heartbeat_ms?:number; expires_ms?:number; sequence:number; events:Event[];
  digest?:string; error?:Diagnostic; settled:number; pins:CompilerPins;
}
export type CloudCommand = {action:'submit'|'layout';key:string;source:string} | {action:'read';id:string;after:number} |
  {action:'cancel';id:string} | {action:'open';id:string;digest:string} | {action:'list'|'starter'};
export interface CloudPanel {
  starter():Promise<string>;
  submit(key:string,source:string):Promise<Build>;
  list():Promise<Build[]>;
  read(id:string,after:number):Promise<Build>;
  cancel(id:string):Promise<Build>;
  open(id:string,digest:string,signal:AbortSignal):Promise<{invoke(input:Uint8Array):Promise<Uint8Array>;dispose():Promise<void>}>;
}

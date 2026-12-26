/** One mount per worker. Only a successful call to the borrowed resource can admit children. */
import { instantiate, requiredImports } from '@polyengine/runtime/embedder';
import { translationSha256 } from '@loop-kit/component-polyengine';
import type { Prepared } from './kit';

const world = 'sha256:f36e55d8dc8b087b449c6effa3fe89be3c75558747420bc8cec6efe4fd03edae';
const grants = 'loop:task-inspector/grants@1.0.0';
let resident: unknown;
async function mount({artifact, bytes, plan, adapters, children}: Prepared, tasks: number) {
  const componentBytes = Uint8Array.from(atob(bytes), c => c.charCodeAt(0));
  const translation = {plan, adapters: new Map(adapters.map(([key, value]) => [key, Uint8Array.from(value)]))};
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', componentBytes)), b => b.toString(16).padStart(2,'0')).join('');
  if (plan.worldDigest !== world || artifact.worldDigest !== world || artifact.sha256 !== digest || plan.component.sha256 !== digest || await translationSha256(translation) !== artifact.translationSha256) throw Error('E_PANEL_WORLD');
  if (!children || !children.length || children.length > 4 || requiredImports(plan).some(leaf => leaf.interfaceId !== grants)) throw Error('E_PANEL_GRANTS');
  let opened = false, denied = false;
  class Extensions {
    open(capacity: number) {
      if (this !== slot || opened || denied || capacity !== children!.length) { denied = true; return false; }
      opened = true;
      return true;
    }
  }
  const slot = new Extensions();
  const instance = await instantiate({...translation,componentBytes}, {[grants]: {Extensions}});
  resident = instance;
  const title = await (instance.exports.mount as (slot: Extensions, tasks: number) => Promise<string>)(slot, tasks);
  if (!opened || denied) throw Error('E_PANEL_GRANTS: missing, excessive or repeated slot request');
  return title;
}
self.onmessage = ({data}) => {
  self.onmessage = null;
  void mount(data.panel, data.tasks).then(title => self.postMessage({title}), error => self.postMessage({error: String(error)}));
};

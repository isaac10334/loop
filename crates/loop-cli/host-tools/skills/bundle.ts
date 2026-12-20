import catalog from '../../../../skills/catalog.json';
import skill from '../../../../skills/loop-host-kits/SKILL.md' with {type:'text'};
import renderers from '../../../../skills/loop-host-kits/references/renderers.md' with {type:'text'};
import workspace from '../../../../skills/loop-workspace/SKILL.md' with {type:'text'};
import component from '../../../../skills/loop-component/SKILL.md' with {type:'text'};
import troubleshoot from '../../../../skills/loop-troubleshoot/SKILL.md' with {type:'text'};
import release from '../../../../skills/loop-release-inspect/SKILL.md' with {type:'text'};
import type {Bundle} from './manager';
// Bundler asset inventory only; management dispatch never branches on a skill ID.
const text = new TextEncoder();
export const bundle: Bundle = {...catalog, files: {
  'loop-host-kits/SKILL.md': text.encode(skill),
  'loop-host-kits/references/renderers.md': text.encode(renderers),
  'loop-workspace/SKILL.md': text.encode(workspace),
  'loop-component/SKILL.md': text.encode(component),
  'loop-troubleshoot/SKILL.md': text.encode(troubleshoot),
  'loop-release-inspect/SKILL.md': text.encode(release),
}};

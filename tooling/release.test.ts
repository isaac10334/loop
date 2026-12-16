import { test, expect } from 'bun:test';
import { affectsAllPackages, publishChecks, releaseRequirements, dryRunPublishArgs, registry } from './release';
import { ordered, root } from './packages';
import { join } from 'node:path';
test('host publication is explicit and OIDC is isolated behind the protected environment',async()=>{
  const text=await Bun.file(join(root,'.github/workflows/publish-host.yml')).text();
  const workflow=Bun.YAML.parse(text) as any;
  expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
  expect(workflow.on.workflow_dispatch.inputs.publish).toMatchObject({type:'boolean',default:false});
  expect(workflow.permissions).toEqual({contents:'read'});
  expect(workflow.concurrency).toEqual({group:'publish-host','cancel-in-progress':false});
  const {verify,publish}=workflow.jobs;
  expect(verify.environment).toBeUndefined();
  expect(JSON.stringify(verify)).not.toMatch(/id-token|crates-io-auth-action|CARGO_REGISTRY_TOKEN/);
  expect(verify.steps.some((step:any)=>step.run?.includes('cargo test --locked --workspace --all-features'))).toBe(true);
  expect(verify.steps.some((step:any)=>step.run?.includes('cargo package --locked -p loop-core'))).toBe(true);
  expect(verify.steps.some((step:any)=>step.run?.includes('cargo package --locked -p loop-captp'))).toBe(true);
  expect(verify.steps.some((step:any)=>step.run?.includes('cargo package --locked --no-verify -p loop-host'))).toBe(true);
  expect(publish.if).toBe("${{ inputs.publish && github.ref == 'refs/heads/main' }}");
  expect(publish.needs).toBe('verify');
  expect(publish.environment).toBe('crates');
  expect(publish.permissions).toEqual({contents:'read','id-token':'write'});
  expect(publish.steps.find((step:any)=>step.id==='auth').uses).toMatch(/^rust-lang\/crates-io-auth-action@[a-f0-9]{40}$/);
  expect(publish.steps.find((step:any)=>step.env?.CARGO_REGISTRY_TOKEN).env.CARGO_REGISTRY_TOKEN).toBe('${{ steps.auth.outputs.token }}');
  for(const job of [verify,publish])expect(job.steps[0].with.ref).toBe('${{ github.sha }}');
  expect(text).not.toContain('secrets.');
});
for (const name of ['npm-publish', 'publish-host', 'release']) {
  test(`${name}: only a manual main dispatch can promote verified artifacts`, async () => {
    const workflow = Bun.YAML.parse(await Bun.file(join(root, `.github/workflows/${name}.yml`)).text()) as any;
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(workflow.on.workflow_dispatch.inputs.publish.default).toBe(false);
    expect(workflow.permissions).toEqual({contents:'read'});
    const {publish} = workflow.jobs;
    expect(publish.if).toBe("${{ inputs.publish && github.ref == 'refs/heads/main' }}");
    const producer = workflow.jobs[publish.needs];
    expect(producer.permissions).toBeUndefined();
    expect(JSON.stringify(producer)).not.toMatch(/GH_TOKEN|id-token|CARGO_REGISTRY_TOKEN/);
    for (const step of [...producer.steps,...publish.steps]) {
      if (step.uses) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    }
    if (name === 'release') {
      expect(publish.permissions).toEqual({contents:'write'});
      expect(JSON.stringify(publish)).not.toContain('actions/checkout');
      expect(JSON.stringify(publish)).toContain('sha256sum --check');
    } else {
      expect(publish.environment).toBe(name === 'npm-publish' ? 'npm' : 'crates');
      expect(publish.permissions).toEqual({contents:'read','id-token':'write'});
    }
  });
}
test('v0.1 release inventory includes the five cohesive public packages in dependency order',()=>{
  const inventory=ordered();
  expect(inventory.map(pkg=>pkg.name).sort()).toEqual(['@loop-kit/capabilities','@loop-kit/component-polyengine','@loop-kit/host','@loop-kit/host-browser','@loop-kit/ui']);
  expect(releaseRequirements(inventory.map(pkg=>pkg.name)).map(pkg=>pkg.name)).toEqual(inventory.map(pkg=>pkg.name));
  for(const pkg of inventory)for(const name of Object.keys(pkg.dependencies??{})) {
    const dependency=inventory.findIndex(item=>item.name===name);
    if(dependency>=0)expect(dependency).toBeLessThan(inventory.indexOf(pkg));
  }
});
test('dry runs cannot publish and use the same explicit public registry as the plan',()=>{
  expect(dryRunPublishArgs('archive with spaces.tgz','canary')).toEqual(['npm','publish','archive with spaces.tgz','--dry-run','--access','public','--tag','canary','--registry',registry]);
});
test('capability changes propagate through real public host adapters, never unrelated ui or Component engine',()=>{
  const names=releaseRequirements(['@loop-kit/capabilities']).map(pkg=>pkg.name);
  expect([...names].sort()).toEqual(['@loop-kit/capabilities','@loop-kit/host','@loop-kit/host-browser']);
  expect(names.indexOf('@loop-kit/host')).toBeLessThan(names.indexOf('@loop-kit/host-browser'));
});
test('ui changes propagate through every consuming public renderer/runtime',()=>{
  const names=releaseRequirements(['@loop-kit/ui']).map(pkg=>pkg.name);
  expect([...names].sort()).toEqual(['@loop-kit/component-polyengine','@loop-kit/host-browser','@loop-kit/ui']);
  for(const dependent of names.filter(name=>name!=='@loop-kit/ui'))expect(names.indexOf('@loop-kit/ui')).toBeLessThan(names.indexOf(dependent));
});
test('a previously released dependent needs a new version before publication',()=>{
  const current=ordered().find(pkg=>pkg.name==='@loop-kit/host')!.version;
  const plan=releaseRequirements(['@loop-kit/capabilities'],{'@loop-kit/host':current});
  const host=plan.find(pkg=>pkg.name==='@loop-kit/host')!;
  expect(host.versionUpdateRequired).toBe(true);
  const [major, minor, patch] = current.split('.');
  expect(host.minimumSuggestedVersion).toBe(`${major}.${minor}.${parseInt(patch!,10)+1}`);
});

test('partial patches do not republish unchanged SDKs or hide missing bumps', () => {
  for (const path of ['tooling/release.ts', 'tooling/release.test.ts', '.github/release-notes.md', '.github/workflows/windows-clean-room.yml']) {
    expect(affectsAllPackages(path)).toBe(false);
  }
  for (const path of ['bun.lock', 'tooling/packages.ts', 'scripts/check-typescript-packages.ts']) {
    expect(affectsAllPackages(path)).toBe(true);
  }
  const selection = releaseRequirements(['@loop-kit/host']);
  expect(publishChecks(selection)).toEqual(['@loop-kit/host', '@loop-kit/host-browser']);
  const blocked = releaseRequirements(['@loop-kit/host'], {'@loop-kit/host': selection[0]!.version});
  expect(blocked[0]!.versionUpdateRequired).toBe(true);
  expect(publishChecks(blocked)).toEqual(['@loop-kit/host-browser']);
});

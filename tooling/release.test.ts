import { test, expect } from 'bun:test';
import { affectsAllPackages, publishChecks, releaseRequirements, dryRunPublishArgs, registry } from './release';
import { ordered, root } from './packages';
import { join } from 'node:path';
for (const [name, id] of [['typescript', 'verify'], ['windows-clean-room', 'windows-clean-room']]) {
  test(`${name}: defer draft builds and start them when review opens`, async () => {
    const workflow = Bun.YAML.parse(await Bun.file(join(root, `.github/workflows/${name}.yml`)).text()) as any;
    expect(workflow.on.pull_request.types).toEqual(['opened', 'synchronize', 'reopened', 'ready_for_review']);
    expect(workflow.on.push.branches).toEqual(['main']);
    expect(workflow.on).toHaveProperty('workflow_dispatch');
    expect(workflow.jobs[id].if).toBe("github.event_name != 'pull_request' || !github.event.pull_request.draft");
    expect(workflow.jobs[id].name).toBe("${{ github.event.pull_request.draft && '" + id + " (deferred draft)' || '" + id + "' }}");
  });
}

test('Windows PRs retain partial dependency hits and always rebuild workspace crates', async () => {
  const workflow = Bun.YAML.parse(await Bun.file(join(root, '.github/workflows/windows-clean-room.yml')).text()) as any;
  const steps = workflow.jobs['windows-clean-room'].steps;
  const restore = steps.findIndex((step: any) => step.uses?.startsWith('Swatinem/rust-cache@'));
  expect(steps[restore]).toMatchObject({
    if: "github.event_name != 'workflow_dispatch'",
    with: {
      'save-if': "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
      'cache-on-failure': 'false',
      'cache-workspace-crates': 'false',
      'cache-targets': 'false',
      workspaces: ". -> ${{ github.event_name == 'push' && 'target' || 'target/uncached' }}",
      'cache-directories': 'target/release/build\ntarget/release/deps\ntarget/release/.fingerprint\n',
    },
  });
  const clean = steps.findIndex((step: any) => step.run?.includes('cargo clean --locked --release @members'));
  expect(clean).toBeGreaterThan(restore);
  expect(steps[clean].if).toBeUndefined();
  expect(steps[clean].run).toContain('$metadata.workspace_members');
  expect(steps.findIndex((step: any) => step.run?.includes('./scripts/build-cli.ps1 -Release'))).toBeGreaterThan(clean);
});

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
  const checks = verify.steps.map((step:any) => step.run).join('\n');
  expect(checks).toContain('cargo package --locked -p loop-host');
  expect(checks).not.toMatch(/--no-verify|cargo check/);
  expect(checks).toContain("Where-Object name -eq 'loop-host'");
  expect(checks).toContain('$pkg.version -cne $env:RELEASE_VERSION');
  expect(checks).toContain("foreach ($name in 'loop-core', 'loop-captp')");
  expect(checks).toContain('$live.yanked -ne $false');
  expect(text.match(/cargo publish .+/g)).toEqual(['cargo publish --locked --no-verify -p loop-host --registry crates-io']);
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
    const {inputs} = workflow.on.workflow_dispatch;
    expect(inputs.publish).toMatchObject({type:'boolean',default:false});
    expect(inputs.expected_sha).toMatchObject({type:'string',required:true});
    expect(workflow.permissions).toEqual({contents:'read'});
    const {publish} = workflow.jobs;
    expect(publish.if).toBe("${{ inputs.publish && github.ref == 'refs/heads/main' }}");
    const producer = workflow.jobs[publish.needs];
    expect(producer.permissions).toBeUndefined();
    expect(producer.environment).toBeUndefined();
    expect(JSON.stringify(producer)).not.toMatch(/GH_TOKEN|id-token|CARGO_REGISTRY_TOKEN|cargo publish|gh release create/);
    expect(producer.steps[0].with).toMatchObject({ref:'${{ github.sha }}','persist-credentials':false});
    const gate = producer.steps[1];
    expect(gate.env.EXPECTED_SHA).toBe('${{ inputs.expected_sha }}');
    expect(gate.run).toContain('git rev-parse HEAD');
    expect(gate.run).toContain(name === 'npm-publish' ? '"$EXPECTED_SHA" == "$GITHUB_SHA"' : '$env:EXPECTED_SHA -cne $env:GITHUB_SHA');
    if (name !== 'npm-publish') expect(inputs.version).toMatchObject({type:'string',required:true});
    const upload = producer.steps.find((step:any) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(upload.with['if-no-files-found']).toBe('error');
    if (name !== 'publish-host') {
      const download = publish.steps.find((step:any) => step.uses?.startsWith('actions/download-artifact@'));
      if (name === 'release') {
        expect(download.with).toEqual({'artifact-ids':'${{ needs.release.outputs.artifact }}','merge-multiple':true});
        expect(publish.steps[0].run).toContain('"$QUALIFIED_ARTIFACT" =~ ^[1-9][0-9]*$');
      } else expect(download.with.name).toBe(upload.with.name);
      expect(download.with['run-id']).toBeUndefined();
    }
    for (const step of [...producer.steps,...publish.steps]) {
      if (step.uses) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    }
    if (name === 'release') {
      expect(publish.environment).toBe('release');
      expect(publish.permissions).toEqual({contents:'write'});
      expect(JSON.stringify(publish)).not.toContain('actions/checkout');
      expect(gate.run).toContain('$hostPin -cne "=$env:RELEASE_VERSION"');
      const checks = producer.steps.map((step:any) => step.run).join('\n');
      expect(checks).toMatch(/loop-host\/\$env:RELEASE_VERSION[^]*\$live\.yanked[^]*\$live\.checksum[^]*\.cargo_vcs_info\.json[^]*test-release\.ps1/);
      expect(checks).toContain('$vcs.git.dirty -or $vcs.git.sha1 -cne $env:GITHUB_SHA');
      expect(checks).toMatch(/Expand-Archive target\/release-assets\/loop-windows-x64\.zip[^]*registry-starters\.ts/);
      const promote = publish.steps.at(-1).run;
      expect(upload.with.name).toBe('verified-cli-${{ github.run_attempt }}');
      expect(producer.outputs.archive).toBe('${{ steps.qualified.outputs.archive }}');
      expect(producer.outputs.notes).toBe('${{ steps.qualified.outputs.notes }}');
      expect(producer.outputs.artifact).toBe('${{ steps.bundle.outputs.artifact-id }}');
      expect(checks).toContain('GITHUB_STEP_SUMMARY');
      expect(checks).toMatch(/package-release\.ps1[^]*Get-FileHash target\/release-assets\/loop-windows-x64\.zip[^]*test-install\.ps1[^]*test-release\.ps1[^]*\$archive -cne \$env:TESTED_ARCHIVE/);
      expect(producer.steps.find((s:any)=>s.id==='qualified').env.TESTED_ARCHIVE).toBe('${{ steps.package.outputs.archive }}');
      expect(promote).toContain("printf '%s  loop-windows-x64.zip\\r\\n' \"$QUALIFIED_ARCHIVE\" | cmp - loop-windows-x64.zip.sha256");
      expect(promote).toContain('"$QUALIFIED_ATTEMPT" == "$GITHUB_RUN_ATTEMPT"');
      expect(promote).toContain('now=$(date +%s)');
      expect(promote).toContain('"$now" -lt "$EXPIRES"');
      expect(promote).toContain('"$QUALIFIED_ARCHIVE" "$QUALIFIED_NOTES" | sha256sum --check -');
      expect(promote).toContain('commits/main');
      expect(promote).toMatch(/sha256sum --check[^]*release\.json[^]*matching-refs\/tags[^]*gh release create[^]*--target "\$GITHUB_SHA"/);
    } else {
      expect(publish.environment).toBe(name === 'npm-publish' ? 'npm' : 'crates');
      expect(publish.permissions).toEqual({contents:'read','id-token':'write'});
    }
  });
}
test('npm gates the exact requested packages and versions before approval', async () => {
  const workflow = Bun.YAML.parse(await Bun.file(join(root,'.github/workflows/npm-publish.yml')).text()) as any;
  const {inputs} = workflow.on.workflow_dispatch;
  for (const input of [inputs.base,inputs.packages]) expect(input).toMatchObject({type:'string',required:true});
  const {prepare,publish} = workflow.jobs;
  const checks = prepare.steps.map((step:any) => step.run).join('\n');
  expect(checks).toContain('git merge-base --is-ancestor "$RELEASE_BASE" "$GITHUB_SHA"');
  expect(checks).toContain('bun run release:prepare --base "$RELEASE_BASE"');
  expect(checks).toContain('assert.equal(plan.base, process.env.RELEASE_BASE)');
  expect(checks).toContain('assert.equal(plan.revision, process.env.GITHUB_SHA)');
  expect(checks).toContain('assert.equal(plan.readyToPublish, true)');
  expect(checks).toContain('assert.deepEqual(plan.dryRunOrder, plan.publishOrder)');
  expect(checks).toContain('assert.deepEqual(selection, process.env.RELEASE_PACKAGES');
  const promote = publish.steps.at(-1).run;
  expect(promote).toContain('manifest.name!==name || manifest.version!==pkg.version || manifest.private');
  expect(promote).toContain('plan.revision!==process.env.GITHUB_SHA');
  expect(promote).toContain('sha256sum --check SHA256SUMS');
  expect(promote).toContain('live.dist?.integrity');
});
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

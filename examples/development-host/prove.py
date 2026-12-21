"""Use only with this reviewed, disposable recipe. Does not run executable project config."""
import argparse
import hashlib
import json
import shutil
import subprocess
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
WASM = 'wasm32-wasip2/release/project_planner.wasm'


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def save(path, obj):
    path.write_text(json.dumps(obj, indent=2) + '\n', encoding='utf-8')
    return path


class Trial:
    def __init__(self, cli, home):
        self.cli, self.home = cli.resolve(), home.resolve()
        self.project, self.store = self.home / 'project', self.home / 'store'
        self.cargo = Path(subprocess.check_output(['rustup', 'which', 'cargo'], text=True).strip())
        self.version = subprocess.check_output([self.cargo, '-V'], text=True).split()[1]
        self.calls = []

    def seed(self, wit):
        self.home.mkdir(parents=True, exist_ok=False)
        for name in ['src', 'sample']:
            shutil.copytree(HERE / name, self.project / name, ignore=shutil.ignore_patterns('target'))
        for name in ['Cargo.toml', 'Cargo.lock']:
            shutil.copyfile(HERE / name, self.project / name)
        shutil.copytree(wit, self.project / 'wit')
        subprocess.run([self.cargo, 'build', '--locked', '--offline', '--release', '--target', 'wasm32-wasip2',
                        '--target-dir', self.home / 'seed'], cwd=self.project, check=True)

    def call(self, *args, fail=None):
        start = time.perf_counter()
        p = subprocess.run([self.cli, *args], capture_output=True, text=True)
        data = json.loads(p.stdout) if p.stdout else None
        self.calls.append({'operation': str(args[1]), 'ms': round(1000 * (time.perf_counter() - start), 2),
                           'code': p.returncode, 'reply': data, 'stderr': p.stderr})
        save(self.home / 'results.json', self.calls)
        if fail:
            if p.returncode == 0 or fail not in p.stdout + p.stderr:
                raise RuntimeError(f'expected denial {fail}: {p}')
        elif p.returncode:
            raise RuntimeError(p)
        return data

    def assembly(self, command, *args, **kwargs):
        return self.call('assembly', command, '--store', self.store, *args, **kwargs)

    def package(self, source, version):
        release = self.home / version
        release.mkdir()
        wasm = release / 'planner.wasm'
        shutil.copyfile(source, wasm)
        source_hash = hashlib.sha256()
        for rel in ['src/lib.rs', 'Cargo.toml', 'wit/task-dag.wit']:
            source_hash.update(f'{rel}:{digest(self.project / rel)}\n'.encode())
        return save(release / 'kit.json', {
            'schema': 1, 'name': 'project-planner', 'version': version, 'target': 'wasm32-wasip2',
            'contract': 'loopkit:workspace-dag/task-dag@0.1.0', 'sourceSha256': source_hash.hexdigest(),
            'lockSha256': digest(self.project / 'Cargo.lock'), 'toolchain': f'cargo {self.version}',
            'providers': [{'id': 'project', 'kind': 'development-planner', 'files': {'planner.wasm': digest(wasm)}}],
        })

    def install(self, manifest, **kwargs):
        review = self.assembly('preview', manifest)
        assert review['manifestSha256'] == digest(manifest)
        return self.assembly('install', manifest, '--approve', review['approval'], **kwargs)

    def policy(self, active, profile, graph=None):
        return save(self.home / f'{profile}.json', {
            'schema': 1, 'root': str(self.project), 'store': str(self.store), 'generation': active['generation'],
            'manifestSha256': active['manifestSha256'], 'graphDigest': graph, 'profile': profile,
            'allowWatch': profile == 'check', 'tools': {'cargo': {
                'version': self.version, 'path': str(self.cargo), 'sha256': 'sha256:' + digest(self.cargo),
            }},
        })

    def once(self, profile, action='plan', **options):
        fail = options.pop('fail', None)
        request = {'op': action, 'input': {'profile': profile, 'watch': False}, **options}
        return self.call('workspace', 'once', '--journal', self.home / 'journal', '--policy', self.home / f'{profile}.json',
                         '--request', json.dumps(request), fail=fail)

    def review(self, active, profile, tests=False):
        self.policy(active, profile)
        first = self.once(profile)['plan']
        assert not first['authorized']
        graph = first['graph']
        assert graph['order'] == [profile] and len(graph['tasks']) == 1
        node = graph['tasks'][profile]
        expected = (['check', '--manifest-path', 'sample/Cargo.toml', '--offline', '--locked'] + (['--tests'] if tests else [])
                    if profile == 'check' else ['build', '--target', 'wasm32-wasip2', '--release', '--features', 'extended', '--offline', '--locked'])
        assert node['toolId'] == 'cargo' and node['args'] == expected and not node['networkAllowed']
        assert node['workingDir'] == '.' and node['outputs'] == [f'out/{profile}.json'] + ([] if profile == 'check' else ['target/' + WASM])
        self.once(profile, 'execute', id=f'denied-{profile}-{active["generation"]}', approval=first['approval'], fail='E_WORKSPACE_DENIED')
        self.policy(active, profile, graph['graphDigest'])
        plan = self.once(profile)['plan']
        assert plan['authorized'] and plan['graph'] == graph
        return plan['approval']

    def run(self):
        base = self.install(self.package(self.home / 'seed' / WASM, '1.0.0'))
        # The project cannot adopt itself as operator or substitute a tool.
        policy = self.policy(base, 'check')
        settings = json.loads(policy.read_text())
        forged = save(self.project / 'operator.json', settings)
        self.call('workspace', 'once', '--journal', self.home / 'journal', '--policy', forged,
                  '--request', json.dumps({'op': 'plan', 'input': {'profile': 'check', 'watch': False}}),
                  fail='E_WORKSPACE_TRUST_ROOT')
        settings['tools']['cargo']['sha256'] = 'sha256:' + '0' * 64
        save(policy, settings)
        self.once('check', fail='E_WORKSPACE_TOOL_PIN')
        settings['tools']['cargo']['path'] = str(self.home / 'missing-cargo')
        save(policy, settings)
        self.once('check', fail='E_WORKSPACE_TOOL_MISSING')
        # A broken executable config must not interfere with the pinned plan or recovery.
        (self.project / 'loop.config.ts').write_text('throw Error("unexpected config execution");\n')
        first = self.review(base, 'check')
        src = self.project / 'sample/src/lib.rs'
        src.write_bytes(src.read_bytes() + b'\n// Reviewed edit\n')
        self.once('check', 'execute', id='stale', approval=first, fail='E_WORKSPACE_STALE')
        new = self.once('check')['plan']['approval']
        request = dict(id='check-base', approval=new)
        self.once('check', 'execute', **request)
        stamp = (self.project / 'out/check.json').stat().st_mtime_ns
        duplicate = self.once('check', 'execute', **request)
        assert duplicate['job']['result'] is None and (self.project / 'out/check.json').stat().st_mtime_ns == stamp
        self.once('check', 'execute', id='check-warm', approval=new)
        upgrade = self.review(base, 'upgrade')
        built = self.once('upgrade', 'execute', id='build-upgrade', approval=upgrade)['job']['result']['receipt']
        artifact = self.project / 'target' / WASM
        assert built['tasks'][0]['outputs']['target/' + WASM] == 'sha256:' + digest(artifact)
        candidate = self.package(artifact, '1.1.0')
        # Verify the candidate in a separate slot, before changing the active selection.
        live = self.store
        self.store = self.home / 'quarantine'
        trial = self.install(candidate)
        self.policy(trial, 'check')
        probe = self.once('check')['plan']
        assert probe['graph']['tasks']['check']['args'][-1] == '--tests'
        self.store = live
        active = self.install(candidate)
        self.once('upgrade', fail='E_WORKSPACE_GENERATION')
        extended = self.review(active, 'check', tests=True)
        self.once('check', 'execute', id='check-extended', approval=extended)
        # A real new failure under the upgraded recipe; the base ignores cfg(test).
        src.write_bytes(src.read_bytes() + b'\n#[cfg(test)] compile_error!("test-only error");\n')
        broken = self.once('check')['plan']['approval']
        self.once('check', 'execute', id='broken-tests', approval=broken, fail='E_DAG_TASK_FAILED')
        rollback = self.assembly('preview-rollback')
        recovered = self.assembly('rollback', '--approve', rollback['approval'])
        assert recovered['manifestSha256'] == base['manifestSha256']
        final = self.review(recovered, 'check')
        self.once('check', 'execute', id='recovered', approval=final)
        damaged = self.package(artifact, '1.2.0')
        bad = self.assembly('preview', damaged)
        (damaged.parent / 'planner.wasm').write_bytes(b'not a component')
        self.assembly('install', damaged, '--approve', bad['approval'], fail='E_KIT_')
        assert self.assembly('active')['generation'] == recovered['generation']
        print(json.dumps({'cli': digest(self.cli), 'seed': base['manifestSha256'], 'upgrade': active['manifestSha256'],
                          'restoredGeneration': recovered['generation'], 'policy': str(self.home / 'check.json'), 'calls': len(self.calls)}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--loop', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--wit', type=Path, default=HERE.parents[1] / 'contracts/workspace-dag/wit')
    args = parser.parse_args()
    if not __debug__:
        parser.error('run without -O; assertions are part of fixture verification')
    test = Trial(args.loop, args.out)
    test.seed(args.wit)
    test.run()

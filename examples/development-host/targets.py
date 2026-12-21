"""Windows/MSVC only: compare output bytes from two clients using the reviewed sample planner."""
import argparse
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys

from prove import HERE, Trial, WASM, digest, save

sys.path.insert(0, str(HERE.parent / 'workspace-client'))
from client import controller, wait_for


def pair(trial, active, target, expected, artifact):
    trial.policy(active, target)
    graph = trial.once(target)['plan']['graph']
    task = graph['tasks'][target]
    assert graph['order'] == [target] and len(graph['tasks']) == 1
    assert task['args'] == expected and task['workingDir'] == '.'
    assert task['toolId'] == 'cargo' and not task['networkAllowed'] and task['outputs'] == [artifact]
    path = trial.project / artifact
    assert not path.exists()
    policy = trial.policy(active, target, graph['graphDigest'])
    plan = trial.once(target)['plan']
    assert plan['authorized'] and plan['graph'] == graph
    first = trial.once(target, 'execute', id=target + '-once', approval=plan['approval'])['job']['result']
    pin = digest(path)
    expected_outputs = {artifact: 'sha256:' + pin}
    assert first['receipt']['tasks'][0]['outputs'] == expected_outputs
    # Preserve the first product off the rebuild path. Never replace a prior output.
    archive = trial.home / path.name
    assert path.resolve() == path and archive.resolve().parent == trial.home and not archive.exists()
    path.rename(archive)
    os.environ['LOOP_WORKSPACE_TOKEN'] = secrets.token_hex(32)
    service = subprocess.Popen([trial.cli, 'workspace', 'serve', '--policy', policy, '--journal',
                                trial.home / 'journal', '--port', '0'], stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, text=True)
    try:
        ready = json.loads(service.stdout.readline())
        call = controller(ready['addr'], ready['epoch'])
        data = {'profile': target, 'watch': False}
        second = call('plan', input=data)
        assert second == plan, 'effective plan changed'
        name = target + '-resident'
        call('execute', id=name, input=data, approval=plan['approval'])
        result = wait_for(call, name, 'completed')['result']
        assert result['receipt']['tasks'][0]['outputs'] == expected_outputs
        assert digest(archive) == digest(path) == pin
        save(trial.home / f'{target}-pair.json', {'plan': plan, 'once': first, 'resident': result})
    finally:
        service.communicate('\n', timeout=15)
        del os.environ['LOOP_WORKSPACE_TOKEN']
    assert service.returncode == 0
    print(target, pin)
    return path


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--loop', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    if not __debug__ or os.name != 'nt':
        parser.error('requires Windows MSVC and assertions enabled')
    t = Trial(args.loop, args.out)
    t.seed(HERE.parents[1] / 'contracts/workspace-dag/wit')
    shutil.copytree(HERE.parent / 'composed-filter', t.project / 'filter',
                    ignore=shutil.ignore_patterns('out', 'target', '__pycache__'))
    selected = t.install(t.package(t.home / 'seed' / WASM, '1.0.0'))
    exe = pair(t, selected, 'native', ['rustc', '--manifest-path', 'sample/Cargo.toml', '--release',
               '--offline', '--locked', '--bin', 'unit-conversion', '--', '-C', 'link-arg=/Brepro'],
               'sample/target/release/unit-conversion.exe')
    assert subprocess.check_output([exe], text=True).strip() == '120'
    guest = pair(t, selected, 'browser', ['build', '--manifest-path', 'filter/Cargo.toml', '--release',
                 '--offline', '--locked', '--target', 'wasm32-wasip2'],
                 'filter/target/wasm32-wasip2/release/filter_app.wasm')
    assert guest.read_bytes().startswith(b'\x00asm\x0d\x00\x01\x00')

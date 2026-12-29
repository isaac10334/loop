"""Windows smoke for a relocated CLI. Use a private temp parent and cached Rust tools."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'examples/development-host'))
from prove import Trial, WASM, digest


def listeners(pid):
    rows = subprocess.check_output(['netstat', '-ano']).splitlines()
    return [a[1].decode() for row in rows if len(a := row.split()) == 5
            and a[3] == b'LISTENING' and a[4] == str(pid).encode()]


@contextmanager
def resident(cli, common):
    token = secrets.token_hex(32)
    with subprocess.Popen([cli, 'workspace', 'serve', *common],
                          env=dict(os.environ, LOOP_WORKSPACE_TOKEN=token),
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as server:
        try:
            ready = json.loads(server.stdout.readline())
            addr, epoch = ready['addr'], ready['epoch']
            assert addr.startswith('127.0.0.1:') and listeners(server.pid) == [addr]

            def call(op, *, deny=None, generation=epoch, bearer=token, **fields):
                result = subprocess.run([cli, 'workspace', 'call', '--addr', addr, '--epoch', str(generation),
                                         '--request', json.dumps(dict(op=op, **fields))],
                                        env=dict(os.environ, LOOP_WORKSPACE_TOKEN=bearer),
                                        timeout=20, capture_output=True, text=True)
                if deny:
                    assert result.returncode and deny in result.stderr, (op, result.stderr)
                    return None
                assert result.returncode == 0, (op, result.stderr)
                return json.loads(result.stdout)

            yield server, epoch, call
        finally:
            if server.poll() is None:
                try:
                    server.communicate('\n', timeout=20)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()
                    raise
                assert server.returncode == 0
            assert not listeners(server.pid)


def wait(call, name, expected):
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        job = call('observe', id=name)['job']
        status = job['summary']['status']
        if status == expected and (status != 'running' or (job['progress'] or {}).get('runs')):
            return job
        assert status in ('running', 'cancelling'), job
        time.sleep(.1)
    raise TimeoutError(name)


def exercise(t):
    t.seed(ROOT / 'contracts/workspace-dag/wit')
    active = t.install(t.package(t.home / 'seed' / WASM, '1.0.0'))
    (t.project / 'loop.config.ts').write_text('throw Error("unexpected config execution");\n')
    approval = t.review(active, 'check')
    plan = t.once('check')['plan']
    assert plan['offline'] and plan['approval'] == approval
    common = ['--policy', t.home / 'check.json', '--journal', t.home / 'journal']
    task = dict(input=dict(profile='check', watch=False), approval=approval)
    request = json.dumps(dict(op='execute', id='local', **task))
    with subprocess.Popen([t.cli, 'workspace', 'once', *common, '--request', request],
                          stdout=subprocess.PIPE, text=True) as local:
        try:
            samples, deadline = 0, time.monotonic() + 45
            while time.monotonic() < deadline:
                assert not listeners(local.pid)
                samples += 1
                try:
                    output, _ = local.communicate(timeout=.05)
                    break
                except subprocess.TimeoutExpired:
                    pass
            else:
                raise TimeoutError('local execution')
            assert samples and local.returncode == 0
            assert json.loads(output)['job']['summary']['status'] == 'completed'
        finally:
            if local.poll() is None:
                local.kill()

    with resident(t.cli, common) as (server, epoch, call):
        call('inspect', bearer=secrets.token_hex(32), deny='E_RESIDENT_DENIED')
        info = call('inspect')
        assert info['service'] == 'workspace' and info['limit'] == info['available'] == 1
        assert info['epoch'] == epoch and call('plan', input=task['input'])['plan'] == plan
        with ThreadPoolExecutor(2) as pool:
            pending = [pool.submit(call, 'reserve', ttlMs=30000) for _ in range(2)]
            winners = []
            for attempt in pending:
                try:
                    winners.append(attempt.result()['lease'])
                except AssertionError as error:
                    assert 'E_RESIDENT_BUSY' in str(error), error
        assert len(winners) == 1 and call('inspect')['reserved'] == 1
        old = winners[0]
        call('execute', id='bypass', **task, deny='E_RESIDENT_BUSY')
        renewed = call('renew', lease=old, ttlMs=30000)['lease']
        assert renewed != old
        call('release', lease=old, deny='E_RESIDENT_LEASE')
        assert call('release', lease=renewed)['available'] == 1
        expired = call('reserve', ttlMs=50)['lease']
        time.sleep(.1)
        assert call('inspect')['available'] == 1
        lease = call('reserve', ttlMs=30000)['lease']
        call('executeReserved', id='expired', lease=expired, **task, deny='E_RESIDENT_LEASE')
        call('executeReserved', id='resident-check', lease=lease, **task)
        wait(call, 'resident-check', 'completed')
        assert call('inspect')['available'] == 1
        watch = dict(profile='check', watch=True)
        watch_task = dict(input=watch, approval=call('plan', input=watch)['plan']['approval'])
        for name in ('cancel-me', 'interrupted'):
            lease = call('reserve', ttlMs=30000)['lease']
            call('executeReserved', id=name, lease=lease, **watch_task)
            # Each client has exited. Reconnect after Cargo returned, with the watch idle.
            wait(call, name, 'running')
            assert call('inspect')['running'] == 1
            call('reserve', ttlMs=30000, deny='E_RESIDENT_BUSY')
            if name == 'cancel-me':
                call('cancel', id=name)
                wait(call, name, 'cancelled')
                assert call('inspect')['available'] == 1
        server.kill()
        server.wait(timeout=10)

    with resident(t.cli, common) as (_, fresh, call):
        assert fresh > epoch and call('inspect')['available'] == 1
        call('reserve', ttlMs=30000, generation=epoch, deny='E_RESIDENT_EPOCH')
        current = call('reserve', ttlMs=30000)['lease']
        call('release', lease=old, deny='E_RESIDENT_LEASE')
        assert call('release', lease=current)['available'] == 1
        wait(call, 'cancel-me', 'cancelled')
        wait(call, 'interrupted', 'unknown')
        call('executeReserved', id='interrupted', lease=lease, **watch_task, deny='E_RESIDENT_CONFLICT')
        assert call('execute', id='interrupted', **watch_task)['job']['summary']['status'] == 'unknown'
        assert call('inspect')['available'] == 1

    assert t.once('check', 'execute', id='rescue', approval=approval)['job']['summary']['status'] == 'completed'
    print(json.dumps(dict(cli=digest(t.cli), localSamples=samples, epochs=[epoch, fresh],
                          graph=plan['graph']['graphDigest'], cleanup=True)))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--loop', type=Path, required=True)
    parser.add_argument('--temp', type=Path, required=True)
    args = parser.parse_args()
    if os.name != 'nt' or not __debug__:
        parser.error('requires Windows and assertions enabled')
    os.environ.pop('LOOP_WORKSPACE_TOKEN', None)
    os.environ.pop('LOOP_OBSERVER_TOKEN', None)
    with tempfile.TemporaryDirectory(dir=args.temp) as scratch:
        home = Path(scratch).resolve()
        cli = shutil.copyfile(args.loop, home / 'loop.exe')
        os.chdir(home)
        try:
            exercise(Trial(cli, home / 'fixture'))
        finally:
            os.chdir(ROOT)

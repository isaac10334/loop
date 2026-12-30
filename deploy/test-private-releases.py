"""Private release races, withdrawal and portability on disposable storage only.

Run with a built Loop CLI for two local writers and a fresh SQLite/CAS restore.
For a disposable managed fixture, pass its loopback origin and temporary operator:
    state = exercise(base, admin=operator)
    check_restart(restarted_base, state)
    check_restore(empty_base, state, admin=fresh_operator)
Keep state in memory: it includes a temporary tenant token.
"""
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import hashlib
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import queue
import re
import secrets
import subprocess
import sys
import tempfile
import threading


DENIED = (403, 404)


def api(base, route, expected=200, token=None, body=None, *, admin=None, gate=None):
    # No ambient proxy, redirects or credentials, including in imported use.
    if not __debug__:
        raise RuntimeError('assertions required')
    match = re.fullmatch(r'(?:http://)?127\.0\.0\.1:([1-9][0-9]{0,4})(?:/api/v1)?/?', base)
    if not match or int(match[1]) > 65535:
        raise ValueError('expected a disposable loopback registry')
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    if admin:
        headers['X-Loop-Admin-Token'] = admin
    data = json.dumps(body).encode() if body is not None else None
    with closing(HTTPConnection('127.0.0.1', int(match[1]), timeout=20)) as conn:
        conn.connect()
        if gate:
            gate.wait(timeout=10)  # both requests ready on separate live sockets
        conn.request('GET' if data is None else 'POST', '/api/v1/' + route, data, headers)
        with conn.getresponse() as response:
            status = response.status
            assert status in ((expected,) if isinstance(expected, int) else expected), (route, status, expected)
            if status >= 400:
                return None
            if response.headers.get_content_type() == 'application/wasm':
                return response.read()
            return json.load(response)


def race(bases, writers, route, bodies):
    gate = threading.Barrier(2)
    with ThreadPoolExecutor(2) as pool:
        attempts = [pool.submit(api, base, route, (201, 409), token, body, gate=gate)
                    for base, token, body in zip(bases, writers, bodies, strict=True)]
        replies = [attempt.result() for attempt in attempts]
    assert replies.count(None) == 1, 'expected one creation and one conflict'
    winner = 0 if replies[0] is not None else 1
    return winner, replies[winner]['component']


def publish(org, label, project='default'):
    # Valid empty module with a one-character custom section name.
    wasm = b'\0asm\x01\0\0\0\0\x02\x01' + label
    return dict(org_slug=org, project_slug=project, name='fixture', version='1.0.0',
                wit_world='example:demo/test@1.0.0', wasm_base64=base64.b64encode(wasm).decode(),
                expected_sha256=hashlib.sha256(wasm).hexdigest())


def exact(release, action=''):
    return f"components/{release['digest']}{action}?release_id={release['release_id']}"


def listing(base, org, token):
    return api(base, 'components?org=' + org, token=token)['components']


def denied_source(base, release, token, target):
    api(base, exact(release), DENIED, token)
    api(base, exact(release, '/fork'), DENIED, token,
        dict(target_org_slug=target, target_project_slug='default', new_name='unoccupied'))


def tenant(base, admin, slug):
    return api(base, 'orgs', 201, body=dict(slug=slug, display_name=slug), admin=admin)['token']


def active_component(base, admin):
    """Keep two active pins to identical bytes alongside the withdrawal fixture."""
    owner = tenant(base, admin, 'active')
    wasm = b'\0asm\x0d\0\x01\0'  # Empty Component, not a core module.
    digest = hashlib.sha256(wasm).hexdigest()
    destination = dict(create_only=True, require_component=True, expected_visibility='private')
    request = dict(org_slug='active', project_slug='default', name='original', version='1.0.0',
                   wit_world='example:demo/test@1.0.0', wasm_base64=base64.b64encode(wasm).decode(),
                   expected_sha256=digest, **destination)
    source = api(base, 'components', 201, owner, request)['component']
    fork = api(base, exact(source, '/fork'), 201, owner,
               dict(target_org_slug='active', target_project_slug='default', new_name='copy',
                    new_version='1.0.0', **destination))['component']
    assert source['digest'] == fork['digest'] == digest
    assert fork['forked_from_release_id'] == source['release_id'] != fork['release_id']
    return owner, (source, fork, wasm)


def check_active(base, owner, foreign, pins):
    source, fork, wasm = pins
    for release, lineage in ((source, [source]), (fork, [fork, source])):
        selected = api(base, exact(release), token=owner)
        assert selected['component'] == release
        assert [edge['release_id'] for edge in selected['lineage']] == [r['release_id'] for r in lineage]
        api(base, exact(release), DENIED, foreign)
    blob = 'blobs/' + source['digest']
    assert api(base, blob, token=owner) == wasm
    api(base, blob, DENIED, foreign)


def exercise(base, admin=None, *, peer=None):
    """Use a second process on the same store when available; otherwise race two clients."""
    org, other = 'release-' + secrets.token_hex(5), 'other-' + secrets.token_hex(5)

    owner, foreign = tenant(base, admin, org), tenant(base, admin, other)
    second = api(base, 'tokens', 201, owner, dict(label='writer', scopes=['read', 'write']))['token']
    project = api(base, 'projects', 201, owner, dict(org_slug=org, slug='copy', visibility='private'))['project']
    bases, writers = (base, peer or base), (owner, second)
    requests = [dict(publish(org, label), create_only=True) for label in (b'a', b'b')]
    winner, source = race(bases, writers, 'components', requests)
    request = requests[winner]
    digest = source['digest']
    assert digest == request['expected_sha256'] and source['visibility'] == 'private'
    assert listing(base, org, owner) == [source]
    blob = 'blobs/' + digest
    for outsider in (None, foreign):
        assert listing(base, org, outsider) == []
        api(base, exact(source), DENIED, outsider)
        api(base, blob, DENIED, outsider)
    api(base, exact(source, '/fork'), DENIED, foreign,
        dict(target_org_slug=other, target_project_slug='default'))
    api(base, 'export', 403, foreign, dict(org_slug=org))

    # The same name/version is free in another project, but only once.
    fork = dict(target_org_slug=org, target_project_slug='copy', new_name=source['name'],
                new_version=source['version'], create_only=True)
    _, copy = race(bases, writers, exact(source, '/fork'), [fork, fork])
    assert copy['project_id'] == project['id'] and copy['digest'] == digest
    assert copy['forked_from_release_id'] == source['release_id'] != copy['release_id']
    withdraw = exact(source, '/withdraw')
    pin = dict(expected_project_id=source['project_id'])
    for scope in ('read', 'write'):
        token = api(base, 'tokens', 201, owner, dict(label=scope, scopes=[scope]))['token']
        api(base, withdraw, 403, token, pin)
    api(base, withdraw, 401, None, pin)
    api(base, withdraw, DENIED, foreign, pin)
    api(base, 'components/' + digest + '/withdraw', 400, owner, pin)
    api(base, withdraw, (400, 422), owner, {})
    api(base, withdraw, 403, owner, dict(expected_project_id=project['id']))
    assert api(base, exact(source), token=second)['component'] == source
    api(base, withdraw, 403, second, pin)  # Existing writers did not gain withdrawal.
    curator = api(base, 'tokens', 201, owner, dict(label='curator', scopes=['read', 'withdraw']))['token']
    api(base, withdraw, 200, curator, pin)
    denied_source(base, source, owner, org)
    assert listing(base, org, owner) == [copy]
    remaining = api(base, exact(copy), token=owner)
    assert remaining['component'] == copy
    assert [edge['release_id'] for edge in remaining['lineage']] == [copy['release_id']]
    assert api(base, blob, token=owner) == base64.b64decode(request['wasm_base64'])
    # The destination stays occupied even after withdrawal, for both write paths.
    api(base, 'components', 409, owner, requests[1 - winner])
    api(base, exact(copy, '/fork'), 409, owner, dict(fork, target_project_slug='default'))
    api(base, exact(copy, '/withdraw'), 200, owner, dict(expected_project_id=project['id']))

    bundle = api(base, 'export', token=owner, body=dict(org_slug=org))
    assert bundle['components'] == [source, copy]
    assert bundle['blobs'] == [dict(digest=digest, bytes_base64=request['wasm_base64'])]
    assert [(e['kind'], e['payload']['release_id']) for e in bundle['truth_events']] == [
        ('component.published', source['release_id']), ('component.forked', copy['release_id']),
        ('component.withdrawn', source['release_id']), ('component.withdrawn', copy['release_id'])]
    state = (owner, bundle)
    check_restart(base, state)

    # Unrelated bytes: an old client may still append duplicate coordinates.
    api(base, 'projects', 201, foreign, dict(org_slug=other, slug='open', visibility='public'))
    legacy = publish(other, b'c', 'open')
    first, last = [api(base, 'components', 201, foreign, legacy)['component'] for _ in range(2)]
    assert first['release_id'] != last['release_id']
    old_fork = dict(target_org_slug=other, target_project_slug='open',
                    new_name=first['name'], new_version=first['version'])
    api(base, exact(first, '/fork'), 201, foreign, old_fork)
    api(base, exact(first, '/withdraw'), 403, foreign, dict(expected_project_id=first['project_id']))
    assert api(base, exact(first))['component'] == first
    return state


def check_restart(base, state):
    """Check denial and retained history, including after reopening the same store."""
    owner, bundle = state
    org = bundle['org']['slug']
    assert listing(base, org, owner) == []
    for release in bundle['components']:
        denied_source(base, release, owner, org)
    digest = bundle['blobs'][0]['digest']
    api(base, 'components/' + digest, DENIED, owner)
    api(base, 'blobs/' + digest, DENIED, owner)
    api(base, 'components', 409, owner, dict(publish(org, b'd'), create_only=True))
    exported = api(base, 'export', token=owner, body=dict(org_slug=org))
    for key in ('components', 'blobs'):
        assert exported[key] == bundle[key], key
    # A destination assigns its own sequence numbers. Compare everything else in order.
    def history(snapshot):
        return [dict(event, seq=None) for event in snapshot['truth_events']]

    assert history(exported) == history(bundle)


def check_restore(base, state, admin):
    """Import into a fresh disposable registry and verify with a new tenant token."""
    _, bundle = state
    receipt = api(base, 'import', admin=admin, body=dict(bundle=bundle, issue_admin_token=True))
    check_restart(base, (receipt['token'], bundle))


@contextmanager
def service(cli, root, admin):
    root.mkdir(exist_ok=True)
    env = {k: os.environ[k] for k in ('SystemRoot', 'WINDIR', 'PATH') if k in os.environ}
    env.update(HOME=str(root), USERPROFILE=str(root), TEMP=str(root), TMP=str(root), LOOP_CLOUD_ADMIN_TOKEN=admin)
    with subprocess.Popen([cli, 'cloud', 'serve', '--bind', '127.0.0.1:0', '--data-dir', root],
                          cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.PIPE, text=True) as child:
        try:
            ready = queue.Queue()
            threading.Thread(target=lambda: ready.put(child.stderr.readline()), daemon=True).start()
            match = re.search(r'listening on (http://127\.0\.0\.1:\d+)', ready.get(timeout=25))
            if not match:
                raise RuntimeError('local registry did not start')
            yield match[1]
        finally:
            if child.poll() is None:
                child.terminate()
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()


if __name__ == '__main__':
    if len(sys.argv) != 2 or not __debug__:
        raise SystemExit('usage: python deploy/test-private-releases.py LOOP_BINARY (assertions required)')
    cli = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix='loop-private-releases-') as home:
        root = Path(home).resolve()
        operator, fresh = secrets.token_hex(24), secrets.token_hex(24)
        with service(cli, root / 'live', operator) as a, service(cli, root / 'live', operator) as b:
            state = exercise(a, operator, peer=b)
            owner, pins = active_component(a, operator)
        with service(cli, root / 'live', operator) as restarted:
            check_restart(restarted, state)
            check_active(restarted, owner, state[0], pins)
            bundle = api(restarted, 'export', token=owner, body=dict(org_slug='active'))
        with service(cli, root / 'fresh', fresh) as restored:
            check_restore(restored, state, fresh)
            receipt = api(restored, 'import', admin=fresh, body=dict(bundle=bundle, issue_admin_token=True))
            check_active(restored, receipt['token'], tenant(restored, fresh, 'outsider'), pins)
    print('Private release races, tenant isolation, withdrawal, restart and restore passed.')

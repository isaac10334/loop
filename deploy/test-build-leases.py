"""Exercise two local API processes, lease expiry, same-key recovery and cold rollback.

Requires a built Loop CLI and Python 3.11+. No compiler, external accounts or
existing data. The only direct database operations are independent reads.
"""
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from urllib.error import HTTPError
from urllib.request import build_opener, ProxyHandler, Request


@contextmanager
def service(cli, root):
    env = {k: v for k, v in os.environ.items() if not k.startswith('LOOP_CLOUD_')}
    env.update(HOME=str(root), USERPROFILE=str(root))
    child = subprocess.Popen([cli, 'cloud', 'serve', '--bind', '127.0.0.1:0', '--data-dir', root],
                             cwd=root, env=env, stdout=subprocess.DEVNULL,
                             stderr=subprocess.PIPE, text=True)
    try:
        ready = queue.Queue()
        threading.Thread(target=lambda: ready.put(child.stderr.readline()), daemon=True).start()
        match = re.search(r'listening on (http://127\.0\.0\.1:\d+)', ready.get(timeout=25))
        if not match:
            raise RuntimeError('local registry did not start')
        yield match[1] + '/api/v1/'
    finally:
        if child.poll() is None:
            child.terminate()
        child.wait(timeout=10)
        child.stderr.close()


def api(base, route, expected, token=None, body=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    request = Request(base + route, data=json.dumps(body).encode() if body is not None else None, headers=headers)
    try:
        response = build_opener(ProxyHandler({})).open(request, timeout=10)
    except HTTPError as e:
        response = e
    with response:
        assert response.code == expected, (route, response.code, expected)
        if response.headers.get_content_type() == 'application/wasm':
            return response.read()
        return json.load(response)


def proof(cli, home):
    root = home / 'live'
    root.mkdir()
    wasm = b'\0asm\x01\0\0\0\0\x02\x01x'
    digest = hashlib.sha256(wasm).hexdigest()
    request = dict(org_slug='studio', project_slug='default', idempotency_key='build-1',
                   source_name='library', wit_world='world', requested_capabilities=['read'],
                   wasm_base64=base64.b64encode(wasm).decode())
    with service(cli, root) as a, closing(sqlite3.connect((root / 'cloud.sqlite').as_uri() + '?mode=ro', uri=True)) as db:
        def counts():
            return db.execute('SELECT (SELECT count(*) FROM build_jobs), '
                              '(SELECT count(*) FROM components), (SELECT count(*) FROM truth_events)').fetchone()

        owner = api(a, 'orgs', 201, body=dict(slug='studio', display_name='Studio'))['token']
        foreign = api(a, 'orgs', 201, body=dict(slug='other', display_name='Other'))['token']
        for scope in ('read', 'build', 'write'):
            token = api(a, 'tokens', 201, owner, dict(label=scope, scopes=[scope]))['token']
            api(a, 'builds', 403, token, request)
        api(a, 'builds', 403, foreign, request)
        api(a, 'builds', 400, owner, dict(request, wasm_base64='invalid'))
        assert counts() == (0, 0, 0)
        # Fail after claim, before publication. No process pause or fake clock.
        path = root / 'blobs' / digest[:2] / digest[2:4] / digest
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b'corrupt')
        api(a, 'builds', 422, owner, request)
        job, = api(a, 'builds', 200, owner)['jobs']
        assert (job['status'], job['lease_generation']) == ('running', 1)
        assert 'attempt' not in job and not job['artifact_digest'] and counts() == (1, 0, 0)
        route = 'builds/' + job['id']
        with service(cli, root) as b:
            assert api(a, route, 200, owner)['job'] == job == api(b, route, 200, owner)['job']
            api(b, route, 404, foreign)
            api(b, route + '/cancel', 404, foreign, {})
            for diff in (dict(source_name='new'), dict(requested_capabilities=[]), dict(wasm_base64='AGFzbQEAAAA=')):
                api(b, 'builds', 409, owner, dict(request, **diff))
            path.write_bytes(wasm)
            assert api(b, 'builds', 200, owner, request)['job'] == job
            remaining = db.execute('SELECT expires_ms FROM build_jobs').fetchone()[0] / 1000 - time.time()
            assert 0 < remaining <= 31
            print('Startup and retry preserved generation 1. Waiting for actual expiry:', round(remaining, 2), flush=True)
            time.sleep(remaining + .1)
            assert api(b, route, 200, owner)['job'] == job  # reads cannot reclaim
            recovered = api(b, 'builds', 200, owner, request)
            result = recovered['job']
            assert recovered['idempotent_hit'] and result['id'] == job['id']
            assert result['status'] == 'succeeded' and result['lease_generation'] == 2
            assert result['artifact_digest'] == digest and path.read_bytes() == wasm
            with ThreadPoolExecutor(4) as pool:
                replies = list(pool.map(lambda url: api(url, 'builds', 200, owner, request), [a, b] * 8))
            assert all(r == recovered for r in replies)
            assert counts() == (1, 1, 1)
            provenance = json.loads(db.execute('SELECT provenance_json FROM components').fetchone()[0])
            assert provenance == dict(build_job_id=job['id'], lease_generation=2)
            release, = api(b, 'components', 200, owner)['components']
            assert release['digest'] == digest
            print('B recovered generation 2. 16 retries: one job, one release, one event.', digest)
    # Take a cold snapshot after both writers and the SQLite reader have closed.
    snapshot = shutil.copytree(root, home / 'snapshot')
    with service(cli, root) as c:
        assert api(c, 'builds', 200, owner, request) == recovered
        single = api(c, 'builds', 201, owner, dict(request, idempotency_key='build-2'))
        assert not single['idempotent_hit'] and single['job']['status'] == 'succeeded'
        assert single['job']['lease_generation'] == 1 and single['job']['id'] != job['id']
        print('Restart replay and independent single-instance publication passed.')

    blob = 'blobs/' + digest
    mismatched = shutil.copytree(snapshot, home / 'mismatched')
    (mismatched / path.relative_to(root)).write_bytes(b'corrupt')
    with service(cli, mismatched) as bad:
        assert api(bad, route, 200, owner)['job'] == result
        api(bad, blob, 422, owner)

    restored = shutil.copytree(snapshot, home / 'restored')
    with service(cli, restored) as cold:
        assert api(cold, 'builds', 200, owner)['jobs'] == [result]
        api(cold, 'builds/' + single['job']['id'], 404, owner)
        assert api(cold, 'orgs', 200, foreign)['org']['slug'] == 'other'
        api(cold, blob, 403, foreign)
        assert api(cold, blob, 200, owner) == wasm
        assert api(cold, 'builds', 200, owner, request) == recovered
        assert api(cold, 'components', 200, owner)['components'] == [release]
        print('Cold rollback preserved private bytes and replay identity without the later build.')


if __name__ == '__main__':
    if len(sys.argv) != 2 or not __debug__:
        raise SystemExit('usage: python deploy/test-build-leases.py LOOP_BINARY (assertions required)')
    with tempfile.TemporaryDirectory(prefix='loop-build-proof-') as home:
        proof(Path(sys.argv[1]).resolve(strict=True), Path(home).resolve())

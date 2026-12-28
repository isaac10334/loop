"""Local integration proof, no existing buckets, credentials or fixed host ports.

Uses the local Docker engine, Python 3.11+, curl with SigV4, and a built loop CLI.
Only the containers created by this run are stopped. No tenant code is executed.
"""
import base64
from contextlib import contextmanager, ExitStack
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import runpy
import secrets
import subprocess as sp
import sys
import tempfile
import threading
import time
from urllib.error import HTTPError
from urllib.request import build_opener, ProxyHandler, Request

from registry_inventory import verify_restore

PG = 'postgres@sha256:32d89e53fae4fdd5b1dfc4d5b3bab30ddc63bc11828467ac89f80e4fcb9ae585'
SEAWEED = 'chrislusf/seaweedfs@sha256:10fa7df90911dd83439f4d3d792a1c5c6c630121cb2094ba209f42d4b0ca975d'
CLI = Path(sys.argv[1]).resolve(strict=True)
# Optionally exercise the same proof with a reviewed, locally loaded MinIO image.
MINIO = sys.argv[2] if len(sys.argv) == 3 else None
if len(sys.argv) > 3 or (MINIO is not None and not re.fullmatch('sha256:[0-9a-f]{64}', MINIO)):
    raise SystemExit('usage: test-managed.py LOOP_BINARY [LOCAL_MINIO_IMAGE_ID]')
BUCKET = 'proof-registry'
HTTP = build_opener(ProxyHandler({}))


def docker(*args, data=None, env=None):
    return sp.run(['docker', *args], check=True, capture_output=True, text=True,
                  timeout=90, input=data, env=env).stdout.strip()


@contextmanager
def container(image, port, environment, *cmd):
    label = 'loop-proof-' + secrets.token_hex(12)
    cid = docker('run', '-d', '--rm', '--name', label, '--label', 'loop.proof=' + label,
                 '-p', f'127.0.0.1::{port}', *[f'--env={k}' for k in environment],
                 image, *cmd, env={**os.environ, **environment})
    if not re.fullmatch('[0-9a-f]{64}', cid):
        raise RuntimeError('Unexpected container identifier')
    try:
        def bound():
            nonlocal address
            address = docker('port', cid, f'{port}/tcp')
            return bool(address)
        address = ''
        until(bound)
        assert re.fullmatch(r'127\.0\.0\.1:\d+', address), address
        yield cid, address
    finally:
        if docker('ps', '-aq', '--no-trunc', '--filter', 'label=loop.proof=' + label) == cid:
            docker('rm', '-fv', cid)


def until(check):
    deadline = time.monotonic() + 45
    while not check():
        if time.monotonic() > deadline:
            raise RuntimeError('Disposable backing service not ready')
        time.sleep(0.3)


def api(url, path, status=200, token=None, body=None, admin=None, method=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    if admin:
        headers['X-Loop-Admin-Token'] = admin
    payload = json.dumps(body).encode() if body is not None else None
    try:
        response = HTTP.open(Request(url + path, data=payload, headers=headers, method=method), timeout=25)
    except HTTPError as err:
        response = err
    with response:
        assert response.status == status, (path, response.status, status)
        if status >= 400:
            return None
        return response.read() if '/blobs/' in path else json.load(response)


class Backends:
    def __init__(self, stack):
        self.operator = secrets.token_hex(24)
        self.key, self.secret = secrets.token_hex(10), secrets.token_hex(20)
        password = secrets.token_hex(24)
        self.pg, pg = stack.enter_context(container(PG, 5432, {'POSTGRES_PASSWORD': password}))
        if MINIO:
            self.object_server, s3 = stack.enter_context(container(MINIO, 9000,
                {'MINIO_ROOT_USER': self.key, 'MINIO_ROOT_PASSWORD': self.secret}, 'server', '/data'))
        else:
            self.object_server, s3 = stack.enter_context(container(SEAWEED, 8333,
                {'AWS_ACCESS_KEY_ID': self.key, 'AWS_SECRET_ACCESS_KEY': self.secret},
                'mini', '-dir=/data', '-ip=127.0.0.1', '-ip.bind=0.0.0.0', '-admin.ui=false', '-master.volumeSizeLimitMB=64'))
        self.bucket = f'http://{s3}/{BUCKET}'
        self.env = dict(LOOP_CLOUD_DB_URL=f'postgres://postgres:{password}@{pg}/postgres?sslmode=disable',
                        LOOP_CLOUD_BLOB_STORE=f's3://{BUCKET}/proof', LOOP_CLOUD_S3_ENDPOINT=f'http://{s3}',
                        LOOP_CLOUD_S3_REGION='us-east-1', LOOP_CLOUD_ADMIN_TOKEN=self.operator,
                        LOOP_CLOUD_S3_ACCESS_KEY_ID=self.key, LOOP_CLOUD_S3_SECRET_ACCESS_KEY=self.secret)
        until(lambda: sp.run(['docker', 'exec', self.pg, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'],
                             capture_output=True, timeout=8).returncode == 0)
        until(lambda: self.signed('', 'PUT').returncode == 0)
        assert self.signed('', 'GET', wrong=True).returncode != 0, 'S3 did not enforce credentials'

    def signed(self, path, method, wrong=False, data=None):
        # Temporary credentials via stdin, never a shell, profile or URL.
        creds = 'user = "' + self.key + ':' + ('wrong' if wrong else self.secret) + '"\n'
        args = ['curl', '-q', '--config', '-', '--aws-sigv4', 'aws:amz:us-east-1:s3', '--noproxy', '*',
                '--silent', '--fail', '--max-time', '4', '-X', method]
        if data:
            args += ['--data-binary', data]
        return sp.run([*args, self.bucket + path], input=creds.encode(), capture_output=True, timeout=6)

    def sql(self, query):
        return docker('exec', self.pg, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-c', query)

    @contextmanager
    def service(self, *, reject=False, **overrides):
        with tempfile.TemporaryDirectory(prefix='loop-empty-') as home:
            env = {k: v for k, v in os.environ.items() if not k.startswith('LOOP_CLOUD_')}
            env.update(self.env, HOME=home, USERPROFILE=home)
            env.update(overrides)
            child = sp.Popen([str(CLI), 'cloud', 'serve', '--bind', '127.0.0.1:0', '--data-dir', home],
                             env=env, cwd=home, stdout=sp.DEVNULL, stderr=sp.PIPE, text=True)
            try:
                lines = queue.Queue()
                threading.Thread(target=lambda: lines.put(child.stderr.readline()), daemon=True).start()
                first = lines.get(timeout=35)
                m = re.search(r'listening on (http://127\.0\.0\.1:\d+)', first)
                if reject:
                    assert not m and child.wait(timeout=10) != 0, 'unexpected startup'
                    msg = first + child.stderr.read()
                    assert 'panic' not in msg.lower() and self.secret not in msg and self.operator not in msg
                    assert reject in msg, f'Expected rejection: {reject}'
                    yield None
                else:
                    if not m:
                        raise RuntimeError('Registry startup failed: ' + first.split('://')[0][:130])
                    assert api(m[1], '/healthz')['storage'] == {'db': 'postgres', 'blobs': 's3-cas'}
                    yield m[1]
            finally:
                if child.poll() is None:
                    child.terminate()
                child.wait(timeout=10)
                child.stderr.close()
            assert not list(Path(home).rglob('*')), 'managed mode wrote local state'


def check_reader_role(pg):
    # Disposable cluster only. Use the production policy and startup query verbatim.
    deploy = Path(__file__).resolve().parent
    setup = (deploy / 'registry-reader.sql').read_text(encoding='utf-8')
    guard = (deploy.parent / 'crates/loop-cloud/src/db/pg/reader.sql').read_text(encoding='utf-8')

    def sql(text):
        return docker('exec', '-i', pg, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
                      '-U', 'postgres', '-d', 'postgres', data=text)

    sql("SET loop.reader_database='postgres';\n" + setup)
    assert sql('BEGIN READ ONLY;\n' + guard) == 'f'
    probe = 'SET SESSION AUTHORIZATION loop_reader; BEGIN READ ONLY;\n' + guard
    assert sql(probe) == 't'
    for drift, restore in [
        ('GRANT SELECT (token_hash) ON api_tokens TO loop_reader',
         'REVOKE SELECT (token_hash) ON api_tokens FROM loop_reader'),
        ('GRANT SELECT ON truth_events TO PUBLIC', 'REVOKE SELECT ON truth_events FROM PUBLIC'),
        ('GRANT UPDATE (name) ON components TO loop_reader', 'REVOKE UPDATE (name) ON components FROM loop_reader'),
        ('ALTER TABLE projects DISABLE ROW LEVEL SECURITY', 'ALTER TABLE projects ENABLE ROW LEVEL SECURITY'),
        ('GRANT TEMPORARY ON DATABASE postgres TO loop_reader', 'REVOKE TEMPORARY ON DATABASE postgres FROM loop_reader'),
    ]:
        sql(drift)
        try:
            assert sql(probe) == 'f'
        finally:
            sql(restore)
        assert sql(probe) == 't'


def proof():
    data = b'\0asm\x01\0\0\0\0\x02\x01x'
    digest = hashlib.sha256(data).hexdigest()
    key = f'/proof/sha256/{digest[:2]}/{digest[2:4]}/{digest}'
    blob = '/api/v1/blobs/' + digest
    releases = '/api/v1/components'
    org = {'slug': 'studio', 'display_name': 'Studio'}
    publish = dict(org_slug='studio', project_slug='default', name='fixture', version='1.0.0',
                   wit_world='example:demo/test@1.0.0', wasm_base64=base64.b64encode(data).decode(), expected_sha256=digest)
    with ExitStack() as stack:
        stores = Backends(stack)
        print('PostgreSQL 16 and authenticated', 'MinIO' if MINIO else 'SeaweedFS S3', 'ready', flush=True)
        for reason, setting in [
            ('invalid database URL', dict(LOOP_CLOUD_DB_URL='invalid')),
            ('S3 settings require', dict(LOOP_CLOUD_BLOB_STORE='local://bad', LOOP_CLOUD_DB_URL='sqlite://bad')),
            ('pair SQLite', dict(LOOP_CLOUD_BLOB_STORE=f's3://{BUCKET}', LOOP_CLOUD_DB_URL='sqlite://bad')),
            ('invalid S3 endpoint', dict(LOOP_CLOUD_BLOB_STORE=f's3://{BUCKET}/../bad')),
            ('invalid S3 endpoint', dict(LOOP_CLOUD_BLOB_STORE=f's3://{BUCKET}?endpoint=ignored')),
            ('S3 operation failed', dict(LOOP_CLOUD_S3_SECRET_ACCESS_KEY='invalid')),
            ('requires LOOP_CLOUD_S3_REGION', dict(LOOP_CLOUD_S3_REGION='')),
            ('PostgreSQL operation failed', dict(LOOP_CLOUD_DB_URL='postgres://user:unused@127.0.0.1:1/disabled')),
            ('S3 operation failed', dict(LOOP_CLOUD_S3_ENDPOINT='http://127.0.0.1:1')),
        ]:
            with stores.service(reject=reason, **setting):
                pass
        # Test adoption against the real v1 schema in a separate database.
        stores.sql('CREATE DATABASE legacy')
        legacy = stores.env['LOOP_CLOUD_DB_URL'].replace('/postgres?', '/legacy?')
        migration = Path(__file__).resolve().parents[1] / 'crates/loop-cloud/migrations/postgres/001_initial.up.sql'
        def legacy_sql(query):
            return docker('exec', '-i', stores.pg, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres',
                          '-d', 'legacy', data=query)
        legacy_sql(migration.read_text(encoding='utf-8') + "\nINSERT INTO orgs VALUES ('org', 'legacy', 'Legacy', 1);")
        with stores.service(reject='populated unmarked registry', LOOP_CLOUD_DB_URL=legacy):
            pass
        assert legacy_sql("SELECT to_regclass('loop_registry_schema') IS NULL") == 't'
        assert legacy_sql('SELECT count(*) FROM orgs') == '1'
        with stores.service() as a:
            with stores.service(reject='another registry owns'):
                pass  # No second API session while the first holds the database.
            api(a, '/api/v1/orgs', 403, body=org)
            owner = api(a, '/api/v1/orgs', 201, body=org, admin=stores.operator)['token']
            other = api(a, '/api/v1/orgs', 201, body={**org, 'slug':'foreign'}, admin=stores.operator)['token']
            assert len(api(a, '/api/v1/orgs', token=owner)['projects']) == 1
            stores.sql("""INSERT INTO projects(id,org_id,slug,visibility,description,created_at)
                SELECT 'large-'||n, o.id, 'large-'||n, 'private', repeat('x',1000000), 1
                FROM orgs o, generate_series(1,9) AS n WHERE o.slug='foreign'""")
            api(a, '/api/v1/orgs', 400, other)  # aggregate > 8 MiB; never truncate
            api(a, '/api/v1/export', 400, other, {'org_slug':'foreign'})
            stores.sql("""INSERT INTO projects(id,org_id,slug,visibility,created_at)
                SELECT 'many-'||n, o.id, 'many-'||n, 'private', 1
                FROM orgs o, generate_series(1,1000) AS n WHERE o.slug='studio'""")
            api(a, '/api/v1/orgs', 400, owner)  # 1,001 projects, small bodies
            assert len(api(a, '/api/v1/export', token=owner, body={'org_slug':'studio'})['projects']) == 1001
            client = api(a, '/api/v1/tokens', 201, owner, {'label':'reader','scopes':['read']})
            original = api(a, releases, 201, owner, publish)['component']
            assert original['digest'] == digest
            api(a, blob, 403, other)
            assert api(a, blob, 200, client['token']) == data
            fork = api(a, releases + '/' + digest + '/fork?release_id=' + original['release_id'], 201, owner,
                       {'target_org_slug':'studio','target_project_slug':'default'})['component']
            assert fork['forked_from_release_id'] == original['release_id']
            assert stores.sql('SELECT COUNT(*) FROM components') == '2'
            assert stores.sql('SELECT COUNT(*) FROM truth_events') == '2'
            assert stores.signed(key, 'GET').stdout == data
            assert stores.sql('SELECT version FROM loop_registry_schema') == '2'
            api(a, '/api/v1/tokens/' + client['token_id'], token=owner, method='DELETE')
            api(a, blob, 401, client['token'])
            api(a, '/api/v1/builds', 403, owner, {'org_slug':'studio', 'project_slug':'default',
                'idempotency_key':'deny', 'source_name':'fixture', 'wit_world':'test'})
            assert stores.sql('SELECT count(*) FROM build_jobs') == '0'
            stores.sql('ALTER TABLE components DROP CONSTRAINT release_project')
            api(a, '/healthz', 500)
            stores.sql('ALTER TABLE components ADD CONSTRAINT release_project FOREIGN KEY (org_id, project_id, visibility) REFERENCES projects(org_id, id, visibility)')
            stores.sql('ALTER TABLE api_tokens ALTER COLUMN scopes_json TYPE json USING scopes_json::json')
            api(a, '/healthz', 500)
            stores.sql('ALTER TABLE api_tokens ALTER COLUMN scopes_json TYPE jsonb USING scopes_json::jsonb')
            api(a, '/healthz')
            stores.sql('ALTER TABLE truth_events RENAME TO old_events')
            api(a, '/healthz', 500)
        with stores.service(reject='PostgreSQL operation failed'):
            pass
        stores.sql('ALTER TABLE old_events RENAME TO truth_events')
        with stores.service(reject='incompatible registry schema or S3 namespace', LOOP_CLOUD_BLOB_STORE=f's3://{BUCKET}/other'):
            pass
        with stores.service() as b:
            assert api(b, blob, token=owner) == data
            assert api(b, releases + '?q=fixture', token=owner)['components'] == [fork, original]
            bundle = api(b, '/api/v1/export', token=owner, body={'org_slug':'studio'})
            assert len(bundle['blobs']) == 1 and len(bundle['truth_events']) == 2
            assert stores.signed(key, 'PUT', data='corrupt').returncode == 0
            api(b, blob, 422, owner)
            api(b, releases, 422, owner, publish)  # conditional PUT must not overwrite corruption
            assert stores.signed(key, 'GET').stdout == b'corrupt'
            docker('stop', '-t', '1', stores.object_server)
            api(b, '/healthz', 500)
            api(b, releases, 500, owner, publish)
            assert stores.sql('SELECT COUNT(*) FROM components') == '2'
        check_reader_role(stores.pg)
        print('A -> empty B: two releases, one verified blob; corruption, outage and unsafe reader roles rejected', flush=True)
    with ExitStack() as stack:
        fresh = Backends(stack)
        with fresh.service() as c:
            restored = 'lc_' + secrets.token_hex(32)
            restore = {'bundle':bundle,'issue_admin_token':{'sha256': hashlib.sha256(restored.encode()).hexdigest()}}
            api(c, '/api/v1/import', 403, body=restore, admin=stores.operator)
            assert not api(c, '/api/v1/import', body=restore, admin=fresh.operator).get('token')
            api(c, '/api/v1/import', 409, body=restore, admin=fresh.operator)
            api(c, blob, 401, owner)
            # A valid destination tenant must not inherit access to restored bytes.
            unrelated = api(c, '/api/v1/orgs', 201, body={**org, 'slug':'unrelated'}, admin=fresh.operator)['token']
            assert len(api(c, '/api/v1/orgs', token=unrelated)['projects']) == 1
            api(c, blob, 403, unrelated)
            listing = api(c, releases, token=restored)['components']
            assert listing == [fork, original]
            assert api(c, blob, token=restored) == data == fresh.signed(key, 'GET').stdout
            recovered = api(c, '/api/v1/export', token=restored, body={'org_slug':'studio'})
            verify_restore(bundle, recovered, listing)
            private = runpy.run_path(str(Path(__file__).with_name('test-private-releases.py')))
            withdrawn = private['exercise'](c, admin=fresh.operator)
        with fresh.service() as restarted:
            private['check_restart'](restarted, withdrawn)
        check_reader_role(fresh.pg)
    with ExitStack() as stack:
        fresh = Backends(stack)
        with fresh.service() as c:
            private['check_restore'](c, withdrawn, admin=fresh.operator)
            assert fresh.sql('SELECT version FROM loop_registry_schema') == '3'
            docker('stop', '-t', '1', fresh.pg)
            api(c, '/healthz', 500)
            api(c, blob, 500, restored)
    print('Fresh PostgreSQL + S3 restore, identity, credentials and outage checks passed:', digest)


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('Run without -O; assertions are required')
    endpoint = os.getenv('DOCKER_HOST') or docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')
    if not endpoint.startswith(('npipe://', 'unix://')):
        raise RuntimeError('Use a local Docker engine, not a remote context')
    if MINIO:
        assert docker('image', 'inspect', MINIO, '--format', '{{.Id}}') == MINIO
    proof()

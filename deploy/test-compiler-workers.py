#!/usr/bin/env python3
"""Disposable Windows two-worker rehearsal. Run from the repository root.

Requires an empty, exclusive, pre-provisioned PostgreSQL database and S3 bucket/
prefix. Storage configuration comes from LOOP_CLOUD_* environment variables;
--disposable confirms the operator owns both stores and accepts permanent writes.
All executable/tool paths must be absolute and trusted. No cleanup of stores occurs.
"""
import argparse
import contextlib
import hashlib
import http.client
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
import time
from urllib.parse import urlsplit

STORAGE = ('LOOP_CLOUD_DB_URL', 'LOOP_CLOUD_BLOB_STORE', 'LOOP_CLOUD_S3_ENDPOINT',
           'LOOP_CLOUD_S3_REGION', 'LOOP_CLOUD_S3_ACCESS_KEY_ID', 'LOOP_CLOUD_S3_SECRET_ACCESS_KEY')
COMPILATIONS = '/api/v1/compilations'
COMPILER = '/api/v1/compiler/'
EXPECTED = '0357b75a16f3504cc64f83651b5be511a478dc8f74dedba285bacd18fd37eb3c'


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def validate_storage(env):
    require(all(env.get(k) and not any(ord(c) < 32 or ord(c) == 127 for c in env[k]) for k in STORAGE), 'missing or invalid storage configuration')
    db = env['LOOP_CLOUD_DB_URL']
    # Only allow the local exercise's exact TLS opt-out. No endpoint overrides.
    require(re.fullmatch(r'postgres(?:ql)?://[^/@?#\\\s]+@127\.0\.0\.1:[1-9][0-9]{0,4}/[A-Za-z0-9_-]+(?:\?sslmode=disable)?', db) is not None, 'invalid PostgreSQL URL')
    parsed = urlsplit(db)
    require(parsed.hostname == '127.0.0.1' and 1 <= parsed.port <= 65535, 'invalid PostgreSQL endpoint')
    endpoint = env['LOOP_CLOUD_S3_ENDPOINT']
    match = re.fullmatch(r'http://127\.0\.0\.1:([1-9][0-9]{0,4})', endpoint)
    require(match is not None and int(match.group(1)) <= 65535, 'invalid S3 endpoint')
    require(re.fullmatch(r's3://[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](?:/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*)?', env['LOOP_CLOUD_BLOB_STORE']) is not None, 'invalid S3 bucket/prefix')
    require(all(part not in ('.', '..') for part in env['LOOP_CLOUD_BLOB_STORE'][5:].split('/')), 'invalid S3 prefix')
    return {k: env[k] for k in STORAGE}


def file_arg(value):
    path = Path(value)
    if not path.is_absolute() or not path.is_file():
        raise argparse.ArgumentTypeError('must be an absolute existing file')
    return path.resolve(strict=True)


def clean_env(home):
    root = os.environ.get('SystemRoot')
    require(os.name == 'nt' and root and Path(root).is_absolute(), 'Windows SystemRoot required')
    return {'SystemRoot': root, 'WINDIR': root, 'PATH': str(Path(root) / 'System32') + ';' + root,
            'HOME': str(home), 'USERPROFILE': str(home), 'TEMP': str(home), 'TMP': str(home),
            'APPDATA': str(home), 'LOCALAPPDATA': str(home), 'RUST_LOG': 'warn'}


def api(base, route, status=200, token=None, admin=None, body=None):
    require(re.fullmatch(r'127\.0\.0\.1:[1-9][0-9]{0,4}', base) is not None and route.startswith('/'), 'invalid API target')
    headers = {'Content-Type': 'application/json'}
    if token: headers['Authorization'] = 'Bearer ' + token
    if admin: headers['X-Loop-Admin-Token'] = admin
    conn = http.client.HTTPConnection(base, timeout=20)
    try:
        conn.request('POST' if body is not None else 'GET', route,
                     None if body is None else json.dumps(body).encode(), headers)
        response = conn.getresponse()
        data = response.read(4 * 1024 * 1024 + 1)
        require(response.status == status and len(data) <= 4 * 1024 * 1024, 'unexpected API response')
        if status >= 400 or not data: return None
        return json.loads(data) if response.getheader('content-type', '').startswith('application/json') else data
    finally:
        conn.close()


def stop(proc):
    if proc.poll() is None:
        proc.kill()
    proc.wait(timeout=10)


def until(check, timeout=50):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = check()
        if result: return result
        time.sleep(.2)
    raise RuntimeError('timed out waiting for service transition')


def read_line(pipe, timeout):
    result = queue.Queue(maxsize=1)
    threading.Thread(target=lambda: result.put(pipe.readline(8193)), daemon=True).start()
    try: line = result.get(timeout=timeout)
    except queue.Empty: raise RuntimeError('process notification timed out') from None
    require(line and len(line) <= 8192 and line.endswith(b'\n'), 'invalid process notification')
    return line


@contextlib.contextmanager
def service(cli, home, storage, admin, tokens):
    env = {**clean_env(home), **storage, 'LOOP_CLOUD_ADMIN_TOKEN': admin,
           'LOOP_CLOUD_REHEARSAL_WORKERS': json.dumps(tokens)}
    proc = subprocess.Popen([str(cli), 'cloud', 'serve', '--bind', '127.0.0.1:0',
                             '--data-dir', str(home)], cwd=Path.cwd(), env=env,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    lines = queue.Queue(maxsize=1)
    def drain():
        for line in proc.stderr:
            match = re.search(rb'listening on http://(127\.0\.0\.1:[1-9][0-9]{0,4})\b', line)
            if match and lines.empty():
                try: lines.put_nowait(match.group(1).decode())
                except queue.Full: pass
    threading.Thread(target=drain, daemon=True).start()
    try:
        try: base = lines.get(timeout=35)
        except queue.Empty: raise RuntimeError('service did not start') from None
        require(proc.poll() is None and api(base, '/healthz')['storage'] == {'db': 'postgres', 'blobs': 's3-cas'}, 'unexpected storage backend')
        yield base
    finally:
        stop(proc)
        proc.stderr.close()


@contextlib.contextmanager
def worker(args, home, base, name, token, park=False):
    env = {**clean_env(home), 'LOOP_COMPILER_URL': 'http://' + base,
           'LOOP_COMPILER_WORKER': name, 'LOOP_COMPILER_TOKEN': token,
           'LOOP_WAT_WASMTIME': str(args.wasmtime), 'LOOP_WAT_PARSER': str(args.parser),
           'LOOP_WAT_DRIVER': str(args.driver)}
    runner = Path.cwd() / 'tooling/cloud-compiler/worker.ts'
    script = runner
    if park:
        script = home / 'park.ts'
        script.write_text('import { runWorker } from ' + json.dumps(runner.as_uri()) + ';\n'
                          'await runWorker({afterUpload:async (ref,digest)=>{'
                          'console.log(JSON.stringify({...ref,digest})); await new Promise(()=>{});}});\n', encoding='utf-8')
    proc = subprocess.Popen([str(args.bun), '--no-env-file', str(script)], cwd=Path.cwd(), env=env,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE if park else subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL)
    try:
        yield proc
    finally:
        stop(proc)
        if proc.stdout: proc.stdout.close()


def run(args, storage):
    root = Path.cwd()
    runner = root / 'tooling/cloud-compiler/worker.ts'
    fixture = root / 'crates/loop-cloud/tests/echo.wat'
    require(runner.is_file() and fixture.is_file(), 'run from a repository root containing compiler tooling')
    base_source = fixture.read_text(encoding='utf-8')
    marker = '      i32.const 0 local.get 0 i32.store'
    require(base_source.count(marker) == 1, 'unexpected fixture')
    source = base_source.replace(marker, '      local.get 1 if local.get 0 local.get 0 i32.load8_u i32.const 1 i32.add i32.store8 end\n' + marker)
    admin = secrets.token_hex(32)
    tokens = {name: secrets.token_hex(32) for name in ('alpha', 'bravo')}
    with tempfile.TemporaryDirectory(prefix='loop-worker-proof-') as folder:
        home = Path(folder)
        with service(args.cli, home, storage, admin, tokens) as base:
            owner = api(base, '/api/v1/orgs', 201, admin=admin, body={'slug': 'studio', 'display_name': 'studio'})['token']
            peer = api(base, '/api/v1/orgs', 201, admin=admin, body={'slug': 'foreign', 'display_name': 'foreign'})['token']
            job = api(base, COMPILATIONS, token=owner, body={'source': source, 'key': 'job', 'project': 'default'})
            require(job['status'] == 'queued' and job['source_sha256'] == hashlib.sha256(source.encode()).hexdigest(), 'unexpected initial job')
            path = COMPILATIONS + '/' + job['id']
            api(base, path, 404, token=peer)
            with worker(args, home, base, 'alpha', tokens['alpha'], True) as alpha:
                first = json.loads(read_line(alpha.stdout, 45))
                require(first['id'] == job['id'] and first['generation'] == 1 and first['digest'] == EXPECTED, 'unexpected first upload')
                first['worker'] = 'alpha'
                initial = api(base, path, token=owner)
                require(initial['status'] == 'uploaded', 'first attempt not parked after upload')
                api(base, path + '/output', 404, token=owner)
                with worker(args, home, base, 'bravo', tokens['bravo']) as bravo:
                    other = api(base, COMPILATIONS, token=peer, body={'source': base_source, 'key': 'job', 'project': 'default'})['id']
                    def peer_done():
                        require(alpha.poll() is None and bravo.poll() is None, 'worker exited early')
                        return api(base, COMPILATIONS + '/' + other, token=peer)['status'] == 'succeeded'
                    until(peer_done)
                    until(lambda: api(base, path, token=owner)['heartbeat_ms'] > initial['heartbeat_ms'])
                    alpha.kill(); alpha.wait(timeout=10)
                    def recovered():
                        require(bravo.poll() is None, 'recovery worker exited')
                        row = api(base, path, token=owner)
                        return row if row['status'] == 'succeeded' else None
                    win = until(recovered)
                    require(win['generation'] == 2 and win['digest'] == EXPECTED and win['settled'] == win['units'] == 1, 'unexpected recovery or settlement')
                    api(base, COMPILER + 'commit', 409, token=tokens['alpha'], body=first)
                    api(base, COMPILER + 'renew', 409, token=tokens['alpha'], body={k: v for k, v in first.items() if k != 'digest'})
                    require(hashlib.sha256(api(base, path + '/output', token=owner)).hexdigest() == EXPECTED, 'unexpected output')
                    api(base, path + '/output', 404, token=peer)
                    api(base, COMPILER + 'collect', 401, token=owner, body={})
                    require(api(base, COMPILER + 'collect', admin=admin, body={})['swept'] == 1, 'unexpected sweep count')
                    final = api(base, path, token=owner)
                    kinds = [event['kind'] for event in final['events']]
                    require(kinds == ['queued', 'claimed', 'uploaded', 'expired', 'claimed', 'uploaded', 'succeeded', 'stale-rejected'], 'unexpected event history')
                    require(final['settled'] == final['units'] == 1, 'unexpected final settlement')
        with service(args.cli, home, storage, admin, tokens) as base:
            require(api(base, path, token=owner) == final, 'restart changed result or ledger')
            require(hashlib.sha256(api(base, path + '/output', token=owner)).hexdigest() == EXPECTED, 'restart output mismatch')
            api(base, path, 404, token=peer)
    print('PASS: concurrent peer, kill/recovery, stale fencing, one settlement, sweep and cold restart')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--disposable', action='store_true', required=True, help='confirm exclusive disposable storage')
    for name in ('cli', 'bun', 'wasmtime', 'parser', 'driver'):
        parser.add_argument('--' + name, required=True, type=file_arg, help='absolute path to trusted ' + name)
    args = parser.parse_args()
    run(args, validate_storage(os.environ))


if __name__ == '__main__':
    try:
        main()
    except (Exception, KeyboardInterrupt):
        print('Rehearsal failed; no raw logs or credentials displayed.', file=sys.stderr)
        sys.exit(1)

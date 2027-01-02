"""Cold recovery and migration rollback. Run unprivileged in a fresh Linux network namespace."""
from contextlib import contextmanager
from http.client import HTTPConnection
import hashlib
import json
import os
from pathlib import Path
import runpy
import secrets
import select
import shutil
import socket
import stat
import subprocess as sp
import sys
import tempfile
import time
from xml.etree import ElementTree

from registry_inventory import verify_restore

HERE = Path(__file__).resolve().parent
private = runpy.run_path(str(HERE / 'test-private-releases.py'))
api = private['api']
origin = 'http://127.0.0.1:8788'
endpoint = 'http://127.0.0.1:8333'


@contextmanager
def process(root, args, env, **options):
    with sp.Popen(args, cwd=root, env=env, **options) as child:
        try:
            yield child
        finally:
            if child.poll() is None:
                child.terminate()
            try:
                child.wait(timeout=55)
            except sp.TimeoutExpired:
                child.kill()
                child.wait()
                raise


def wait(child, check):
    for _ in range(150):
        if child.poll() is not None:
            raise RuntimeError(f'early exit: {child.args[0]}')
        if check():
            return
        time.sleep(.2)
    raise TimeoutError(child.args[0])


class Stores:
    def __init__(self, prefix):
        self.prefix = prefix
        self.admin, self.key, self.secret = (secrets.token_hex(24) for _ in range(3))

    def signed(self, method, path='', wrong=False):
        return sp.run(['curl', '-q', '--config', '-', '--aws-sigv4', 'aws:amz:us-east-1:s3',
                       '--silent', '--fail', '--max-time', '3', '-X', method, endpoint + '/proof' + path],
                      input=f'user = "{self.key}:{"wrong" if wrong else self.secret}"\n'.encode(),
                      capture_output=True, timeout=5)

    @contextmanager
    def run(self, root, fresh=False):
        root.mkdir(exist_ok=True)
        pg = root / 'pg'
        env = dict(PATH=os.environ['PATH'], HOME=str(root), LD_LIBRARY_PATH=os.getenv('LD_LIBRARY_PATH', ''))
        if fresh:
            sp.run(['initdb', '-U', 'postgres', '-D', pg, '-A', 'trust'], cwd=root,
                   env=env, check=True, stdout=sp.DEVNULL, timeout=30)
        if fresh:
            (root / 'objects').mkdir()
        weed = ['weed', 'mini', '-dir=' + str(root / 'objects'), '-ip=127.0.0.1', '-ip.bind=127.0.0.1',
                '-admin.ui=false', '-idleTimeout=2', '-s3.idleTimeout=2', '-master.volumeSizeLimitMB=64', '-filer.localSocket=' + str(root / 'f.sock'),
                '-s3.localSocket=' + str(root / 's.sock')]
        with process(root, ['postgres', '-D', pg, '-h', '127.0.0.1', '-k', root], env,
                     stdout=sp.DEVNULL, stderr=sp.DEVNULL) as sql, process(
                root, weed, dict(env, AWS_ACCESS_KEY_ID=self.key, AWS_SECRET_ACCESS_KEY=self.secret),
                stdout=sp.DEVNULL, stderr=sp.DEVNULL) as s3:
            wait(sql, lambda: sp.run(['pg_isready', '-h', '127.0.0.1', '-U', 'postgres'],
                                     env=env, capture_output=True, timeout=5).returncode == 0)
            wait(s3, lambda: self.signed('PUT' if fresh else 'GET').returncode == 0)
            assert self.signed('GET', wrong=True).returncode == 22
            writer = dict(env, LOOP_CLOUD_ADMIN_TOKEN=self.admin, LOOP_CLOUD_BIND='127.0.0.1:8788',
                          LOOP_CLOUD_DB_URL='postgres://postgres:unused@127.0.0.1:5432/postgres?sslmode=disable',
                          LOOP_CLOUD_BLOB_STORE='s3://proof/' + self.prefix, LOOP_CLOUD_S3_ENDPOINT=endpoint,
                          LOOP_CLOUD_S3_REGION='us-east-1', LOOP_CLOUD_S3_ACCESS_KEY_ID=self.key,
                          LOOP_CLOUD_S3_SECRET_ACCESS_KEY=self.secret)
            with process(root, [binaries / 'loop-cloud-serve'], writer) as child:
                def healthy():
                    conn = HTTPConnection('127.0.0.1', 8788, timeout=5)
                    try:
                        conn.request('GET', '/healthz')
                        response = conn.getresponse()
                        return response.status == 200 and json.load(response)['storage'] == {
                            'db': 'postgres', 'blobs': 's3-cas'}
                    except ConnectionRefusedError:
                        return False
                    finally:
                        conn.close()
                wait(child, healthy)
                api(origin, 'orgs', 403, body=dict(slug='signup', display_name='Signup'))
                yield

    def inventory(self, owner, baseline, pins, foreign):
        source, fork, wasm = pins
        listing = private['listing'](origin, 'active', owner)
        assert verify_restore(baseline, export(owner), listing) == [source['digest']]
        private['check_active'](origin, owner, foreign, pins)
        digest = fork['digest']
        key = f'{self.prefix}/sha256/{digest[:2]}/{digest[2:4]}/{digest}'
        xml = ElementTree.fromstring(self.signed('GET').stdout)
        assert xml.findtext('{*}IsTruncated') == 'false'
        assert [node.text for node in xml.findall('.//{*}Key')] == [key]
        assert self.signed('GET', '/' + key).stdout == wasm


def export(owner):
    return api(origin, 'export', token=owner, body={'org_slug': 'active'})


def grant(owner):
    return api(origin, 'tokens', 201, owner, dict(label='desk', scopes=['read', 'write', 'withdraw']))['token']


def withdraw(owner, fork):
    api(origin, private['exact'](fork, '/withdraw'), 200, owner, dict(expected_project_id=fork['project_id']))
    api(origin, private['exact'](fork), private['DENIED'], owner)


def desk(root, token, releases, binding=None):
    # Independent client view with no saved login or ambient endpoint.
    cli = sp.run([binaries / 'loop', 'cloud', 'search', '--org', 'active'], cwd=root,
                 env=dict(PATH=os.environ['PATH'], HOME=str(root), LOOP_CLOUD_URL=origin, LOOP_CLOUD_TOKEN=token),
                 capture_output=True, check=True, timeout=15)
    assert sorted(json.loads(cli.stdout)['components'], key=lambda r: r['release_id']) == sorted(
        releases, key=lambda r: r['release_id'])
    first = releases[0]
    cert, key = root / 'cert.pem', root / 'key.pem'
    config = dict(db=str(root / 'desk.sqlite'), cert=str(cert), key=str(key), origin=origin,
                  token=token, registryOrgId=first['org_id'], registryProjectId=first['project_id'],
                  pins=[dict(releaseId=r['release_id'], digest=r['digest']) for r in releases])
    if binding:
        config['binding'] = binding
    else:
        sp.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                '-subj', '/CN=desk.test', '-addext', 'subjectAltName=DNS:desk.test',
                '-keyout', key, '-out', cert], check=True, stderr=sp.DEVNULL, timeout=15)
    env = dict(PATH=os.environ['PATH'], HOME=str(root), SSL_CERT_FILE=str(cert))
    with process(root, ['bun', '--no-env-file', str(Path(sys.argv[1]).resolve(strict=True))],
                 env, stdin=sp.PIPE, stdout=sp.PIPE, text=True) as child:
        child.stdin.write(json.dumps(config) + '\n')
        child.stdin.flush()

        if not select.select([child.stdout], [], [], 30)[0]:
            raise TimeoutError('desk startup')
        result = json.loads(child.stdout.readline())
        sp.run([sys.executable, HERE / 'desk/ready.py', 'desk.test'], env=env, check=True, timeout=15)
        child.communicate('stop\n', timeout=10)
        assert child.returncode == 0
        assert not binding or binding == result
        return result


def proof(root, paired=None):
    original, candidate = Stores('original'), Stores('candidate')
    backup, migrated = root / 'backup', root / 'migrated'
    with tempfile.TemporaryDirectory(dir=root) as directory:
        source = Path(directory)
        with original.run(source, fresh=True):
            fixture = {} if paired is None else dict(wasm=paired, world='example:paired/calculator@1.0.0')
            owner, pins = private['active_component'](origin, original.admin, **fixture)
            first, fork, _ = pins
            foreign = private['tenant'](origin, original.admin, 'foreign')
            if paired is None:
                service = grant(owner)
                binding = desk(source, service, [first, fork])
            else:
                assert all(pin['visibility'] == 'private' and pin['wit_world'] == fixture['world']
                           for pin in (first, fork))
            baseline = export(owner)
            original.inventory(owner, baseline, pins, foreign)
        shutil.copytree(source, backup, ignore=shutil.ignore_patterns('*.sock'))
    print('Source removed. Restoring cold copy.', flush=True)
    with tempfile.TemporaryDirectory(dir=root) as directory:
        restored = Path(directory)
        shutil.copytree(backup, restored, dirs_exist_ok=True)
        with original.run(restored):
            original.inventory(owner, baseline, pins, foreign)
            if paired is None:
                desk(restored, service, [first, fork], binding)
    shutil.copytree(backup, migrated, ignore=shutil.ignore_patterns('pg', 'objects'))
    with candidate.run(migrated, fresh=True):
        new = api(origin, 'import', admin=candidate.admin, body=dict(bundle=baseline, issue_admin_token=True))['token']
        api(origin, 'orgs', 401, owner)
        if paired is None:
            api(origin, 'orgs', 401, service)
        candidate.inventory(new, baseline, pins, private['tenant'](origin, candidate.admin, 'foreign'))
        if paired is None:
            replacement = grant(new)
            desk(migrated, replacement, [first, fork], binding)
            withdraw(new, fork)
            desk(migrated, replacement, [first], binding)
            changed = export(new)
            assert changed['truth_events'][:-1] == baseline['truth_events']
            event = changed['truth_events'][-1]
            assert event['kind'] == 'component.withdrawn' and event['payload']['release_id'] == fork['release_id']
    print('Candidate stopped and retained. Rolling back under freeze.', flush=True)
    rollback = shutil.copytree(backup, root / 'rollback')
    with original.run(rollback):
        original.inventory(owner, baseline, pins, foreign)
        if paired is not None:
            api(origin, 'orgs', 401, new)
            return  # No desk binding or withdrawal in the paired writer drill.
        api(origin, 'orgs', 401, replacement)
        withdraw(owner, fork)
        listing = private['listing'](origin, 'active', owner)
        reconciled = export(owner)
        # A new withdrawal gets its own timestamp and event hash. Preserve the original evidence.
        assert reconciled['truth_events'][:-1] == baseline['truth_events']
        replay = reconciled['truth_events'][-1]
        assert replay['kind'] == event['kind']
        assert replay['payload']['publisher_token_id'] != event['payload']['publisher_token_id']
        assert dict(replay['payload'], publisher_token_id=event['payload']['publisher_token_id']) == event['payload']
        verify_restore(dict(changed, truth_events=reconciled['truth_events']), reconciled, listing)
        desk(rollback, service, [first], binding)


# Pin the exact wasm-tools 1.263.0 wrapper independently of the transport.
ANSWER = 'bdd1b01f276add8b8c7b04f5143e8dbc3fd60f89068f8cfd3cf1d9a25e1a57ae'


def paired_component(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError('Expected a regular Component file')
        data = stream.read(269)
    if hashlib.sha256(data).hexdigest() != ANSWER:
        raise ValueError('Unexpected paired Component')
    return data


if __name__ == '__main__':
    paired = sys.argv[1:2] == ['--approve-paired']
    if (not __debug__ or len(sys.argv) != (4 if paired else 3) or os.getuid() == 0
            or socket.if_nameindex() != [(1, 'lo')]
            or any(Path('/proc/net/' + name).read_text().splitlines()[1:] for name in ('tcp', 'tcp6'))):
        sys.exit('Run unprivileged in a fresh loopback-only network namespace: '
                 'test-desk-recovery.py RECOVER_JS BIN_DIR or --approve-paired COMPONENT BIN_DIR')
    # The paired recipe nests a single non-root mapping inside the namespace
    # creator. Refuse the initial user namespace even on a loopback-only host.
    if paired and Path('/proc/self/uid_map').read_text().split() != [str(os.getuid()), '0', '1']:
        sys.exit('Use the isolated user and network namespaces in the paired recipe')
    binaries = Path(sys.argv[-1]).resolve(strict=True)
    os.umask(0o077)
    component = paired_component(Path(sys.argv[2])) if paired else None
    with tempfile.TemporaryDirectory(dir='/dev/shm') as directory:
        proof(Path(directory), component)
    if paired:
        print('Paired Component, two private pins, foreign denial, cold restore, migration and rollback passed. '
              'Temporary stores removed. Writer API only.')
    else:
        print('Cold recovery, migration, rollback and withdrawal reconciliation passed. Temporary stores removed.')

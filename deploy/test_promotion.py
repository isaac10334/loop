import base64
import hashlib
import json
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch

promotion = runpy.run_path(str(Path(__file__).with_name('promote-registry.py')))
review, promote = promotion['review'], promotion['promote']
Failure = promotion['probe']['Failure']


def sha(data):
    return hashlib.sha256(data).hexdigest()


def encode(data):
    return base64.b64encode(data).decode()


class Promotion(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.files = Path(tmp.name)
        self.wasm = b'\0asm\x0d\0\x01\0'
        (self.files / sha(self.wasm)).write_bytes(self.wasm)
        self.provider = dict(org_slug='org', project_slug='releases', name='test', version='1.0.0',
                             wit_world='example:demo/test@1.0.0', digest=sha(self.wasm), source='(component)',
                             source_sha256=sha(b'(component)'), target='wasm32', license='MIT', revision='a' * 40)
        self.plan = dict(schema=1, provider=self.provider, project_id='public-id', kits=[])
        for version in ['1.0.0', '1.1.0']:
            labels = dict(name='palette', version=version, contract='demo:color/tint@1.0.0', target='wasm32')
            pin = sha(b'source')
            manifest = json.dumps(dict(schema=1, **labels, sourceSha256=pin, lockSha256=sha(b'lock'),
                                       toolchain='fixture', providers=[dict(id='demo', kind='npm',
                                                                         files={'source': pin})])).encode()
            package = json.dumps(dict(schema=1, manifest=encode(manifest), blobs={pin: encode(b'source')}),
                                 separators=(',', ':')).encode()
            self.plan['kits'].append(dict(**labels, packageSha256=sha(package),
                                          manifestSha256=sha(manifest), sizeBytes=len(package)))
            (self.files / sha(package)).write_bytes(package)
        self.project = dict(id='public-id', org_id='org-id', slug='releases', visibility='public')
        self.context = dict(private_releases=True, scopes=['read', 'write'], org=dict(id='org-id', slug='org'),
                            projects=[self.project])
        self.credentials = dict(operator='operator-only', publisher='publisher-only')
        self.seen = []
        self.release_changes = {}
        self.readback = self.wasm
        request = patch.dict(promote.__globals__, request=self.respond)
        request.start()
        self.addCleanup(request.stop)

    def respond(self, port, route, credential, body=None, *, kit=False):
        self.seen.append(route)
        self.assertEqual(port, 9999)
        self.assertEqual(kit, route.startswith('kits/'))
        self.assertEqual(credential, self.credentials['operator' if kit else 'publisher'])
        if route == 'orgs':
            return self.context
        if kit:
            self.assertEqual(route, 'kits/' + sha(body))
            return next(r for r in self.plan['kits'] if r['packageSha256'] == sha(body))
        if route == 'components':
            data = json.loads(body)
            self.assertEqual(data['expected_project_id'], 'public-id')
            self.assertEqual(data['expected_visibility'], 'public')
            self.assertTrue(data['create_only'] and data['require_component'])
            self.assertEqual(data['requested_capabilities'], [])
            self.assertEqual(data['expected_sha256'], sha(self.wasm))
            self.assertEqual(data['wasm_base64'], encode(self.wasm))
            self.assertNotIn('source', data['provenance'])
            rec = dict(data, release_id='1' * 32, forked_from_digest=None, digest=sha(self.wasm),
                       org_id='org-id', project_id='public-id', visibility='public', size_bytes=len(self.wasm),
                       wit_source='')
            rec.update(self.release_changes)
            return dict(component=rec, truth_event_seq=1)
        self.assertEqual(route, 'blobs/' + sha(self.wasm))
        return self.readback

    def stage(self, digest=None):
        path = self.files / 'review.json'
        raw = json.dumps(self.plan).encode()
        path.write_bytes(raw)
        menu, evidence = promote(review(path, digest or sha(raw), self.files), 9999, self.credentials)
        self.assertEqual(evidence['project_id'], 'public-id')
        self.assertEqual(evidence['truth_event_seq'], 1)
        self.assertEqual(evidence['release_id'], '1' * 32)
        return menu

    def test_two_kits_and_one_provider_with_separate_authority(self):
        menu = self.stage()
        self.assertEqual(len(self.seen), 5)
        self.assertEqual(menu['kits'], self.plan['kits'])
        self.assertEqual(menu['entries'][0]['release_id'], '1' * 32)
        self.assertEqual(menu['entries'][0]['source'], '(component)')
        for value in self.credentials.values():
            self.assertNotIn(value, json.dumps(menu))

    def test_no_operator_secret_when_publishing_only_a_component(self):
        self.plan['kits'] = []
        with self.assertRaises(Failure):
            self.stage()
        self.assertFalse(self.seen)
        del self.credentials['operator']
        self.assertEqual(self.stage()['kits'], [])
        self.assertEqual(len(self.seen), 3)

    def test_all_local_inputs_checked_before_requests(self):
        with self.assertRaises(Failure):
            self.stage('0' * 64)
        for key, value in [('source', 'edited'), ('wit_world', '+'), ('digest', '../secret'), ('visibility', 'private'),
                           ('requested_capabilities', ['network']), ('forked_from_digest', '0' * 64)]:
            with patch.dict(self.provider, {key: value}), self.assertRaises(Failure):
                self.stage()
        (self.files / self.plan['kits'][1]['packageSha256']).write_bytes(b'corrupt')
        with self.assertRaises(Failure):
            self.stage()
        self.assertEqual(self.seen, [])

    def test_http_separates_secrets_and_does_not_follow_redirects(self):
        from http.server import BaseHTTPRequestHandler, HTTPServer
        from threading import Thread
        observed = []

        class Writer(BaseHTTPRequestHandler):
            def do_POST(self):
                observed.append((self.path, self.headers.get('Authorization'),
                                 self.headers.get('X-Loop-Admin-Token')))
                self.send_response(307)
                self.send_header('Location', '/other')
                self.end_headers()

            def log_message(self, *args):
                pass

        with HTTPServer(('127.0.0.1', 0), Writer) as server:
            worker = Thread(target=server.serve_forever)
            worker.start()
            try:
                for path, token, kit in [('kits/test', 'admin', True), ('components', 'publisher', False)]:
                    with self.assertRaises(Failure):
                        promotion['request'](server.server_port, path, token, b'test', kit=kit)
            finally:
                server.shutdown()
                worker.join()
        self.assertEqual(observed, [('/api/v1/kits/test', None, 'admin'),
                                    ('/api/v1/components', 'Bearer publisher', None)])

    def test_reject_wrong_authority_before_upload(self):
        for obj, change in [(self.context, dict(private_releases=False)), (self.context, dict(scopes=['admin'])),
                            (self.project, dict(id='other')), (self.project, dict(visibility='private')),
                            (self.credentials, dict(operator='publisher-only'))]:
            with patch.dict(obj, change), self.assertRaises(Failure):
                self.stage()
        self.assertEqual(self.seen, ['orgs'] * 4)

    def test_no_menu_after_mismatched_receipt_or_bytes(self):
        for change in [dict(project_id='other'), dict(visibility='private'), dict(requested_capabilities=['io']),
                       dict(provenance={}), dict(release_id='bad'), dict(forked_from_digest='0' * 64)]:
            with patch.dict(self.release_changes, change), self.assertRaises(Failure):
                self.stage()
        self.readback = b'other'
        with self.assertRaises(Failure):
            self.stage()


if __name__ == '__main__':
    unittest.main()

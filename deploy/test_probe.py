"""Black-box CLI checks against a loopback-only fixture reader."""
import base64
import hashlib
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parent
FEATURED = '/api/v1/featured'
KITS = '/api/v1/featured-kits'
JSON = 'application/json'
RAW = 'application/octet-stream'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def wire(**fields):
    return json.dumps(dict(schema=1, **fields), separators=(',', ':')).encode()


def b64(data):
    return base64.b64encode(data).decode()


class Reader(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.paths.append(self.path)
        body, media = self.server.routes.get(self.path, (b'', JSON))
        self.send_response(200 if self.path in self.server.routes else 404)
        self.send_header('Cache-Control', self.server.cache.get(self.path, 'no-store'))
        self.send_header('Content-Type', media)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class ProbeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(('127.0.0.1', 0), Reader)
        thread = threading.Thread(target=cls.server.serve_forever, args=(0.02,))
        thread.start()
        cls.addClassCleanup(cls.server.server_close)
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(cls.server.shutdown)

    def test_kit_cache_and_route_denials(self):
        for path in (KITS, self.detail, KITS + '?probe=1', KITS + '/' + '0'*64):
            self.server.cache = {path: 'public'}
            self.check(1)
        self.server.cache = {}
        for path in (KITS + '?probe=1', KITS + '/' + '0'*64):
            self.routes[path] = (b'PRIVATE_MARKER', JSON)
            self.check(1)
            del self.routes[path]

    def setUp(self):
        self.server.cache = {}
        self.routes = self.server.routes = {FEATURED: (wire(entries=[]), JSON)}
        self.manifest = b'{"name":"demo"}\n'
        self.package = wire(manifest=b64(self.manifest), blobs={})
        self.kit = dict(packageSha256=sha(self.package), manifestSha256=sha(self.manifest),
                        sizeBytes=len(self.package), name='demo', version='1', target='host', contract='v1')
        self.menu = dict(entries=[], kits=[self.kit])
        self.install()

    def install(self):
        self.detail = KITS + '/' + self.kit['packageSha256']
        self.routes[KITS] = (wire(kits=[self.kit]), JSON)
        self.routes[self.detail] = (self.package, RAW)

    def check(self, status, data=None, *, pin=None):
        self.server.paths = []
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            path = Path(tmp) / 'menu.json'
            path.write_bytes(data if data is not None else wire(**self.menu))
            result = subprocess.run([sys.executable, '-B', str(ROOT / 'probe-registry.py'),
                                     '--menu', str(path), '--port', str(self.server.server_port),
                                     *([] if pin is None else ['--menu-sha256', pin])],
                                    capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, status, result.stderr)
        self.assertNotIn('PRIVATE_MARKER', result.stderr + result.stdout)
        self.assertNotIn('Traceback', result.stderr)
        return result.stdout

    def test_reviewed_menu_pin_before_network(self):
        data = wire(**self.menu)
        pin = sha(data)
        self.check(0, data, pin=pin)
        self.assertEqual(self.server.paths[-1], self.detail)
        # The reader still serves the same selection, but the reviewed bytes changed.
        self.check(1, data + b'\n', pin=pin)
        self.assertEqual(self.server.paths, [])
        for invalid in ('', 'PRIVATE_MARKER', '0'*63, 'F'*64, pin + '0'):
            self.check(2, data, pin=invalid)
            self.assertEqual(self.server.paths, [])
        self.routes[self.detail] = (b'wrong', RAW)
        self.check(1, data, pin=pin)
        self.assertEqual(self.server.paths[-1], self.detail)

    def test_kit_only(self):
        self.check(0)
        self.assertEqual(self.server.paths[-2:], [KITS, self.detail])

    def test_legacy_and_mixed(self):
        wasm = b'\0asm\x0d\0\x01\0'
        pins = dict(release_id='a'*32, digest=sha(wasm), source_sha256=sha(b'src'),
                    target='wasm', license='MIT', revision='f'*40)
        row = dict(pins, org_slug='org', project_slug='p', name='n', version='1', wit_world='w')
        self.routes[FEATURED] = (wire(entries=[row]), JSON)
        self.routes[FEATURED + '/' + pins['release_id']] = (wire(entry=row, source='src', wasm_base64=b64(wasm)), JSON)
        self.menu = dict(entries=[dict(pins, source='src')])
        for explicit in (False, True):
            if explicit:
                self.menu['kits'] = []
            self.install()
            self.check(1)  # A live kit was not approved.
            del self.routes[KITS]
            self.check(1)  # The endpoint must exist even with no kits.
            self.routes[KITS] = (wire(kits=[]), JSON)
            self.assertEqual(self.check(0), 'registry probe passed: 1 pinned release(s)\n')
        self.install()
        self.menu['kits'] = [self.kit]
        self.check(0)
        self.menu['entries'][0]['source'] = 'PRIVATE_MARKER'
        self.check(1)

    def test_bad_menu_before_network(self):
        for rows in (None, [], [self.kit]*2, [dict(self.kit, sizeBytes=True)],
                     [dict(self.kit, sizeBytes=(2<<20)+1)], [dict(self.kit, extra='PRIVATE_MARKER')],
                     [dict(self.kit, name='has space')], [dict(self.kit, packageSha256='A'*64)]):
            self.check(1, wire(entries=[], kits=rows))
            self.assertFalse(self.server.paths)
        self.check(1, wire(entries=[]))
        self.check(1, b'{"schema":1,"entries":[],"kits":[],"kits":[]}')

    def test_listing_drift(self):
        for rows in ([], [self.kit]*2, [dict(self.kit, contract='PRIVATE_MARKER')],
                     [dict(self.kit, sizeBytes=float(len(self.package)))]):
            self.routes[KITS] = (wire(kits=rows), JSON)
            self.check(1)
            self.assertNotIn(self.detail, self.server.paths)

    def test_package_drift(self):
        for body, media in ((self.package, JSON), (self.package+b' ', RAW),
                            (self.package[:-1], RAW), (self.package[:-1]+b' ', RAW)):
            self.routes[self.detail] = (body, media)
            self.check(1)

    def test_independent_manifest_pin_and_encoding(self):
        self.kit['manifestSha256'] = sha(b'a')
        for encoded in (b64(self.manifest), 'YR==', 'YQ==!', None):
            self.package = wire(manifest=encoded, blobs={})
            self.kit.update(packageSha256=sha(self.package), sizeBytes=len(self.package))
            self.install()
            self.check(1)
            self.assertIn(self.detail, self.server.paths)


if __name__ == '__main__':
    unittest.main()

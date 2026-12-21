import base64
import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from stage import stage, probe


def sha(data):
    return hashlib.sha256(data).hexdigest()


def encode(data):
    return base64.b64encode(data).decode('ascii')


class Snapshot(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.out = self.root / 'worker'
        self.menu = self.root / 'menu.json'
        labels = dict(name='palette', version='1.0.0', contract='demo:color/tint', target='wasm32')
        pin = sha(b'source')
        manifest = json.dumps(dict(**labels, providers=[{'files': {'source': pin}}])).encode()
        raw = json.dumps(dict(schema=1, manifest=encode(manifest), blobs={pin: encode(b'source')})).encode()
        self.row = dict(**labels, packageSha256=sha(raw), manifestSha256=sha(manifest), sizeBytes=len(raw))
        self.package = self.root / sha(raw)
        self.package.write_bytes(raw)
        (self.root / 'private').write_text('never stage')

    def prepare(self, pin=None):
        data = json.dumps(dict(schema=1, entries=[], kits=[self.row])).encode()
        self.menu.write_bytes(data)
        stage(self.menu, pin or sha(data), self.root, self.out)

    def test_only_selected_files_and_no_overwrite(self):
        self.prepare()
        self.assertEqual(list((self.out / 'assets').iterdir()), [self.out / 'assets' / self.package.name])
        self.assertTrue(json.loads((self.out / 'wrangler.json').read_bytes())['assets']['run_worker_first'])
        with self.assertRaises(FileExistsError):
            self.prepare()

    def test_reject_changed_inputs_before_output(self):
        with self.assertRaises(probe['Failure']):
            self.prepare('0' * 64)
        self.row['version'] = '2.0.0'
        with self.assertRaises(probe['Failure']):
            self.prepare()
        self.row['version'] = '1.0.0'
        self.package.write_bytes(b'changed')
        with self.assertRaises(probe['Failure']):
            self.prepare()
        self.assertFalse(self.out.exists())


if __name__ == '__main__':
    unittest.main()

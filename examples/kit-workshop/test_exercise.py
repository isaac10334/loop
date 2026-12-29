"""Exercise the locked npm artifact boundary without npm or a browser."""

from base64 import b64encode
from hashlib import sha512
from pathlib import Path
import tarfile
from tempfile import TemporaryDirectory
import unittest

from exercise import unpack_palette
from prepare import write_json


class LockedPackage(unittest.TestCase):
    def setUp(self):
        work = TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.web = Path(work.name)
        self.source = self.web / 'palette'
        self.source.mkdir()
        write_json(self.source / 'package.json', {
            'name': 'workshop-palette', 'version': '1.0.0', 'exports': './palette.mjs'})
        (self.source / 'palette.mjs').write_bytes(b'export default 1')
        self.archive = self.web / 'workshop-palette-1.0.0.tgz'
        with tarfile.open(self.archive, 'w:gz') as package:
            for file in self.source.iterdir():
                package.add(file, 'package/' + file.name)
        self.pin = 'sha512-' + b64encode(sha512(self.archive.read_bytes()).digest()).decode()
        host = {'dependencies': {'workshop-palette': 'file:./' + self.archive.name}}
        write_json(self.web / 'package.json', host)
        write_json(self.web / 'package-lock.json', {'packages': {
            '': host,
            'node_modules/workshop-palette': {
                'resolved': 'file:' + self.archive.name, 'version': '1.0.0', 'integrity': self.pin},
        }})

    def test_locked_bytes(self):
        self.assertEqual(unpack_palette(self.web), self.pin)
        module = self.web / 'node_modules/workshop-palette/palette.mjs'
        self.assertEqual(module.read_bytes(), b'export default 1')

    def test_tarball_tamper(self):
        self.archive.write_bytes(b'changed')
        with self.assertRaisesRegex(RuntimeError, 'integrity mismatch'):
            unpack_palette(self.web)

    def test_host_dependency_drift(self):
        write_json(self.web / 'package.json', {'dependencies': {}})
        with self.assertRaisesRegex(RuntimeError, 'unexpected npm resolution'):
            unpack_palette(self.web)

    def test_source_drift(self):
        (self.source / 'palette.mjs').write_bytes(b'export default 2')
        with self.assertRaisesRegex(RuntimeError, 'source mismatch'):
            unpack_palette(self.web)

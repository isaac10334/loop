"""Profile review checks without a GPU. portable.py exercises real stores and pixels."""

from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from portable import PROFILE, corrupt_candidate, review_profile
from prepare import sha


class ProfileReview(unittest.TestCase):
    def test_failed_probe_restores_candidate_bytes(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / 'filter_warm.wasm'
            path.write_bytes(b'\0asm')
            with self.assertRaisesRegex(RuntimeError, 'probe failed'):
                with corrupt_candidate(path):
                    self.assertNotEqual(path.read_bytes(), b'\0asm')
                    raise RuntimeError('probe failed')
            self.assertEqual(path.read_bytes(), b'\0asm')

    def review(self, tone='warm', program='normal', lookup='$host', pin=None):
        with TemporaryDirectory() as directory:
            profile = Path(directory) / 'filter.loop.toml'
            profile.write_text(f'''
root = "app"
[program]
file = "program.json"
sha256 = "{program}"
[[component]]
id = "app"
file = "filter_app.wasm"
sha256 = "consumer"
[component.bindings]
"filter:tones/palette@1.0.0" = "palette"
"loopkit:runtime/gpu@0.1.0" = "$host"
[[component]]
id = "palette"
file = "filter_{tone}.wasm"
sha256 = "{tone}"
[component.bindings]
"loopkit:runtime/lookup@0.1.0" = "{lookup}"
''', encoding='utf-8')
            files = {PROFILE: sha(profile), 'portable/program.json': program,
                     'portable/filter_app.wasm': 'consumer', f'portable/filter_{tone}.wasm': pin or tone}
            return review_profile(profile, {'providers': [{'id': 'portable', 'files': files}]}, tone)

    def test_only_provider_identity_is_ignored_in_comparison(self):
        baseline, warm = self.review()
        alternate, cool = self.review('cool')
        self.assertEqual(baseline, alternate)
        self.assertNotEqual(warm, cool)
        self.assertNotEqual(baseline, self.review('cool', program='invert')[0])

    def test_profile_cannot_override_release_pin(self):
        with self.assertRaisesRegex(RuntimeError, 'unreviewed binding'):
            self.review('cool', pin='warm')

    def test_lookup_must_be_host_bound(self):
        with self.assertRaisesRegex(RuntimeError, 'wrong importer'):
            self.review(lookup='app')

import base64
from copy import deepcopy
import hashlib
import unittest

from registry_inventory import verify_restore


def blob(data):
    return dict(digest=hashlib.sha256(data).hexdigest(), bytes_base64=base64.b64encode(data).decode())


class InventoryTest(unittest.TestCase):
    def setUp(self):
        first, second = blob(b'first'), blob(b'second')
        self.source = dict(schema_version=2, org={'slug': 'studio'}, projects=[],
                           truth_events=[{'seq': 1}, {'seq': 2}, {'seq': 3}],
                           components=[dict(release_id='a', digest=first['digest']),
                                       dict(release_id='b', digest=first['digest'], forked_from_release_id='a'),
                                       dict(release_id='c', digest=second['digest'])], blobs=[first, second])
        self.restored = deepcopy(self.source)
        self.listing = deepcopy(self.source['components'])

    def check(self):
        return verify_restore(self.source, self.restored, self.listing)

    def test_reordered_shared_and_distinct_objects(self):
        self.restored['blobs'].reverse()
        self.listing.reverse()
        self.assertEqual(self.check(), sorted(b['digest'] for b in self.source['blobs']))

    def test_withdrawn_release_stays_in_history_only(self):
        for data in (self.source, self.restored):
            release = data['components'][0]
            release['visibility'] = 'private'
            data['truth_events'].append(dict(kind='component.withdrawn', seq=4,
                                             payload=dict(release_id='a', digest=release['digest'])))
        self.listing.pop(0)
        self.assertEqual(len(self.check()), 2)
        self.listing.append(release)
        with self.assertRaises(ValueError):
            self.check()
        self.listing.pop()
        self.restored['components'].pop(0)
        with self.assertRaises(ValueError):
            self.check()

    def test_release_drift(self):
        for rows in (self.listing, self.restored['components']):
            for extra in ([], [rows[2], rows[2]], [rows[2], dict(rows[2], release_id='d')]):
                original = rows[2:]
                rows[2:] = extra
                with self.assertRaises(ValueError):
                    self.check()
                rows[2:] = original

    def test_redirected_parent_with_unchanged_digest(self):
        self.restored['components'][1]['forked_from_release_id'] = 'c'
        with self.assertRaises(ValueError):
            self.check()

    def test_reordered_history(self):
        self.restored['truth_events'].reverse()
        with self.assertRaises(ValueError):
            self.check()

    def test_missing_duplicate_extra_and_damaged_objects(self):
        a, b = self.source['blobs']
        for objects in ([a], [a, b, b], [a, b, blob(b'extra')], [a, dict(b, bytes_base64='AAAA')]):
            self.restored['blobs'] = objects
            with self.assertRaises(ValueError):
                self.check()


if __name__ == '__main__':
    unittest.main()
